/**
 * The dispatcher serves a repo only when an owner on its list installed the
 * App and the repo's default branch carries a valid config file, and a turn
 * acts only on its fire's repo (docs/constraints/served-repos.md).
 * These hold the rule across dispatch/repos.mjs,
 * dispatch/repo-config.mjs and dispatch/turn.mjs:
 *
 * - the factory's own config file passes the committed schema;
 * - a repo without the file, or with one that fails the schema, is not
 *   served;
 * - a turn calls GitHub only for its fire's repo (the bare schedule fire
 *   excepted), against a fake GitHub that fails any path under another;
 * - an unlisted owner's delivery queues nothing and logs no error, for every
 *   delivery shape the receiver routes (dispatch/webhook/route.mjs).
 */

import { test, describe } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { CONFIG_PATH, GENERIC_SWITCHES, SWITCHES, readConfig, resolveFiles } from '../dispatch/repo-config.mjs';
import { repoServed, servedRepos } from '../dispatch/repos.mjs';
import { LAUNCH_TIMEOUT_MS, MESSAGE_CEILING, MESSAGE_TIMEOUT_MS, run as runTurn } from '../dispatch/turn.mjs';
import { githubReader } from '../scripts/lib/github-app.mjs';
import { storedLogin } from '../scripts/lib/claude-login.mjs';
import { createHmac } from 'node:crypto';
import { HOOK_EVENTS, handle, routeEvent } from '../dispatch/webhook/route.mjs';
import { PROMPTS, instruction } from '../dispatch/prompts.mjs';
import { planWorkflow, redRunPrompt } from '../dispatch/workflow.mjs';
import { notPlannedComment, ownerSpecMessage, readyPrompt, specPrompt, unblockedMessage } from '../dispatch/unblocked.mjs';
import { waitUnreadableComment } from '../dispatch/waits.mjs';
import { uncountedReadyComment, untaskedComment } from '../dispatch/uncounted.mjs';
import { issueComment, loopComment } from '../dispatch/issue-review.mjs';
import { keptComment } from '../dispatch/kept.mjs';
import { deployedComment } from '../dispatch/webhook/deployed-comment.mjs';
import { launchFailedComment } from '../dispatch/launch-failed.mjs';
import { heldComment } from '../dispatch/held.mjs';
import { reviewMarker } from '../dispatch/pr-body.mjs';
import { standingLine } from '../dispatch/deliveries.mjs';
import { promptFor } from '../scripts/lib/dispatch-prompt.mjs';
import { DEPENDABOT, dispatchMarker } from '../dispatch/webhook/fire.mjs';
import { UNATTENDED } from '../dispatch/session-lines.mjs';
import { conflictMessage } from '../dispatch/conflicts.mjs';
import { MESSAGE_RUN_URL as RUN_URL, MESSAGE_SHA as SHA, FACTORY_WORKFLOWS, coverageOver as coverageOf, mergedPull as pull } from './helpers/dispatch-workflows.ts';
import { factoryFile } from './helpers/factory.ts';
import { hookItem } from './helpers/hook-item.ts';
import type { PathDeps } from './helpers/test-deps.ts';

const FACTORY = 'acme/factory';
const ASKME = 't-d-d/askme-mcp';
const FACTORY_FILE = factoryFile(CONFIG_PATH);
const ASKME_FILE = JSON.stringify({ runsOn: { environment: 'env_01ASK' }, pickup: { ready: ['mode: afk'], claim: 'claimed' }, summons: {}, prMessages: {}, subscribeMessages: {} });
const NOW = Date.parse('2026-10-27T12:00:00Z');

describe('fitness: the factory\'s config file, shaped like a served repo\'s, passes the committed schema (repo-config.md)', () => {
  test('every feature on', () => {
    const read = readConfig(FACTORY_FILE);
    assert.ok(read.ok, JSON.stringify(read));
    // Every switch the schema knows, not only the ones the file lists: a new
    // switch the file leaves out would read off.
    for (const name of GENERIC_SWITCHES) assert.equal(read.config.features[name], true, name);
  });
});

describe('fitness: a repo without the file, or with a file that fails the schema, is not served (served-repos.md)', () => {
  const reads = (file: string | null) => ({
    owners: ['acme', 't-d-d'],
    token: async () => 'ghs',
    config: async () => file,
    environments: async () => ({ environments: [{ environment_id: 'env_01ASK', name: 'askme' }] }),
    environmentAliases: async () => '',
    log: () => {},
  });

  test('by the bare schedule fire or a fire naming it', async () => {
    for (const file of [null, '{', '{}', JSON.stringify({ ...JSON.parse(ASKME_FILE), heartbeat: {} }), JSON.stringify({ ...JSON.parse(ASKME_FILE), runsOn: { environment: 'nowhere' } })]) {
      const listed = await servedRepos({ ...reads(file), installations: async () => [{ account: 't-d-d', repos: [ASKME] }] });
      assert.deepEqual(listed.served, [], String(file));
      assert.equal(await repoServed({ ...reads(file), repo: ASKME }), null, String(file));
    }
  });
});

/**
 * A fake GitHub over fetch: every path under a repo but `repo` fails and is
 * recorded; the rest answer as an empty repo with one ready ticket.
 */
const fakeGitHub = (repo: string, file: string, routes: Record<string, unknown> = {}) => {
  const strays: string[] = [];
  const seen: string[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url);
    const method = init?.method ?? 'GET';
    seen.push(`${method} ${pathname}`);
    const under = /^\/repos\/([^/]+\/[^/]+)/.exec(pathname)?.[1];
    if (under !== undefined && under !== repo) {
      strays.push(`${method} ${pathname}`);
      return new Response('{"message":"another repo"}', { status: 500 });
    }
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const rest = pathname.slice(`/repos/${repo}`.length);
    if (method === 'GET' && rest in routes) return json(routes[rest]);
    if (rest === '/contents/.github/governor.json') return json({ type: 'file', encoding: 'base64', content: Buffer.from(file).toString('base64') });
    if (rest === '/issues' && method === 'GET') return json([{ number: 2, title: 'Issue 2', state: 'open', created_at: '2026-08-01T00:00:00Z', user: { login: 'maintainer' }, author_association: 'MEMBER', labels: JSON.parse(file).pickup.ready.map((name: string) => ({ name })) }]);
    if (rest === '/issues/2' && method === 'GET') return json({ number: 2, title: 'Issue 2', state: 'open', body: '', user: { login: 'maintainer' }, author_association: 'MEMBER', labels: JSON.parse(file).pickup.ready.map((name: string) => ({ name })) });
    if (/^\/labels\//.test(rest)) return json({ message: 'Not Found' }, 404);
    if (method === 'GET') return json([]);
    return json({});
  };
  return { strays, seen, fetch: fetch as unknown as typeof globalThis.fetch };
};

/** The turn's dependencies with GitHub real over `fetch`, everything else a fake. */
const depsOver = (fetch: typeof globalThis.fetch): PathDeps => {
  const login = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-a', refreshToken: 'sk-ant-ort01-r', expiresAt: NOW + 3_600_000, scopes: ['user:profile', 'user:inference', 'user:sessions:claude_code'] } });
  let onDisk: string | null = null;
  const sleep = async () => {};
  return {
    github: {
      owners: ['acme', 't-d-d'],
      installations: async (): Promise<Array<{ account: string; repos: string[] }>> => { throw new Error('a fire naming its repo lists no installations'); },
      // One repo's GitHub, real over `fetch`: its reader and its config
      // file read under one fake token.
      repo: (repo: string) => {
        const token = 'ghs_t';
        return {
          token: async () => token,
          reader: async () => githubReader({ token, repo, appId: 1, fetch, sleep }),
          configFile: async () => githubReader({ token, repo, fetch, sleep }).configFile(),
        };
      },
    },
    anthropic: {
      archive: async () => ({ status: 200, body: '{}' }),
      sessions: { list: async () => ({ data: [] }), get: async () => null, events: async () => ({ data: [] }) },
    },
    parameters: {},
    cli: {
      secret: { get: async () => storedLogin(login, { accountUuid: 'a', organizationUuid: 'o' }), put: async () => {} },
      workspace: { prepare: () => {}, writeLogin: (t: string) => { onDisk = t; }, readLogin: () => onDisk, useAccount: () => {} },
      launch: async (_launch: { repo: string }) => ({ status: 0, output: 'https://claude.ai/code/session_01ABC' }),
      probe: async () => ({ ok: true, detail: '' }),
      message: async () => ({ status: 0, output: JSON.stringify({ ok: true, session_id: 'session_01ABC' }) }),
      review: async () => ({ status: 1, output: '' }),
      transcript: async () => ({ skipped: 'none' }),
    },
    state: {
      table: { cursor: async () => null, advance: async () => true, delivered: async () => ({ told: [], failed: [] }), record: async () => {}, sweep: async () => null, recordSweep: async () => true, failedLaunches: async () => [], recordFailedLaunch: async () => {} },
    },
    lane: {} as { enqueue?: (message: { fire: Record<string, unknown> }) => Promise<string> },
    task: {},
    time: { now: () => NOW, sleep, launchTimeoutMs: LAUNCH_TIMEOUT_MS, messageTimeoutMs: MESSAGE_TIMEOUT_MS },
    limits: { cap: 2, messageCeiling: MESSAGE_CEILING },
    log: () => {},
  };
};

describe('fitness: a turn calls GitHub only for its fire\'s repo (served-repos.md)', () => {
  for (const [repo, file, fires] of [
    [ASKME, ASKME_FILE, [{ kind: 'schedule', repo: ASKME }, { kind: 'dispatch', repo: ASKME, prompt: 'hello' }, { kind: 'message', authors: [], repo: ASKME, session: 'session_01ABC', text: 'hi', closing: true }]],
    [FACTORY, FACTORY_FILE, [{ kind: 'schedule', repo: FACTORY, issue: 2 }, { kind: 'review', repo: FACTORY, pr: 3 }, { kind: 'message', authors: [], repo: FACTORY, session: 'session_01ABC', text: 'hi', closing: true }]],
  ] as const) {
    for (const fire of fires) {
      test(`${JSON.stringify(fire)} reads and writes under ${repo} alone`, async () => {
        const github = fakeGitHub(repo, file);
        await runTurn(fire, depsOver(github.fetch) as never).catch(() => {});
        assert.deepEqual(github.strays, []);
        // The turn's error is swallowed: a turn that threw before reaching
        // GitHub would make no stray call and pass vacuously.
        assert.ok(github.seen.includes(`GET /repos/${repo}/contents/${CONFIG_PATH}`), `the turn never read its repo's config: ${github.seen.join('; ')}`);
        // A dispatch by hand reads its repo's config and launches: nothing more.
        if (fire.kind !== 'dispatch') assert.ok(github.seen.some((c) => !c.endsWith(`/contents/${CONFIG_PATH}`)), `the turn reached GitHub past its config read: ${github.seen.join('; ')}`);
      });
    }
  }

  // The stack names no repo of its own, so the bare fire has none to fall back to.
  test('the bare schedule fire sweeps the served repos the installations list, and no other', async () => {
    const github = fakeGitHub(ASKME, ASKME_FILE);
    const launched: string[] = [];
    const deps = depsOver(github.fetch);
    deps.github.installations = async () => [{ account: 't-d-d', repos: [ASKME] }];
    deps.cli.launch = async ({ repo }: { repo: string }) => { launched.push(repo); return { status: 0, output: 'https://claude.ai/code/session_01ABC' }; };
    await runTurn({ kind: 'schedule' }, deps as never);
    assert.deepEqual(github.strays, []);
    assert.deepEqual(launched, [ASKME]);
  });

  // A close can block a ticket in another repo: the closing turn reads only
  // its own repo and queues that ticket's fire for its repo's own turn.
  test('a close that blocks another repo\'s ticket calls nothing under that repo, and queues its fire', async () => {
    const github = fakeGitHub(FACTORY, FACTORY_FILE, {
      '/issues/41/dependencies/blocking': [{ number: 2, state: 'open', title: 'Issue 2', repository_url: `https://api.github.com/repos/${ASKME}` }],
      '/issues/41': { number: 41, title: 'The parser', state: 'closed', state_reason: 'completed' },
    });
    const queued: Array<{ fire: Record<string, unknown> }> = [];
    const deps = depsOver(github.fetch);
    deps.lane.enqueue = async (message: { fire: Record<string, unknown> }) => { queued.push(message); return 'm'; };
    await runTurn({ kind: 'schedule', repo: FACTORY, freed: 41 }, deps as never);
    assert.deepEqual(github.strays, []);
    assert.ok(github.seen.includes(`GET /repos/${FACTORY}/issues/41/dependencies/blocking`), github.seen.join('; '));
    assert.deepEqual(queued.map((q) => [q.fire.kind, q.fire.repo, q.fire.issue]), [['unblocked', ASKME, 2]]);
  });

  test('an unblocked fire calls nothing under the blocker\'s repo', async () => {
    const github = fakeGitHub(ASKME, ASKME_FILE, { '/issues/2/dependencies/blocked_by': [{ number: 41, state: 'closed', title: 'The parser', repository_url: `https://api.github.com/repos/${FACTORY}` }] });
    const launched: string[] = [];
    const deps = depsOver(github.fetch);
    deps.cli.launch = async ({ repo }: { repo: string }) => { launched.push(repo); return { status: 0, output: 'https://claude.ai/code/session_01ABC' }; };
    await runTurn({ kind: 'unblocked', repo: ASKME, issue: 2, blocker: { repo: FACTORY, number: 41, title: 'The parser', reason: 'completed' }, pr: { number: 52, title: 'Parse it', url: `https://github.com/${FACTORY}/pull/52` } }, deps as never);
    assert.deepEqual(github.strays, []);
    assert.ok(github.seen.includes(`GET /repos/${ASKME}/issues/2`), github.seen.join('; '));
    assert.deepEqual(launched, [ASKME]);
  });

  test('the fake fails a path under another repo, so a stray call is seen', async () => {
    const github = fakeGitHub(ASKME, ASKME_FILE);
    await runTurn({ kind: 'schedule', repo: FACTORY }, depsOver(github.fetch) as never).catch(() => {});
    assert.ok(github.strays.length > 0);
  });
});

/**
 * An unlisted owner queues nothing (served-repos.md). The App is public, so
 * anyone can install it and its webhook delivers their events here: the
 * owner list is the one guard on the login's allowance. Every delivery shape
 * the receiver routes is replayed from an unlisted owner's repo, and must
 * queue no fire and log no error; each is first shown to queue one as
 * the factory's, so a fixture that routes nowhere cannot pass for a gated one.
 * HOOK_EVENTS names every event the App subscribes to, and each has a
 * fixture here, so a new event lands with one.
 */
describe('fitness: an unlisted owner queues nothing (served-repos.md)', () => {
  const SECRET = 'whsec_fitness';
  const SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const OWNER = 'https://claude.ai/code/session_01OWNERAAA';
  const WATCHER = 'https://claude.ai/code/session_01WATCHES';
  const person = { login: 'someone', type: 'User' };
  const body = `The change.\n\n<!-- governor:subscribe ${WATCHER} -->\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n${OWNER}`;
  const pr = { number: 12, user: person, author_association: 'OWNER', title: 'A change', html_url: 'https://github.com/x/y/pull/12', body, head: { ref: 'claude/x', sha: SHA }, base: { ref: 'main' } };
  const prIssue = { number: 12, title: 'A change', html_url: 'https://github.com/x/y/pull/12', body, pull_request: { url: 'x' } };
  const issue = { number: 4, title: 'An issue', html_url: 'https://github.com/x/y/issues/4', body: `Filed.\n\n<!-- governor:subscribe ${WATCHER} -->\n\n${OWNER}`, labels: [], user: person, author_association: 'OWNER', assignees: [] };
  const mention = (over: Record<string, unknown> = {}) => ({ id: 7, body: '@gov look at this', html_url: 'https://github.com/x/y/issues/4#c7', user: person, author_association: 'MEMBER', ...over });
  const run = (over: Record<string, unknown>) => ({
    action: 'completed',
    workflow_run: { id: 500, name: 'CI', path: '.github/workflows/ci.yml', workflow_id: 77, head_branch: 'main', head_sha: SHA, status: 'completed', conclusion: 'failure', html_url: 'https://github.com/x/y/actions/runs/500', event: 'push', run_attempt: 1, ...over },
  });

  /** Every delivery shape the receiver routes to a fire, by event. */
  const FIXTURES: Record<string, Array<[string, Record<string, unknown>]>> = {
    issues: [
      ['ready label', { action: 'labeled', issue, label: { name: 'workflow: ready for development' }, sender: person }],
      ['label', { action: 'labeled', issue, label: { name: 'type: bug' }, sender: person }],
      ['unlabel', { action: 'unlabeled', issue, label: { name: 'type: bug' }, sender: person }],
      ['close', { action: 'closed', issue: { ...issue, state_reason: 'completed' }, sender: person }],
      ['reopen', { action: 'reopened', issue, sender: person }],
      ['opened mentioning', { action: 'opened', issue: { ...issue, body: '@gov fix this' }, sender: person }],
      ['assigned to claude', { action: 'assigned', issue, assignee: { login: 'claude' }, sender: person }],
    ],
    issue_dependencies: [
      ['blocker unlinked', { action: 'blocked_by_removed', blocked_issue: { ...issue, html_url: `https://github.com/${FACTORY}/issues/4`, state: 'open', labels: [{ name: 'workflow: ready for development' }] }, blocking_issue: { number: 3, state: 'open', labels: [] }, sender: person }],
    ],
    issue_comment: [
      ['mention', { action: 'created', issue, comment: mention() }],
      ['remark on a PR', { action: 'created', issue: prIssue, comment: mention({ body: 'A remark.' }) }],
    ],
    pull_request_review_comment: [
      ['remark', { action: 'created', pull_request: pr, comment: mention({ body: 'Inverted.', path: 'a.mjs', line: 1 }) }],
    ],
    pull_request_review: [
      ['review', { action: 'submitted', pull_request: pr, review: { id: 9, body: 'Changes.', state: 'changes_requested', html_url: 'x', user: person, author_association: 'OWNER' } }],
    ],
    pull_request: [
      ['opened', { action: 'opened', pull_request: pr, sender: person }],
      ['push', { action: 'synchronize', pull_request: pr, sender: person, before: 'b'.repeat(40), after: SHA }],
      ['merge', { action: 'closed', pull_request: { ...pr, merged: true, merge_commit_sha: SHA }, sender: person }],
      ['close', { action: 'closed', pull_request: { ...pr, merged: false }, sender: person }],
    ],
    workflow_run: [
      ['red on main', run({})],
      ['scheduled red', run({ event: 'schedule' })],
      ['branch run', run({ event: 'workflow_dispatch', head_branch: 'claude/x', conclusion: 'success' })],
    ],
    check_run: [
      ['finished on a PR\'s head', { action: 'completed', check_run: { id: 800, name: 'gate', head_sha: SHA, status: 'completed', conclusion: 'success', app: { id: 15368 }, check_suite: { head_branch: 'claude/x' } } }],
    ],
    status: [
      ['ended on a PR\'s head', { sha: SHA, state: 'failure', context: 'ci/other', branches: [{ name: 'claude/x' }] }],
    ],
    workflow_job: [
      ['shipping job', { action: 'completed', workflow_job: { id: 9001, run_id: 500, run_attempt: 1, head_sha: SHA, head_branch: 'main', name: 'dev / Publish (dev) · deployed: dev', workflow_name: 'Deliver', status: 'completed', conclusion: 'success', html_url: 'https://github.com/x/y/actions/runs/500/job/9001' } }],
    ],
  };

  const from = (repo: string, payload: Record<string, unknown>) => ({ ...payload, repository: { full_name: repo, html_url: `https://github.com/${repo}`, default_branch: 'main' } });

  test('every event the App subscribes to has a fixture', () => {
    assert.deepEqual(Object.keys(FIXTURES).sort(), [...HOOK_EVENTS].sort());
  });

  for (const [event, fixtures] of Object.entries(FIXTURES)) {
    for (const [what, payload] of fixtures) {
      test(`${event} ${what}: queues as the factory's, and nothing from an unlisted owner, at info`, async () => {
        const owners = ['acme', 't-d-d'];
        assert.ok(routeEvent({ event, payload: from(FACTORY, payload), owners, appId: 1 }).fires.length > 0, `the fixture routes nowhere as the factory's: ${routeEvent({ event, payload: from(FACTORY, payload), owners, appId: 1 }).reason}`);
        const queued: unknown[] = [];
        const logged: Array<Record<string, unknown>> = [];
        const raw = JSON.stringify(from('stranger/repo', payload));
        const response = await handle({
          headers: { 'x-github-event': event, 'x-github-delivery': 'd-1', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}` },
          body: raw,
        }, {
          secret: async () => SECRET,
          hookSecret: async () => SECRET,
          listedHooks: async () => null,
          countFire: async () => 'counted' as const,
          repoItem: async () => null,
          owners,
          appId: 1,
          enqueue: async (message) => { queued.push(message); return 'm'; },
          log: (name, context = {}) => { logged.push({ event: name, ...context }); },
        });
        assert.ok(response.statusCode >= 200 && response.statusCode < 300, String(response.statusCode));
        assert.deepEqual(queued, []);
        assert.ok(logged.every((l) => l.level === 'info'), JSON.stringify(logged));
      });
    }
  }
});

/**
 * A served repo's file may replace the instruction in each message kind,
 * and the dispatcher keeps the facts. Each kind is built here
 * through the code that sends it, once with a sentinel prompt: the sentinel
 * is in, the facts are in, the default is out.
 */
const PROD = 'deployed: prod';
/** A red run of CI or Deliver, which the factory's file names its CI and its triage target's workflow. */
const red = (name: string) => ({ kind: 'workflow', name, path: `.github/workflows/${name === 'CI' ? 'ci' : 'deliver'}.yml`, branch: 'main', event: 'push', runId: 500, url: RUN_URL, conclusion: 'failure', headSha: SHA });
const shipped = { kind: 'job', name: 'Publish', workflow: 'Deliver', branch: 'main', runId: 500, jobId: 1, url: `${RUN_URL}/job/1`, headSha: SHA, label: 'deployed: dev', commit: SHA };
const plan = async (invocation: unknown, coverage: unknown, prompts: Record<string, string>) => planWorkflow({ invocation: invocation as never, coverage: coverage as never, prompts, workflows: FACTORY_WORKFLOWS });
const note = async (invocation: unknown, coverage: unknown, prompts: Record<string, string>) => (await plan(invocation, coverage, prompts)).notes[0]!.text;
const triage = async (invocation: unknown, coverage: unknown, prompts: Record<string, string>) => (await plan(invocation, coverage, prompts)).triage!.prompt;
const UNBLOCKED = { kind: 'unblocked' as const, repo: FACTORY, issue: 7, blocker: { repo: ASKME, number: 41, title: 'The parser', reason: 'completed' }, pr: { number: 52, title: 'Parse it', url: 'https://github.com/t-d-d/askme-mcp/pull/52' } };
const CLOSE_FACTS = ['[t-d-d/askme-mcp#41 The parser](https://github.com/t-d-d/askme-mcp/issues/41) closed as completed', '[PR t-d-d/askme-mcp#52 Parse it](https://github.com/t-d-d/askme-mcp/pull/52)', 'It blocked [#7 Title](https://github.com/acme/factory/issues/7).'];
const RUN_FACTS = [RUN_URL, 'backend'];

/** Every kind: the message built with `prompts`, and the facts it carries whatever the prompt. */
const KINDS: Record<string, { build: (prompts: Record<string, string>) => Promise<string> | string, facts: string[] }> = {
  pickup: { build: (p) => promptFor(7, 'Title', FACTORY, 'claimed', p), facts: ["Pickup #7 'Title'"] },
  signOff: { build: (p) => standingLine([], { repo: FACTORY, closing: true, prompts: p }), facts: ['No other open PR or issue in acme/factory names you.'] },
  unblockedReady: { build: (p) => readyPrompt(promptFor(7, 'Title', FACTORY, 'claimed'), UNBLOCKED, p, 'Title'), facts: ["Pickup #7 'Title'", ...CLOSE_FACTS] },
  unblockedSpec: { build: (p) => specPrompt({ fire: UNBLOCKED, title: 'Title', labels: { ready: ['mode: afk'], claim: 'claimed' }, prompts: p }), facts: ["Spec #7 'Title'", ...CLOSE_FACTS, UNATTENDED] },
  unblockedOwnerSpec: { build: (p) => ownerSpecMessage(UNBLOCKED, p, { ready: ['mode: afk'], claim: 'claimed' }, 'Title'), facts: CLOSE_FACTS },
  unblockedClaimed: { build: (p) => unblockedMessage(UNBLOCKED, p, 'Title'), facts: CLOSE_FACTS },
  unblockedNotPlanned: { build: (p) => notPlannedComment({ ...UNBLOCKED, blocker: { ...UNBLOCKED.blocker, reason: 'not_planned' } }, p), facts: ['t-d-d/askme-mcp#41 (`The parser`) closed as not planned'] },
  redScheduledRun: { build: (p) => redRunPrompt({ workflowId: 7, runId: 8, branch: 'main', name: 'Emulator', conclusion: 'failure', url: 'https://github.com/acme/factory/actions/runs/8', commit: 'a1b2c3d4e5f6' }, p), facts: ['A scheduled run of Emulator on main ended failure.', UNATTENDED] },
  ciBreaker: { build: (p) => note(red('CI'), coverageOf([pull(1)]), p), facts: [...RUN_FACTS, '[#1 PR 1](https://github.com/acme/factory/pull/1)'] },
  ciTriage: { build: (p) => triage(red('CI'), coverageOf([pull(1), pull(2)]), p), facts: [...RUN_FACTS, '[#1 PR 1](https://github.com/acme/factory/pull/1)', '[#2 PR 2](https://github.com/acme/factory/pull/2)', UNATTENDED] },
  ciBumpTriage: { build: (p) => triage(red('CI'), coverageOf([pull(1, DEPENDABOT)]), p), facts: [...RUN_FACTS, '[#1 PR 1](https://github.com/acme/factory/pull/1)', UNATTENDED] },
  prodTriage: { build: (p) => triage(red('Deliver'), coverageOf([pull(1)], { label: PROD }), p), facts: [...RUN_FACTS, '[#1 PR 1](https://github.com/acme/factory/pull/1)', UNATTENDED] },
  deployGreen: { build: (p) => note(shipped, coverageOf([pull(1)], { label: 'deployed: dev' }), p), facts: ['[#1 PR 1](https://github.com/acme/factory/pull/1)', 'Your change is deployed to `dev`'] },
  deployGreenMany: { build: (p) => note(shipped, coverageOf([pull(1), pull(2)], { label: 'deployed: dev' }), p), facts: ['[#1 PR 1](https://github.com/acme/factory/pull/1)', '[#2 PR 2](https://github.com/acme/factory/pull/2)', 'Your changes are deployed to `dev`'] },
  deployRed: { build: (p) => note(red('Deliver'), coverageOf([pull(1)], { label: 'deployed: dev' }), p), facts: [...RUN_FACTS, '[#1 PR 1](https://github.com/acme/factory/pull/1)'] },
  deployRedMany: { build: (p) => note(red('Deliver'), coverageOf([pull(1), pull(2)], { label: 'deployed: dev' }), p), facts: [...RUN_FACTS, '[#1 PR 1](https://github.com/acme/factory/pull/1)', '[#2 PR 2](https://github.com/acme/factory/pull/2)'] },
  conflicts: {
    build: (p) => { const m = conflictMessage({ pr: { number: 1, title: 'PR 1', html_url: 'u1' }, base: 'main', head: 'c'.repeat(40), merged: { pr: 2, sha: SHA } }, p); assert.ok(m.fallback.prompt.includes(m.text.split('\n\n')[1]!), 'the fallback carries the instruction'); return m.text; },
    facts: ['[#1 PR 1](u1)', 'c'.repeat(40), '#2 merged', SHA],
  },
};

describe('fitness: a prompt replaces only the instruction (repo-config.md)', () => {
  test('every message kind the schema names is built here', () => {
    assert.deepEqual(Object.keys(KINDS).sort(), Object.keys(PROMPTS).sort());
  });

  for (const [kind, { build, facts }] of Object.entries(KINDS)) {
    test(`${kind}: the prompt replaces the default, and the facts stay`, async () => {
      const fills = PROMPTS[kind]!.fills.map((f) => `{${f}}`).join(' ');
      const sentinel = `SENTINEL ${kind} ${fills}`.trim();
      const text = await build({ [kind]: sentinel });
      assert.ok(text.includes(`SENTINEL ${kind}`), text);
      assert.doesNotMatch(text, /\{[a-z]+\}/, 'every fact the prompt names is written in');
      for (const fact of facts) assert.ok(text.includes(fact), `${fact} missing from ${text}`);
      assert.ok(!text.includes(instruction({}, kind as never, {}).split('{')[0]!), `the default is still in: ${text}`);
      const byDefault = await build({});
      for (const fact of facts) assert.ok(byDefault.includes(fact), `${fact} missing from ${byDefault}`);
    });
  }
});

describe('fitness: every prompt key has a default, and the defaults are generic (repo-config.md)', () => {
  test('each default names no repo\'s skill, file or section', () => {
    for (const [kind, { text }] of Object.entries(PROMPTS)) {
      assert.ok(text.trim() !== '', kind);
      assert.doesNotMatch(text, /CLAUDE\.md|§|skill|docs\/|origin\/main|Verification table|gh-deps|workflow: /i, kind);
    }
  });
});

/**
 * A repo's prompts reach its messages word for word: each instruction, from
 * the factory's file, as the code writes it.
 */
const FACTORY_LOGS = "Read the failed jobs' logs (the ops-tooling skill says how) and find the cause.";
const FACTORY_TEXTS: Record<string, [Record<string, string | number>, string]> = {
  pickup: [{ issue: 7, repo: FACTORY, claim: 'workflow: under development' }, 'Implement GitHub issue #7 in acme/factory through to a reviewable PR.\nGovernor has labelled #7 `workflow: under development` for this session.\nIf earlier sessions worked on #7, read the comments they left on it first, and carry on from any branch they pushed rather than start again.\nBefore you build, read #7 against the code. If the code already does what it asks, or the work is far larger than the ticket reads, comment on #7 saying which and what you found, and stop without building. Leave `workflow: under development` on #7, so pickup does not start it again: once this session ends, governor takes the claim off and leaves the ticket for a person to decide.\nNever edit #7\'s body: its spec belongs to its owner, the session whose link ends it, or else whoever wrote it. Where the spec looks wrong or out of date, say so in a comment on #7 and in your PR description, and build against what the code needs.\nUnattended session: push and raise the PR without asking, `Closes #7`.'],
  signOff: [{}, 'Sign this session off unless you know otherwise (work not on GitHub or in another repo, a check you still owe, or the operator is working with you in this session, which is theirs to end): make `Signing off.` the last line of your reply, and the dispatcher archives the session. Above it, write any `Lesson:` lines CLAUDE.md § Lessons calls for; usually there are none.'],
  unblockedReady: [{}, "Before you build, check the spec against what merged. Where the merge changed what the ticket builds on, say so in a comment on the ticket and in your PR description. Never edit the ticket's body, whether or not a session link ends it: its spec owner updates the spec."],
  unblockedSpec: [{ issue: 7, ready: '`workflow: ready for development` and `mode: afk`', claim: 'workflow: under development' }, "Rewrite #7's spec from what merged (CLAUDE.md § After your PR merges). A decision only a person can make goes into its body as a question, and it stays unlabelled.\nOtherwise mark it `workflow: ready for development` and `mode: afk` and stop, or add `workflow: under development` to it first and take it through to a PR, `Closes #7`."],
  unblockedOwnerSpec: [{ issue: 7, ready: '`workflow: ready for development` and `mode: afk`', claim: 'workflow: under development' }, "This is your ticket, #7: its body ends with this session's link. Rewrite its spec in its body from what merged. If it needs a decision only a person can make, write that into its body as a question and stop.\nOtherwise label it `workflow: ready for development` and `mode: afk` and stop, or build it: add `workflow: under development` to it first, then take it through to a reviewable PR, `Closes #7`."],
  unblockedClaimed: [{ issue: 7 }, 'Check your work on #7 against what merged, and change it where the merge calls for that.'],
  unblockedNotPlanned: [{}, 'Its work will not land as planned. Decide whether this ticket still stands, and what it needs instead.'],
  redScheduledRun: [{}, `${FACTORY_LOGS} Read the docs/constraints/ files that name the workflow file before re-running it: some tiers limit how soon one run may follow another. First search the open issues and PRs for it: if one already covers this failure, comment this run on it and stop. If the fix is in the repo, push it on a new branch from origin/main with a new PR. If it is not (a lapsed credential, a third-party outage), raise an issue saying what failed and what it needs.`],
  ciBreaker: [{ pr: 9 }, `${FACTORY_LOGS} If the cause is in your change, push the fix on a new branch from origin/main with a new PR: PR #9 is merged and its branch is done. If it is not, comment on PR #9 with what you found instead.`],
  ciTriage: [{}, `${FACTORY_LOGS} Work out which merge caused it, and push the fix on a new branch from origin/main with a new PR naming that PR. Then comment on the culprit PR with what broke and a link to your fix.`],
  ciBumpTriage: [{ pr: 9 }, `${FACTORY_LOGS} If the bump caused it, push the fix on a new branch from origin/main with a new PR naming PR #9: the change the new version needs. Where none is in reach, revert the bump in that PR instead and raise an issue naming the bump and what broke, since Dependabot raises it again. Then comment on PR #9 with what broke and a link to your fix. If the bump did not cause it, comment on PR #9 with what you found instead.`],
  prodTriage: [{}, `${FACTORY_LOGS} If a merge caused it, push the fix on a new branch from origin/main with a new PR naming that PR, and comment on it with what broke and a link to your fix. If none did (a prod-only secret, store or quota), raise an issue saying what broke and what the operator must do.`],
  deployGreen: [{ pr: 9, target: 'dev' }, "Run what your PR's Verification table promised at `dev deploy`, if anything, and report the result on PR #9. If it promised nothing there, nothing is owed."],
  deployGreenMany: [{ pr: 9, target: 'dev' }, 'Run what their Verification tables promised at `dev deploy`, if anything, and report the results in one comment on PR #9, the newest. If none promised anything there, nothing is owed.'],
  deployRed: [{ pr: 9 }, `${FACTORY_LOGS} If your change caused it, push the fix on a new branch from origin/main with a new PR. If it did not, nothing is owed; say what you found on PR #9.`],
  deployRedMany: [{ pr: 9 }, `${FACTORY_LOGS} If one of your changes caused it, push the fix on a new branch from origin/main with a new PR. If none did, nothing is owed; say what you found in one comment on PR #9, the newest.`],
  conflicts: [{ base: 'main' }, 'Merge main into your branch, resolve the conflicts, run the checks and push.'],
};

/** The factory's file as a turn serves it: its prompt files read off the checkout, as off the default branch. */
const FACTORY_SERVED = await (async () => {
  const read = readConfig(FACTORY_FILE);
  assert.ok(read.ok, JSON.stringify(read));
  const resolved = await resolveFiles(read.config, async (path) => factoryFile(path));
  assert.ok(resolved.ok, JSON.stringify(resolved));
  return resolved;
})();

describe('fitness: a repo\'s prompts reach its messages word for word (repo-config.md)', () => {
  const read = FACTORY_SERVED;
  test('every kind is pinned', () => {
    assert.deepEqual(Object.keys(FACTORY_TEXTS).sort(), Object.keys(PROMPTS).sort());
  });
  for (const [kind, [fills, want]] of Object.entries(FACTORY_TEXTS)) {
    test(kind, () => assert.equal(instruction(read.config.prompts, kind as never, fills), want));
  }
});

describe('fitness: governor\'s own routes answer to trust.auto, and no route keeps its own rule (trust.md)', () => {
  const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

  for (const path of ['dispatch/conflicts.mjs', 'dispatch/unblocked-fire.mjs', 'dispatch/periodics.mjs', 'dispatch/sweep.mjs']) {
    test(`${path} reads its list from dispatch/trust.mjs, not the fixed set`, () => {
      const text = source(path);
      assert.match(text, /from '\.\/trust\.mjs'/);
      assert.doesNotMatch(text, /\bSUMMONERS\b/);
    });
  }
});

/**
 * A session link in a body routes text into a session only where the
 * repo's trust.relay lets the body's author in. Every place governor reads
 * a session out of a body to route by it goes through the one gate,
 * `relayedBody` (dispatch/webhook/subscribe.mjs), which hands the readers
 * an empty body for an author it does not let in. The owner module
 * (dispatch/webhook/owner.mjs) applies it, and every caller reads owners
 * there.
 */
describe('fitness: a body names a session to route by only through relayedBody (trust.md)', () => {
  const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const READERS = /\b(sessionNamedIn|readPost)\(([^)]*)/g;
  /**
   * Reads that route nothing: the PR review's check of whether governor
   * started the session that wrote a PR, which `trust.review` governs; the
   * receiver's reads of a remark, or of an issue's body for a mention,
   * checked below; and the grammar itself.
   */
  const OUTSIDE = new Set(['dispatch/review.mjs', 'dispatch/webhook/mention.mjs', 'dispatch/webhook/subscribe.mjs']);
  const files = [
    ...readdirSync(new URL('../dispatch/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `dispatch/${f}`),
    ...readdirSync(new URL('../dispatch/webhook/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `dispatch/webhook/${f}`),
    ...readdirSync(new URL('../scripts/lib/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `scripts/lib/${f}`),
  ];

  for (const path of files.filter((f) => !OUTSIDE.has(f))) {
    const calls = [...source(path).matchAll(READERS)];
    if (calls.length === 0) continue;
    test(`${path} reads a body's sessions only through relayedBody`, () => {
      for (const [call, , arg] of calls) assert.match(String(arg), /^relayedBody\(/, `${path}: ${call}`);
    });
  }

  test('the owner module reads every owner through the gate', () => {
    const text = source('dispatch/webhook/owner.mjs');
    assert.match(text, /readPost\(relayedBody\(/);
    assert.doesNotMatch(text, /sessionNamedIn\(/);
  });

  test('the receiver reads a PR\'s or an issue\'s owner only through the owner module', () => {
    const text = source('dispatch/webhook/mention.mjs');
    assert.doesNotMatch(text, /\bsessionNamedIn\(|\brelayedBody\(/);
    for (const [call, , arg] of text.matchAll(READERS)) assert.doesNotMatch(String(arg), /\bon\?\.body|\bpr\?\.body/, call);
    // The one read of an issue's body outside the gate is the mention check on its opening.
    assert.equal([...text.matchAll(/readPost\(issue\?\.body\)/g)].length, 1, 'an issue body read outside the owner module');
    assert.doesNotMatch(text, /readPost\([^)]*\)\.owner/, 'an owner read off a body outside the owner module');
    // A delivery's PR or issue, and an edit's old body, are read once each, the whole read kept (`deliveryReads`).
    assert.match(text, /readOwned\(on, bodies, \{ appId \}\)/);
    assert.match(text, /readOwned\(on, bodies, \{ appId, body: from \}\)/);
    assert.match(text, /ownerNamed\(pr, bodies/);
  });
});

/**
 * A PR's or an issue's owner, and who hears of it, are decided in one
 * module, dispatch/webhook/owner.mjs, from a payload's row or a REST
 * reader's. A second reading could disagree with it.
 */
describe('fitness: a PR\'s or an issue\'s owner is found by one lookup (ticket-roles.md)', () => {
  const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const files = [
    ...readdirSync(new URL('../dispatch/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `dispatch/${f}`),
    ...readdirSync(new URL('../dispatch/webhook/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `dispatch/webhook/${f}`),
    ...readdirSync(new URL('../scripts/lib/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `scripts/lib/${f}`),
  ];
  /** The grammar, and the PR review's check of who wrote a PR, which names no owner to route by. */
  const GRAMMAR = new Set(['dispatch/webhook/subscribe.mjs', 'dispatch/review.mjs']);

  test('no module but the owner module reads an owner link out of a body', () => {
    for (const path of files.filter((f) => !GRAMMAR.has(f) && f !== 'dispatch/webhook/owner.mjs')) {
      assert.doesNotMatch(source(path), /\bsessionNamedIn\(/, path);
    }
  });

  test('no module but the owner module decides who hears of an event', () => {
    for (const path of files.filter((f) => f !== 'dispatch/webhook/owner.mjs')) {
      assert.doesNotMatch(source(path), /export const (hears|subscribersFor|ownerOf|authorOf|ticketAuthor) = /, path);
    }
  });
});

describe('fitness: the receiver relays no comment governor\'s App posts (ticket-roles.md)', () => {
  const SECRET = 'whsec_fitness';
  const APP_ID = 5075844;
  const CLAIM = 'claimed';
  const SPEC = 'https://claude.ai/code/session_01SPECOWNER';
  const WATCHER = 'https://claude.ai/code/session_01WATCHES';
  const BUILDER = 'https://claude.ai/code/session_01BUILDER';
  const GONE = 'https://claude.ai/code/session_01OLDBUILDER';
  const member = { login: 't-d-d', type: 'User' };
  const app = { user: { login: 'governor-app[bot]', type: 'Bot' }, author_association: 'NONE', performed_via_github_app: { id: APP_ID } };
  const at = '2026-11-06T12:00:00.000Z';
  const fire = { kind: 'unblocked' as const, issue: 7, repo: FACTORY, blocker: { repo: FACTORY, number: 3, title: 'The blocker', reason: 'not_planned' } };
  /** Every kind of comment governor posts on an issue, and one it has not written yet. */
  const COMMENTS: Array<[string, string]> = [
    ['a dispatch comment', dispatchMarker({ at, sessionUrl: BUILDER })],
    ['a dispatch comment displacing a builder', dispatchMarker({ at, sessionUrl: BUILDER, displaced: GONE })],
    ['a not-planned close', notPlannedComment(fire, {})],
    ['an unreadable line', waitUnreadableComment('soon')],
    ['a trust refusal', untaskedComment({ author: 'someone', association: 'NONE', what: 'readied' })],
    ['an uncounted ready label', uncountedReadyComment({ author: 'someone', addedBy: [{ label: 'mode: afk', actor: 'labeller[bot]', bot: true }] })],
    ['an issue review', issueComment({ name: 'spec', conclusion: 'edit', text: 'Say what done means.', key: 'k' })],
    ['an issue review\'s loop guard', loopComment('spec', 3)],
    ['a spec owner kept for trusted devices', keptComment(SPEC)],
    ['a deploy', deployedComment({ target: 'prod', workflow: 'Deliver', url: `https://github.com/${FACTORY}/actions/runs/1/job/2`, commit: 'a'.repeat(40) })],
    ['a launch that failed', launchFailedComment({ until: at, failed: 'launch' })],
    ['a claim that failed', launchFailedComment({ until: at, failed: 'claim' })],
    ['a ticket a live builder holds', heldComment({ session: 'session_01BUILDER', url: BUILDER })],
    ['a kind not written yet, mentioning @gov', '@gov governor says something new here.'],
  ];
  const issue = (labels: string[]) => ({
    number: 7,
    title: 'A ticket',
    state: 'open',
    labels: labels.map((name) => ({ name })),
    html_url: `https://github.com/${FACTORY}/issues/7`,
    body: `The spec.\n\n<!-- governor:subscribe ${WATCHER} -->\n\n${SPEC}`,
    user: member,
    author_association: 'OWNER',
    assignees: [],
  });
  const delivered = async (labels: string[], body: string) => {
    const queued: Array<Record<string, any>> = [];
    const raw = JSON.stringify({ action: 'created', issue: issue(labels), comment: { id: 70, html_url: `https://github.com/${FACTORY}/issues/7#issuecomment-70`, ...app, body }, repository: { full_name: FACTORY, default_branch: 'main' }, sender: app.user });
    await handle({
      headers: { 'x-github-event': 'issue_comment', 'x-github-delivery': 'd-1', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}` },
      body: raw,
    } as never, {
      secret: async () => SECRET,
      hookSecret: async () => SECRET,
      listedHooks: async () => null,
      countFire: async () => 'counted' as const,
      repoItem: async () => hookItem({ switches: new Map(SWITCHES.map((name) => [name, true])), ready: ['mode: afk'], claim: CLAIM }),
      owners: ['acme'],
      appId: APP_ID,
      enqueue: async (message: Record<string, any>) => { queued.push(message); return 'm'; },
      log: () => {},
    } as never);
    return queued.map((q) => q.fire.kind);
  };

  for (const [what, body] of COMMENTS) {
    test(`${what}: no message, ticket or summons fire, on a claimed ticket or an unclaimed one`, async () => {
      for (const labels of [[CLAIM], ['mode: afk'], []]) {
        const kinds = await delivered(labels, body);
        assert.deepEqual(kinds.filter((k) => k === 'message' || k === 'ticket' || k === 'dispatch'), [], `labelled ${JSON.stringify(labels)}: ${JSON.stringify(kinds)}`);
      }
    });
  }

  test('a person\'s comment on the same ticket still reaches its roles, so the check above is not empty', async () => {
    const queued: Array<Record<string, any>> = [];
    const routed = routeEvent({ event: 'issue_comment', payload: { action: 'created', issue: issue([]), comment: { id: 71, html_url: 'x', user: member, author_association: 'OWNER', body: 'A remark.' }, repository: { full_name: FACTORY, default_branch: 'main' }, sender: member }, owners: ['acme'], appId: APP_ID });
    queued.push(...routed.fires);
    assert.ok(queued.some((q) => q.fire.kind === 'message'), routed.reason);
  });

  /** Every kind of comment governor posts on a PR: the PR review's, each verdict, and the trust refusal. */
  const marker = reviewMarker('a'.repeat(40), 'b'.repeat(64));
  const ON_PRS: Array<[string, string]> = [
    ['a pass', `Passes the PR review: closes #7 as written.\n\n${marker}`],
    ['a pass the owner merges', `Passes the PR review: closes #7 as written. The repo's owner merges it.\n\n${marker}`],
    ['a fail an edit meets', `Waits for a description edit: name the criterion (test 2). An edit to the description meets it, and the review runs again on the edit.\n\n${marker}`],
    ['a fail a person meets', `Waits for a person: the change adds an IAM grant (test 7). No edit to the description makes it pass. A person merges it.\n\n${marker}`],
    ['a conflict', `Passes the PR review, but conflicts with its base: merging the base branch in is the author session's to push, and the review runs again on the push. Closes #7.\n\n${marker}`],
    ['a trust refusal of a summons', untaskedComment({ author: 'someone', association: 'NONE', what: 'summoned' })],
    ...COMMENTS,
  ];
  const pr = { number: 12, title: 'A change', html_url: `https://github.com/${FACTORY}/pull/12`, body: `The change.\n\n<!-- governor:subscribe ${WATCHER} -->\n\n${SPEC}`, pull_request: { url: 'x' }, user: member, author_association: 'OWNER' };
  const onPr = (body: string) => routeEvent({ event: 'issue_comment', payload: { action: 'created', issue: pr, comment: { id: 72, html_url: 'x', ...app, body }, repository: { full_name: FACTORY, default_branch: 'main' }, sender: app.user }, owners: ['acme'], appId: APP_ID });

  for (const [what, body] of ON_PRS) {
    test(`${what} on a PR: no message or summons fire, to its owner or anyone`, () => {
      const routed = onPr(body);
      assert.deepEqual(routed.fires.map((f) => f.fire.kind), [], routed.reason);
      assert.match(routed.reason, /record for people/);
    });
  }

  test('a person\'s comment on the same PR still reaches its owner, and nobody for its subscribe line, so the check above is not empty', () => {
    const routed = routeEvent({ event: 'issue_comment', payload: { action: 'created', issue: pr, comment: { id: 73, html_url: 'x', user: member, author_association: 'OWNER', body: 'A remark.' }, repository: { full_name: FACTORY, default_branch: 'main' }, sender: member }, owners: ['acme'], appId: APP_ID });
    assert.deepEqual(routed.fires.map((f) => [f.fire.kind, (f.fire as { session?: string }).session]), [['message', SPEC]]);
  });
});

/**
 * A ticket's roles are found one way wherever governor looks for them, as a
 * PR's owner is: every path that messages a ticket's roles calls `rolesOf`
 * (dispatch/roles.mjs), and the builder lookup it wraps is called from
 * nowhere else.
 */
describe('fitness: a ticket\'s roles are found one way (ticket-roles.md)', () => {
  const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const files = [
    ...readdirSync(new URL('../dispatch/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `dispatch/${f}`),
    ...readdirSync(new URL('../dispatch/webhook/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `dispatch/webhook/${f}`),
    ...readdirSync(new URL('../scripts/lib/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => `scripts/lib/${f}`),
  ];

  test('buildersOf is called from rolesOf alone', () => {
    const callers = files.filter((f) => f !== 'dispatch/builders.mjs' && /\bbuildersOf\(/.test(source(f)));
    assert.deepEqual(callers, ['dispatch/roles.mjs']);
    assert.equal([...source('dispatch/roles.mjs').matchAll(/\bbuildersOf\(/g)].length, 1);
  });

  test('one closing-keyword grammar, under dispatch/webhook/, serves the receiver and closedBy', () => {
    const grammars = files.filter((f) => /close\[sd\]\?/.test(source(f)));
    assert.deepEqual(grammars, ['dispatch/webhook/closing.mjs']);
    for (const user of ['dispatch/pr-body.mjs', 'dispatch/webhook/mention.mjs']) {
      assert.match(source(user), /from '\.\/(?:webhook\/)?closing\.mjs'/, user);
    }
  });

  test('the role lines are written in one place', () => {
    const writers = files.filter((f) => /You are its spec owner/.test(source(f)) || /You are its builder[;.]/.test(source(f)));
    assert.deepEqual(writers, ['dispatch/webhook/roles-text.mjs']);
  });

  for (const path of ['dispatch/ticket-fire.mjs', 'dispatch/dispatch-fire.mjs', 'dispatch/workflow.mjs', 'dispatch/unblocked-fire.mjs', 'dispatch/told.mjs']) {
    test(`${path} finds a ticket's roles with rolesOf`, () => {
      assert.match(source(path), /\brolesOf\(\{/);
    });
  }
});
