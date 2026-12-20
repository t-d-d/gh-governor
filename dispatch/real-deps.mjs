/**
 * The real dependencies of a turn (`realDeps`): the AWS clients, the HTTP
 * APIs and the CLI children a turn runs on. dispatch/turn.mjs holds the
 * turn itself, with every one of these injected.
 */

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SchedulerClient } from '@aws-sdk/client-scheduler';
import { GetQueueAttributesCommand, SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';

import { RoutinesApiError } from './routines.mjs';
import { hookTable } from './webhook/hook-table.mjs';
import { appInstallations, githubReader, installationGrant, turnResends } from '../scripts/lib/github-app.mjs';
import { taskMemory } from './task-memory.mjs';
import { environmentList } from './environment-list.mjs';
import { parameterStore } from './parameter-store.mjs';
import { ARCHIVE_TIMEOUT_MS, TRUSTED_DEVICE, TRUSTED_DEVICE_REFUSAL } from '../scripts/lib/session-signoff.mjs';
import { LANE, LANE_COUNTS, laneBody, laneCount, ownersOf } from './webhook/fire.mjs';
import { outputTail } from './deliveries.mjs';
import { BUILT_IN_RUN } from './repo-config.mjs';
import { LAUNCH_TIMEOUT_MS } from './clock.mjs';
import { dynamoState } from './state-table.mjs';
import { schedulerWake } from './wake.mjs';
import { MESSAGE_TIMEOUT_MS, dispatchCap, messageCeiling } from './turn.mjs';

/**
 * @typedef {import('./turn.mjs').Deps} Deps
 * @typedef {import('./launcher.mjs').LaunchResult} LaunchResult
 */

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * What a transcript carries that the drop box must not: tokens and keys of
 * every shape a session's own export redacts, and the writer's own secret.
 *
 * @param {string} text
 * @param {string} secret
 */
export const redactTranscript = (text, secret) => {
  let out = text
    .replace(/gh-token:[^\s\\"]+/g, 'gh-token:<redacted>')
    .replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/g, '<redacted-github-token>')
    .replace(/\b(?:AKIA|ASIA|A3T[A-Z0-9])[A-Z0-9]{16}\b/g, '<redacted-aws-key-id>')
    .replace(/(aws_secret_access_key(?:\\?")?\s*[=:]\s*(?:\\?")?)[^\s\\"]+/gi, '$1<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]{20,}=*/g, '$1<redacted>')
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, '<redacted-claude-token>');
  if (secret.length >= 8) out = out.split(secret).join('<redacted>');
  return out;
};

/**
 * A child run to its end: stdout and stderr as they arrived, and the exit
 * status. A spawn that never started rejects.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<LaunchResult>}
 */
const collect = (child) =>
  new Promise((resolveRun, rejectRun) => {
    let output = '';
    child.stdout?.on('data', (chunk) => { output += chunk; });
    child.stderr?.on('data', (chunk) => { output += chunk; });
    child.on('error', rejectRun);
    child.on('close', (status) => resolveRun({ status, output }));
  });

/** The launcher: beside this file in the image, in .github/scripts in a checkout. */
const launcherPath = () => {
  const inImage = join(HERE, 'launch-session.py');
  return existsSync(inImage) ? inImage : join(HERE, '..', '.github', 'scripts', 'launch-session.py');
};

const PROBE = [
  'import os, pty',
  'pid, fd = pty.fork()',
  'if pid == 0:',
  "    os.execvp('sh', ['sh', '-c', 'echo pty-ok'])",
  "out = b''",
  'while True:',
  '    try:',
  '        chunk = os.read(fd, 1024)',
  '    except OSError:',
  '        break',
  '    if not chunk:',
  '        break',
  '    out += chunk',
  'os.waitpid(pid, 0)',
  "print(out.decode(errors='replace'))",
].join('\n');

/**
 * The dispatcher's fire lane (infra/governor.cfn.yml DispatchFiresQueue):
 * the fires on it, visible or in flight, which is all the task role may ask
 * of it.
 *
 * @param {Pick<SQSClient, 'send'>} client
 * @param {string} url
 * @returns {import('../scripts/lib/session-signoff.mjs').Fires}
 */
export const sqsFires = (client, url) => ({
  waiting: async () => {
    const { Attributes } = await client.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: [...LANE_COUNTS] }));
    return laneCount(Attributes);
  },
});

/**
 * A fire onto the dispatcher's fire lane, on its one message group, as the
 * receiver queues one (dispatch/webhook/handler.mjs): a close's
 * `unblocked` fires (dispatch/unblocked.mjs). The deduplication id drops
 * one a retried close queues again.
 *
 * @param {Pick<SQSClient, 'send'>} client
 * @param {string} url
 * @returns {NonNullable<import('./turn.mjs').LaneDeps['enqueue']>}
 */
export const sqsEnqueue = (client, url) => async (message, dedupId) => {
  const sent = await client.send(new SendMessageCommand({ QueueUrl: url, MessageBody: laneBody(message), MessageGroupId: LANE, MessageDeduplicationId: dedupId }));
  return String(sent.MessageId ?? '');
};

/**
 * The sessions API the CLI archives a cloud session through (its
 * `archiveRemoteSession`): the session's `cse_` id, the login's bearer
 * token. Not a documented API; a refusal leaves the session for the next
 * sweep, and its sign-off line is still there for the operator.
 */
const ARCHIVE_API = 'https://api.anthropic.com/v1/code/sessions';

/** The API the routines and the connector list are on. */
const API = 'https://api.anthropic.com';

/** The beta each path of the routines API asks for, as the CLI sends it. */
const ROUTINES_BETA = 'ccr-triggers-2026-01-30';
const CONNECTORS_BETA = 'mcp-servers-2025-12-04';

/**
 * The routines API and the account's connector list (dispatch/routines.mjs)
 * under the login's token and organization, as the CLI's routine commands
 * call them: each answer parsed, and any answer but a 2xx thrown as a
 * `RoutinesApiError` with its status, naming the path and status. A routine
 * id the path cannot carry rejects before any request, with a status of
 * null. A refusal's body is cut short: it may quote a prompt.
 *
 * @param {string} token
 * @param {string | null} organization
 * @returns {import('./routines.mjs').RoutinesApi}
 */
export const routinesApi = (token, organization) => {
  /** @param {'GET' | 'POST'} method @param {string} path @param {string} beta @param {object} [body] */
  const call = async (method, path, beta, body) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': beta,
        ...(organization === null ? {} : { 'x-organization-uuid': organization }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throw new RoutinesApiError(`${method} ${path.replace(/\?.*$/, '')}: ${response.status} ${text.slice(0, 200)}`, response.status);
    return text === '' ? {} : JSON.parse(text);
  };
  /** @param {string} id */
  const trigger = (id) => {
    if (!/^[\w-]+$/.test(id)) throw new RoutinesApiError(`not a routine id: ${id}`, null);
    return `/v1/code/triggers/${id}`;
  };
  return {
    connectors: () => call('GET', '/v1/mcp_servers?limit=1000', CONNECTORS_BETA),
    triggers: (cursor) => call('GET', cursor === undefined ? '/v1/code/triggers' : `/v1/code/triggers?cursor=${encodeURIComponent(cursor)}`, ROUTINES_BETA),
    create: (body) => call('POST', '/v1/code/triggers', ROUTINES_BETA, body),
    update: async (id, body) => call('POST', trigger(id), ROUTINES_BETA, body),
    run: async (id) => call('POST', `${trigger(id)}/run`, ROUTINES_BETA, {}),
    sessions: (id) => call('GET', `/v1/code/sessions?trigger_id=${encodeURIComponent(id)}&limit=100`, ROUTINES_BETA),
  };
};

/**
 * One read of the sessions API, parsed; a 404 is null, and any other answer
 * but a 2xx throws. The
 * same API's list and one session's record, which the CLI reads with
 * `GET /v1/code/sessions?limit=100` and `GET /v1/code/sessions/<id>`: the
 * branch a session holds (scripts/lib/session-branch.mjs). A hundred a page,
 * newest first; the next page is the one `after_id` the last row, as the
 * CLI pages it.
 *
 * @param {string} url
 * @param {string} token
 * @returns {Promise<unknown>}
 */
const sessionsCall = async (url, token) => {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01' },
    signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
  });
  const text = await response.text();
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GET ${url.replace(ARCHIVE_API, '/v1/code/sessions')}: ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
};

/**
 * The environment every CLI call the task spawns runs under: the task's,
 * with its home, and the stored login's org named, so the CLI skips the
 * profile fetch it otherwise makes to find it. A login stored
 * without the ids leaves the CLI to look the org up.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} home
 * @param {import('../scripts/lib/claude-login.mjs').LoginAccount | null} account
 * @returns {Record<string, string | undefined>}
 */
export const cliEnv = (env, home, account) => ({
  ...env,
  HOME: home,
  ...(account === null ? {} : { CLAUDE_CODE_ORGANIZATION_UUID: account.organizationUuid }),
});

/**
 * The stack's owner list (DispatchOwners): the accounts whose installations
 * the dispatcher serves. Unset is no owner, so nothing is served: never a
 * default account. The receiver reads it the same way (webhook/fire.mjs).
 */
export const dispatchOwners = ownersOf;

/**
 * The paths a turn writes under: the CLI's config and login under HOME, the
 * turn's own working directory, and each launch's beside it (`realDeps`).
 *
 * @param {Record<string, string | undefined>} env
 */
const turnPaths = (env) => {
  const home = env.HOME || '/home/dispatch';
  const cwd = env.DISPATCH_WORKDIR || '/tmp/repo';
  return { home, cwd, repos: join(dirname(cwd), 'repos') };
};

/**
 * Clear what a turn leaves behind, before the next fire's turn in the same
 * task (dispatch/lane.mjs): the CLI's config, login and transcripts, the
 * turn's working directory and each launch's. The turn's directory keeps
 * the first origin it is given, so left, a message for one repo would run
 * in the last fire's. Each turn restores the login from the secret anyway.
 *
 * @param {Record<string, string | undefined>} env
 */
export const clearTurnState = (env) => {
  const { home, cwd, repos } = turnPaths(env);
  for (const path of [join(home, '.claude'), join(home, '.claude.json'), cwd, repos]) rmSync(path, { recursive: true, force: true });
};

/**
 * A turn's GitHub reads over what its task keeps (dispatch/task-memory.mjs):
 * each repo's token, minted where the task holds none or the one it holds
 * is close to its expiry, and minted again where GitHub refuses it; and
 * each config and prompt file, asked for with the ETag the task holds.
 * `fileReads` counts the turn's file reads GitHub answered 304 and 200.
 *
 * @param {{
 *   memory: import('./task-memory.mjs').TaskMemory,
 *   appKey: () => Promise<{ appId: string, privateKeyPem: string }>,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 *   resends: import('../scripts/lib/github-app.mjs').Resends,
 *   fetch?: typeof globalThis.fetch,
 *   sleep?: (ms: number) => Promise<unknown>,
 * }} args
 */
export const taskGithub = ({ memory, appKey, log, resends, fetch = globalThis.fetch, sleep }) => {
  const io = { fetch, log, ...(sleep === undefined ? {} : { sleep }) };
  const counts = { notModified: 0, read: 0 };
  /** @type {import('../scripts/lib/github-app.mjs').HeldFiles} */
  const files = {
    held: memory.held,
    keep: memory.keep,
    answered: (status) => {
      if (status === 304) counts.notModified += 1;
      else counts.read += 1;
    },
  };
  /** @param {string} repo */
  const mint = (repo) => async () => installationGrant({ ...(await appKey()), repo, ...io, resends });
  /** @param {string} repo */
  const renew = (repo) => (/** @type {string} */ stale) => memory.renew(repo, stale, mint(repo));
  return {
    /** @param {string} repo */
    githubToken: (repo) => memory.token(repo, mint(repo)),
    /** @param {string} repo @param {string} token @param {string} [path] */
    configFile: (repo, token, path) => githubReader({ token, repo, renew: renew(repo), files, ...io, resends }).configFile(path),
    /** @param {string} token @param {number} appId @param {string} repo */
    reader: (token, appId, repo) => githubReader({ token, repo, appId, renew: renew(repo), ...io, resends }),
    fileReads: () => ({ ...counts }),
  };
};

/**
 * Each repo's GitHub for the turn: its token, minted once, and the reader
 * and file reads under it. The reader is built with the App id from the
 * App's secret, which lets it tell governor's own comments from another
 * App's, and with the token minted for that repo.
 *
 * @param {{
 *   app: () => Promise<{ appId?: unknown }>,
 *   github: Pick<ReturnType<typeof taskGithub>, 'githubToken' | 'reader' | 'configFile'>,
 * }} args
 * @returns {(repo: string) => import('./turn.mjs').RepoGithub}
 */
export const repoGithubs = ({ app, github }) => {
  /**
   * The App's id, as its secret holds it: a positive integer, or a string of
   * digits alone. `Number` also reads `true`, `'0x10'` and `' 42 '` as ids,
   * so anything else is refused before it gives the reader a wrong id.
   */
  const appId = async () => {
    const held = (await app()).appId;
    const id = typeof held === 'number' || (typeof held === 'string' && /^[0-9]+$/.test(held)) ? Number(held) : NaN;
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`the GitHub App secret's appId is not an App ID: ${String(held)}`);
    return id;
  };
  return (repo) => {
    /** @type {Promise<string> | null} */
    let token = null;
    const tokenOf = () => (token ??= github.githubToken(repo));
    return {
      token: tokenOf,
      reader: async () => github.reader(await tokenOf(), await appId(), repo),
      configFile: async (path) => github.configFile(repo, await tokenOf(), path),
    };
  };
};

/**
 * The real dependencies of one turn. `memory` is what the task keeps from
 * one turn to the next (dispatch/cli.mjs makes one a task); without it the
 * turn keeps nothing past itself.
 *
 * @param {import('./task-memory.mjs').TaskMemory} [memory]
 * @returns {Deps}
 */
export const realDeps = (memory = taskMemory({ now: Date.now })) => {
  const env = process.env;
  const { home, cwd, repos } = turnPaths(env);
  const configPath = join(home, '.claude.json');
  const credentials = join(home, '.claude', '.credentials.json');
  /** The restored login's account, which every CLI call is handed. @type {import('../scripts/lib/claude-login.mjs').LoginAccount | null} */
  let account = null;
  const parameters = parameterStore(new SSMClient({}));
  // The fire lane: counted by the sign-off wait, and sent to by a close.
  const sqs = new SQSClient({});
  const log = (/** @type {string} */ event, /** @type {Record<string, unknown>} */ context = {}) =>
    console.log(JSON.stringify({ event, ...context }));

  // One call that spends its sends in a GitHub outage stops every later
  // call's resends for the rest of the turn, the reader's and the mints'.
  const resends = turnResends();

  /** The App's secret, read once a turn. @type {Promise<{ appId?: unknown, privateKey?: unknown }> | null} */
  let appSecret = null;
  const app = () => (appSecret ??= parameters.get(String(env.GITHUB_APP_PARAMETER)).then((text) => JSON.parse(text)));

  /**
   * The CLI trusts a working directory once told so, in the home's config.
   *
   * @param {string} dir
   */
  const trust = (dir) => {
    const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
    config.hasCompletedOnboarding = true;
    config.projects ??= {};
    config.projects[dir] = { hasTrustDialogAccepted: true };
    writeFileSync(configPath, JSON.stringify(config));
  };

  /**
   * A launch's working directory for `launched`, beside the turn's own: a
   * git checkout-less repo whose origin is the repo, so the CLI starts the
   * session there, and the repo's cloud environment as its default.
   *
   * @param {string} launched
   * @param {string} environment
   */
  const workspaceFor = (launched, environment) => {
    const dir = join(repos, ...launched.split('/'));
    if (!existsSync(join(dir, '.git'))) {
      mkdirSync(dir, { recursive: true });
      spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
      spawnSync('git', ['remote', 'add', 'origin', `https://github.com/${launched}.git`], { cwd: dir, stdio: 'ignore' });
    }
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify({ remote: { defaultEnvironmentId: environment } }));
    trust(dir);
    return dir;
  };

  /** The App's id and key, as the token mints take them. */
  const appKey = async () => {
    const { appId, privateKey } = await app();
    return { appId: String(appId), privateKeyPem: String(privateKey) };
  };

  const owners = dispatchOwners(env.DISPATCH_OWNERS);
  const github = taskGithub({ memory, appKey, log, resends });
  /** @param {number} ms @returns {Promise<void>} */
  const sleep = (ms) => new Promise((resolveSleep) => { setTimeout(resolveSleep, ms); });

  return {
    github: {
      owners,
      installations: async () => appInstallations({ ...(await appKey()), owners, log, resends }),
      repo: repoGithubs({ app, github }),
      fileReads: github.fileReads,
    },
    anthropic: {
      sessions: {
        list: (token, after) => sessionsCall(`${ARCHIVE_API}?limit=100${after === undefined ? '' : `&after_id=${encodeURIComponent(after)}`}`, token),
        get: (id, token) => {
          if (!/^(?:cse|session)_[A-Za-z0-9]+$/.test(id)) throw new Error(`not a session id: ${id}`);
          return sessionsCall(`${ARCHIVE_API}/${id}`, token);
        },
        // The newest hundred events, or the hundred older than the page whose
        // `next_cursor` is `cursor`, as the CLI pages them: the endpoint
        // ignores `before_id`. A refusal names its status alone: the
        // body may quote the session, and the sweep logs what this throws.
        // The one exception is the trusted-device refusal, below.
        events: async (id, token, cursor) => {
          if (!/^cse_[A-Za-z0-9]+$/.test(id)) throw new Error(`not a session id: ${id}`);
          const page = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`;
          const response = await fetch(`${ARCHIVE_API}/${id}/events?limit=100&sort_order=desc${page}`, {
            headers: { Authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01' },
            signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
          });
          const text = await response.text();
          // The trusted-device refusal is named in governor's own words, so the
          // sweep can tell it from any other, and the body is still not quoted.
          if (response.status === 403 && TRUSTED_DEVICE.test(text)) throw new Error(`GET /v1/code/sessions/${id}/events: 403, ${TRUSTED_DEVICE_REFUSAL}`);
          if (!response.ok) throw new Error(`GET /v1/code/sessions/${id}/events: ${response.status}`);
          try {
            return JSON.parse(text);
          } catch {
            // JSON.parse's own message quotes the body.
            throw new Error(`GET /v1/code/sessions/${id}/events: ${response.status}, not JSON`);
          }
        },
      },
      archive: async ({ session, token }) => {
        const id = /^session_([A-Za-z0-9]+)$/.exec(session)?.[1];
        if (id === undefined) throw new Error(`not a session id: ${session}`);
        const response = await fetch(`${ARCHIVE_API}/cse_${id}/archive`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
          body: '{}',
          signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
        });
        return { status: response.status, body: await response.text() };
      },
      routines: routinesApi,
      environments: (token, organization) => environmentList({ fetch, sleep, log }, token, organization),
      uuid: () => randomUUID(),
    },
    parameters: {
      // A String the operator writes with scripts/environment-alias.mjs;
      // none is empty, which a file giving an alias reads as a fault.
      environmentAliases: () => (env.ENVIRONMENT_ALIASES_PARAMETER ? parameters.getOptional(env.ENVIRONMENT_ALIASES_PARAMETER) : Promise.resolve('')),
    },
    cli: {
      workspace: {
        // The turn's own directory, where a message and a review run, a
        // checkout-less repo of the fire's; the bare schedule
        // fire's has no origin, and each launch runs in its own repo's
        // (`workspaceFor`). A login refresh prepares it first, naming no
        // repo, so the origin is added whenever one is named and none is set.
        prepare: (served) => {
          mkdirSync(join(home, '.claude'), { recursive: true });
          if (!existsSync(join(cwd, '.git'))) {
            mkdirSync(cwd, { recursive: true });
            spawnSync('git', ['init', '-q', '-b', 'main'], { cwd, stdio: 'ignore' });
          }
          if (served !== undefined) spawnSync('git', ['remote', 'add', 'origin', `https://github.com/${served}.git`], { cwd, stdio: 'ignore' });
          trust(cwd);
        },
        writeLogin: (text) => {
          writeFileSync(credentials, text, { mode: 0o600 });
          chmodSync(credentials, 0o600);
        },
        readLogin: () => (existsSync(credentials) ? readFileSync(credentials, 'utf8') : null),
        useAccount: (stored) => {
          account = stored;
        },
      },
      secret: {
        get: () => parameters.get(String(env.CLAUDE_LOGIN_PARAMETER)),
        put: (text) => parameters.putLogin(String(env.CLAUDE_LOGIN_PARAMETER), text),
      },
      launch: async ({ prompt, sessionName, model, effort, repo: launched, environment, branch }) => {
        const dir = mkdtempSync(join(tmpdir(), 'governor-'));
        try {
          const promptFile = join(dir, 'prompt.txt');
          writeFileSync(promptFile, `${prompt}\n`);
          const result = await collect(spawn('python3', [launcherPath(), promptFile], {
            cwd: workspaceFor(launched, environment),
            // Always set, empty for none, so the launch never takes an effort the task's own environment carries.
            env: cliEnv({ ...env, CLAUDE_MODEL: model, DISPATCH_EFFORT: effort ?? '', CLAUDE_SESSION_NAME: sessionName, CLAUDE_ON_BRANCH: branch ?? '' }, home, account),
            stdio: ['ignore', 'pipe', 'pipe'],
          }));
          log('dispatch-launcher-output', { sessionName, status: result.status, tail: outputTail(result.output) });
          return result;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
      // No pseudo-terminal: with --print the CLI sends the text to the session
      // and prints one JSON line, {ok, session_id, url} or {ok: false, error}.
      // The text goes on stdin, which the CLI reads as the prompt: as an
      // argument, one beginning with `-` (a markdown list) is an unknown option.
      // A send that runs out of time aborts `signal`, which stops the child.
      message: async ({ session, text }, limits) => {
        const child = spawn('claude', ['-p', '--cloud', session, '--output-format', 'json'], {
          cwd,
          env: cliEnv(env, home, account),
          stdio: ['pipe', 'pipe', 'pipe'],
          ...(limits?.signal === undefined ? {} : { signal: limits.signal }),
        });
        // A CLI that refuses before reading stdin closes the pipe on us; the
        // answer is what it printed and its status, not the write that failed.
        child.stdin.on('error', () => {});
        child.stdin.end(text);
        const result = await collect(child);
        log('dispatch-message-output', { session, status: result.status, tail: outputTail(result.output) });
        return result;
      },
      // The checklist's run: the repo's checklist as the system prompt, the PR
      // on stdin, no tools (the PR's text is someone else's, and the answer is
      // a judgement over it), the answer held to the schema. The only process
      // a review starts: it runs none of the served repo's code.
      // Every review's frame and checklist go in place of Claude Code's own
      // system prompt, which is written for a coding agent with tools.
      // The model and effort are the repo's config file's for the review
      // (`runOf`, dispatch/repo-config.mjs): with no effort the flag is left
      // off, and the run takes its model's own default.
      review: async ({ system, prompt, schema, model = BUILT_IN_RUN.model, effort }) => {
        const dir = mkdtempSync(join(tmpdir(), 'governor-review-'));
        try {
          const systemFile = join(dir, 'system.md');
          writeFileSync(systemFile, system);
          const child = spawn('claude', [
            '-p', '--output-format', 'json', '--model', model, ...(effort === undefined ? [] : ['--effort', effort]),
            '--system-prompt-file', systemFile, '--json-schema', JSON.stringify(schema), '--tools', '',
          ], { cwd, env: cliEnv(env, home, account), stdio: ['pipe', 'pipe', 'pipe'] });
          child.stdin.on('error', () => {});
          child.stdin.end(prompt);
          const result = await collect(child);
          log('dispatch-review-output', { status: result.status, tail: outputTail(result.output) });
          return result;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
      // The smallest call that reaches the API, so the CLI refreshes an
      // expired login first: no tools, the smallest model, one word.
      refreshLogin: async () => {
        const child = spawn('claude', ['-p', '--output-format', 'json', '--model', 'haiku', '--tools', ''], {
          cwd,
          env: cliEnv(env, home, account),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child.stdin.on('error', () => {});
        child.stdin.end('Reply with OK.');
        return collect(child);
      },
      probe: async () => {
        const pty = spawnSync('python3', ['-c', PROBE], { encoding: 'utf8' });
        const cli = spawnSync('claude', ['--version'], { encoding: 'utf8', env: cliEnv(env, home, account) });
        const ok = pty.status === 0 && /pty-ok/.test(pty.stdout) && cli.status === 0;
        return {
          ok,
          detail: `pty: ${pty.status === 0 ? pty.stdout.trim() : (pty.stderr || `exit ${pty.status}`).trim()}; claude: ${(cli.stdout || cli.stderr || `exit ${cli.status}`).trim()}`,
        };
      },
      // The run's transcript, to the drop box the stack names, under governor's
      // own writer, named for the review so a reader tells it from a session's:
      // the PR review's by its PR, an issue review's by the key it gives.
      transcript: async (run) => {
        const { sessionId } = run;
        const url = env.SESSION_LOG_URL;
        if (!url || !env.SESSION_LOG_PARAMETER) return { skipped: 'no drop box configured' };
        const secret = (await parameters.getOptional(env.SESSION_LOG_PARAMETER)).trim();
        if (!/^[0-9a-f]{32,}$/.test(secret)) return { skipped: 'the writer secret is not set' };
        const projects = join(home, '.claude', 'projects');
        const file = existsSync(projects)
          ? readdirSync(projects).map((d) => join(projects, d, `${sessionId}.jsonl`)).find((f) => existsSync(f))
          : undefined;
        if (file === undefined) return { skipped: `no transcript for ${sessionId}` };
        const name = 'key' in run ? run.key : `pr-review-${run.pr}-${sessionId}`;
        const key = `${new Date().toISOString().slice(0, 10)}/${name}.jsonl.gz`;
        const response = await fetch(`${url.replace(/\/+$/, '')}/${key}`, {
          method: 'PUT',
          headers: { referer: secret, 'content-type': 'application/gzip', ...('pr' in run ? { 'x-amz-meta-pr': String(run.pr) } : {}) },
          body: gzipSync(redactTranscript(readFileSync(file, 'utf8'), secret)),
        });
        if (!response.ok) throw new Error(`PUT ${key} failed: ${response.status} ${response.statusText}`);
        return { key };
      },
    },
    state: {
      // No table named: every read and write fails, so every turn the login's pause holds refuses (a sweep, a workflow, a review), and a conflicts turn tells nobody, rather than guess.
      table: env.DISPATCH_STATE_TABLE
        ? dynamoState(new DynamoDBClient({}), env.DISPATCH_STATE_TABLE)
        : {
          cursor: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          advance: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          delivered: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          verdict: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordVerdict: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          periodic: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordPeriodic: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          mergedFiles: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordMergedFiles: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          sweep: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordSweep: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          failedLaunches: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordFailedLaunch: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          hookSession: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordHookSession: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          record: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordConflict: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordSession: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordHeld: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordTold: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          startedSession: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          loginPause: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          recordPause: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          clearPause: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
          countMessage: async () => { throw new Error('DISPATCH_STATE_TABLE is unset'); },
        },
      // No table named: every write fails and is logged at error, and the
      // turn goes on, its own checks on a hook fire unchanged.
      hooks: env.DISPATCH_HOOK_TABLE
        ? hookTable(new DynamoDBClient({}), env.DISPATCH_HOOK_TABLE)
        : { publish: async () => { throw new Error('DISPATCH_HOOK_TABLE is unset'); } },
    },
    lane: {
      fires: env.DISPATCH_FIRES_QUEUE_URL ? sqsFires(sqs, env.DISPATCH_FIRES_QUEUE_URL) : undefined,
      enqueue: env.DISPATCH_FIRES_QUEUE_URL ? sqsEnqueue(sqs, env.DISPATCH_FIRES_QUEUE_URL) : undefined,
      // The wake at the login's reset (dispatch/wake.mjs). Unset, a wake
      // fails and is logged at warn, and the hourly fire ends the pause.
      wake: env.DISPATCH_WAKE_TARGET && env.DISPATCH_WAKE_ROLE
        ? schedulerWake(new SchedulerClient({}), { target: env.DISPATCH_WAKE_TARGET, role: env.DISPATCH_WAKE_ROLE })
        : async () => { throw new Error('DISPATCH_WAKE_TARGET or DISPATCH_WAKE_ROLE is unset'); },
    },
    task: {},
    time: {
      now: () => Date.now(),
      sleep,
      launchTimeoutMs: LAUNCH_TIMEOUT_MS,
      messageTimeoutMs: MESSAGE_TIMEOUT_MS,
    },
    limits: {
      cap: dispatchCap(env.DISPATCH_CAP),
      messageCeiling: messageCeiling(env.MESSAGE_CEILING),
    },
    log,
  };
};
