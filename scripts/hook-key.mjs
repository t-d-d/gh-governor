#!/usr/bin/env node
/**
 * Mint one hook's key and set up its caller: read governor's hook secret and
 * the stack's `WebhookUrl` output with the operator's AWS identity, derive the key for
 * a repo, a hook and a key version (dispatch/webhook/hook.mjs), and build the
 * hook's full URL.
 *
 *   node scripts/hook-key.mjs --repo <owner/repo> --hook <name> [--version <n>]
 *     [--env <environment> | --repository] [--url-secret]
 *     [--key-name <name>] [--url-name <name>]
 *     [--parameter-store <prefix> --target-profile <aws profile>
 *       [--target-region <region>] [--target-account <id>]]
 *     [--profile <aws profile>] [--stack governor]
 *
 * Without `--version`, the version is the hook's `keyVersion` in the repo's
 * config file on its default branch, so a new hook's config change merges
 * first. With `--env`, it saves the key as a secret and the URL as a variable
 * in that environment of the repo, which must exist, and never shows the key.
 * `--repository` does the same on the repo itself, with no environment. With
 * `--url-secret` the URL is saved as a secret in place of a variable, as a
 * public repo needs, since its run logs show a variable's value. Without
 * `--env` or `--repository`, stdout is `v<version>.<hex key>` and nothing else, and stderr
 * has the URL and the two commands that save both values. The caller needs the
 * version for its header's `v=`, and the hex digits, as text, to sign with.
 *
 * `--parameter-store <prefix>` writes the key, a SecureString, to
 * `<prefix>/hook-key` and the URL, a String, to `<prefix>/hook-url`, in the
 * account `--target-profile` reaches, and overwrites both on a second run.
 * `--profile` still reads governor's stack and its secret. The script prints
 * the target account before it writes, and with `--target-account` writes only
 * where that is the account. It shows neither value, and the key reaches the
 * aws CLI in a file only this user may read.
 *
 * Run it once per hook, and again after raising the hook's `keyVersion`. It
 * needs Node, the aws CLI with access to the stack, and the gh CLI logged in
 * as someone who may read the repo and, for `--env` or `--repository`, set its
 * secrets.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs as nodeParseArgs } from 'node:util';
import { HOOK_NAME, REPO_NAME } from '../dispatch/webhook/fire.mjs';
import { hookKey } from '../dispatch/webhook/hook.mjs';
import { CONFIG_PATH, readConfig } from '../dispatch/repo-config.mjs';
import { isCliEntry } from './lib/cli-entry.mjs';
import { PARAMETERS, getArgv } from './lib/parameter-store.mjs';
import { URL_OUTPUT, readWebhookUrl, urlUnder } from './lib/conformance-webhook-url.mjs';
import { holdSignals, runStoppable } from './lib/stoppable.mjs';

/** The hook secret's parameter, which the operator writes once (scripts/save-secret.mjs). */
export const HOOK_SECRET_ID = PARAMETERS['hook-secret'];
/** The stack read when `--stack` is unset, as in scripts/run-turn.mjs. */
export const DEFAULT_STACK = 'governor';
export const DEFAULT_KEY_NAME = 'GOVERNOR_HOOK_KEY';
export const DEFAULT_URL_NAME = 'GOVERNOR_HOOK_URL';
/** The parameters under `--parameter-store`'s prefix. */
export const KEY_PARAMETER = 'hook-key';
export const URL_PARAMETER = 'hook-url';

/**
 * A prefix Parameter Store takes as a path: `/` and one or more names of
 * letters, digits, `_`, `.` and `-`, with no `/` at the end.
 */
const PREFIX = /^(\/[A-Za-z0-9_.-]+)+$/;
/** Parameter Store refuses a name whose first level begins `aws` or `ssm`, in any case. */
const RESERVED_PREFIX = /^\/(aws|ssm)/i;
/** Parameter Store's deepest name, in levels. The prefix leaves one for its parameters. */
const MAX_LEVELS = 15;
/** An AWS region's name, such as eu-west-1 or us-gov-west-1. */
const REGION = /^[a-z]{2}(-[a-z]+)+-[0-9]+$/;

/** The environments API's largest page. */
const PER_PAGE = 100;

/**
 * @typedef {{
 *   repo: string, hook: string, version?: number, profile?: string, stack?: string, env?: string,
 *   repository?: true, urlSecret?: true, keyName: string, urlName: string,
 *   parameterStore?: string, targetProfile?: string, targetRegion?: string, targetAccount?: string,
 * }} Args
 * @typedef {{
 *   aws: (argv: string[]) => string,
 *   gh: (argv: string[], input?: string) => string,
 *   out: (line: string) => void,
 *   err: (line: string) => void,
 *   hold: () => void,
 * }} Io
 *   `aws` and `gh` answer the CLI's stdout and throw with its message when
 *   the call fails. `gh` takes `input` on stdin.
 *   `hold` keeps a signal waiting until the run is over, so that it leaves no key file.
 */

/**
 * A secret or variable name GitHub takes: letters, digits and underscores,
 * not starting with a digit or with `GITHUB_`, in any case.
 *
 * @param {string} flag
 * @param {string} name
 */
const githubName = (flag, name) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /^GITHUB_/i.test(name)) {
    throw new Error(`${flag} is a name GitHub takes: letters, digits and underscores, not starting with a digit or GITHUB_`);
  }
  return name;
};

/**
 * @param {string[]} argv
 * @returns {Args}
 */
export const parseArgs = (argv) => {
  const { values } = nodeParseArgs({
    args: argv,
    options: {
      repo: { type: 'string' }, hook: { type: 'string' }, version: { type: 'string' }, profile: { type: 'string' },
      stack: { type: 'string' }, env: { type: 'string' }, 'key-name': { type: 'string' }, 'url-name': { type: 'string' },
      repository: { type: 'boolean' }, 'url-secret': { type: 'boolean' },
      'parameter-store': { type: 'string' }, 'target-profile': { type: 'string' },
      'target-region': { type: 'string' }, 'target-account': { type: 'string' },
    },
  });
  if (!REPO_NAME.test(values.repo ?? '')) throw new Error('--repo is the served repo, as owner/repo');
  if (!HOOK_NAME.test(values.hook ?? '')) throw new Error('--hook is the hook\'s name in the repo\'s config file: lower-case letters, digits and hyphens');
  if (values.version !== undefined && !/^[1-9][0-9]{0,8}$/.test(values.version)) throw new Error('--version is the hook\'s keyVersion, a positive whole number');
  if (values.env !== undefined && values.env.trim() === '') throw new Error('--env is the name of an environment of the repo');
  if (values.env !== undefined && values.repository) throw new Error('--env and --repository are refused together: --env saves to an environment of the repo, --repository to the repo itself');
  const store = values['parameter-store'];
  if (store === undefined) {
    for (const flag of ['target-profile', 'target-region', 'target-account']) {
      if (values[/** @type {'target-profile'} */ (flag)] !== undefined) throw new Error(`--${flag} names where --parameter-store writes, and is refused without it`);
    }
  } else {
    if (!PREFIX.test(store)) throw new Error('--parameter-store is a Parameter Store path: it starts with /, does not end with one, and holds letters, digits, _, . and - between');
    if (RESERVED_PREFIX.test(store)) throw new Error('--parameter-store may not begin with aws or ssm, which Parameter Store keeps for itself');
    if (store.split('/').length - 1 >= MAX_LEVELS) throw new Error(`--parameter-store has at most ${MAX_LEVELS - 1} levels, so its parameters stay within Parameter Store's ${MAX_LEVELS}`);
    if (values['target-region'] !== undefined && !REGION.test(values['target-region'])) throw new Error('--target-region is an AWS region\'s name, such as eu-west-1');
    if (!values['target-profile']) throw new Error('--parameter-store needs --target-profile, the AWS profile that writes in the served repo\'s account');
    if (values.env !== undefined) throw new Error('--parameter-store and --env are refused together: --parameter-store writes to Parameter Store, --env to an environment of the repo');
    if (values.repository) throw new Error('--parameter-store and --repository are refused together: --parameter-store writes to Parameter Store, --repository to the repo itself');
    for (const flag of ['url-secret', 'key-name', 'url-name']) {
      if (values[/** @type {'url-secret'} */ (flag)] !== undefined) throw new Error(`--${flag} names what is saved in GitHub, and is refused with --parameter-store, which names its parameters ${KEY_PARAMETER} and ${URL_PARAMETER}`);
    }
    if (values['target-account'] !== undefined && !/^[0-9]{12}$/.test(values['target-account'])) throw new Error('--target-account is an AWS account id, 12 digits');
  }
  const keyName = githubName('--key-name', values['key-name'] ?? DEFAULT_KEY_NAME);
  const urlName = githubName('--url-name', values['url-name'] ?? DEFAULT_URL_NAME);
  // GitHub matches a secret's name in any case, so the URL's secret would
  // replace the key. A variable lives apart from secrets and may share it.
  if (values['url-secret'] && keyName.toUpperCase() === urlName.toUpperCase()) {
    throw new Error('--key-name and --url-name name one secret with --url-secret, so the URL would overwrite the key: give them different names');
  }
  return {
    repo: /** @type {string} */ (values.repo),
    hook: /** @type {string} */ (values.hook),
    ...(values.version === undefined ? {} : { version: Number(values.version) }),
    ...(values.profile ? { profile: values.profile } : {}),
    ...(values.stack ? { stack: values.stack } : {}),
    ...(values.env === undefined ? {} : { env: values.env }),
    ...(values.repository ? { repository: /** @type {const} */ (true) } : {}),
    ...(values['url-secret'] ? { urlSecret: /** @type {const} */ (true) } : {}),
    ...(store === undefined ? {} : { parameterStore: store }),
    ...(values['target-profile'] ? { targetProfile: values['target-profile'] } : {}),
    ...(values['target-region'] ? { targetRegion: values['target-region'] } : {}),
    ...(values['target-account'] ? { targetAccount: values['target-account'] } : {}),
    keyName,
    urlName,
  };
};

/**
 * The line a caller stores: `v<version>.<hex key>`.
 *
 * @param {{ repo: string, hook: string, version: number, profile?: string }} args
 * @param {(secretId: string, profile: string | undefined) => string} readSecret
 */
export const keyLine = (args, readSecret) => {
  const secret = readSecret(HOOK_SECRET_ID, args.profile).trim();
  if (secret === '') throw new Error(`${HOOK_SECRET_ID} is empty`);
  return `v${args.version}.${hookKey(secret, args.repo, args.hook, args.version)}`;
};

/**
 * The hook's full URL under the stack's `WebhookUrl`.
 *
 * @param {string} base
 * @param {string} repo
 * @param {string} hook
 */
export const hookUrl = (base, repo, hook) => urlUnder(base, `hooks/${repo}/${hook}`);

/**
 * The hook's `keyVersion` in the repo's config file on its default branch.
 *
 * @param {Args} args
 * @param {Io['gh']} gh
 * @returns {number}
 */
const configuredVersion = ({ repo, hook }, gh) => {
  const refuse = (/** @type {string} */ why) => new Error(
    `cannot read hook ${hook}'s keyVersion for ${repo}: ${why}. A new hook's config change must merge to the default branch first, or pass --version`,
  );
  let text;
  try {
    // No ref: the contents API reads the default branch.
    text = gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${CONFIG_PATH}`]);
  } catch (error) {
    const message = /** @type {Error} */ (error).message;
    if (/HTTP 404/.test(message)) throw refuse(`${repo} has no ${CONFIG_PATH} on its default branch, or gh cannot see the repo`);
    throw new Error(`gh could not read ${CONFIG_PATH} from ${repo} for hook ${hook}: ${message}`);
  }
  const read = readConfig(text);
  if (!read.ok) throw refuse(`${CONFIG_PATH} is invalid (${read.fault})`);
  if (read.config.features.hooks !== true) throw refuse(`${CONFIG_PATH} turns hooks off`);
  const listed = read.config.hooks.find((h) => h.name === hook);
  if (listed === undefined) throw refuse(`${CONFIG_PATH} lists no hook named ${hook}`);
  return listed.keyVersion;
};

/**
 * Every environment name the repo has, page by page.
 *
 * @param {string} repo
 * @param {Io['gh']} gh
 * @returns {string[]}
 */
const environmentsOf = (repo, gh) => {
  /** @type {string[]} */
  const names = [];
  for (let page = 1; ; page += 1) {
    const { total_count: total, environments = [] } = JSON.parse(gh(['api', `repos/${repo}/environments?per_page=${PER_PAGE}&page=${page}`]));
    names.push(...environments.map((/** @type {{ name: string }} */ e) => e.name));
    if (environments.length === 0 || names.length >= total) return names;
  }
};

/**
 * A word a POSIX shell reads back as itself.
 *
 * @param {string} word
 */
const shellWord = (word) => (/^[A-Za-z0-9_./:@=,+-]+$/.test(word) ? word : `'${word.replaceAll('\'', '\'\\\'\'')}'`);

/**
 * The two commands that save the key and the URL, for an owner who runs them
 * by hand. The secret's run repeats the flags this one was given. Its key goes
 * to a shell variable and from there to gh's stdin through printf, a shell
 * builtin, so the key is in no command line. A plain pipe would start gh even
 * when the run fails, and gh would save the empty stdin over a working key.
 * The parentheses make it a subshell, so the variable ends with the command
 * and does not stay in, or overwrite a `key` of, the owner's shell.
 *
 * @param {Args} args
 * @param {string} url
 * @returns {string[]}
 */
export const saveCommands = (args, url) => {
  const run = ['node', 'scripts/hook-key.mjs', '--repo', args.repo, '--hook', args.hook,
    ...(args.version === undefined ? [] : ['--version', String(args.version)]),
    ...(args.profile ? ['--profile', args.profile] : []),
    ...(args.stack ? ['--stack', args.stack] : []),
  ].map(shellWord).join(' ');
  const scope = `--repo ${shellWord(args.repo)} --env <environment>`;
  return [
    `(key="$(${run})" && printf '%s' "$key" | gh secret set ${args.keyName} ${scope})`,
    `gh ${args.urlSecret ? 'secret' : 'variable'} set ${args.urlName} ${scope} --body ${shellWord(url)}`,
  ];
};

/**
 * The account `--target-profile` reaches, checked against `--target-account`.
 * A profile that cannot sign in stops the run here, before the hook secret is
 * read and before anything is written.
 *
 * @param {Args} args
 * @param {Io} io
 * @param {string[]} target - The profile and region flags of every call that writes.
 */
const targetAccount = (args, io, target) => {
  let account;
  try {
    account = io.aws(['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text', ...target]).trim();
  } catch (error) {
    throw new Error(`profile ${args.targetProfile} could not say which account it reaches${args.targetRegion ? ` in ${args.targetRegion}` : ''}, so nothing was written: ${/** @type {Error} */ (error).message}`);
  }
  if (args.targetAccount !== undefined && account !== args.targetAccount) {
    throw new Error(`profile ${args.targetProfile} reaches account ${account}, not ${args.targetAccount} as --target-account says, so nothing was written`);
  }
  return account;
};

/**
 * Writes the key and the URL to Parameter Store, overwriting both. Each value
 * reaches the aws CLI as `file://` in a folder only this user may read, so
 * the key is in no command's arguments, and AWS CLI v1 cannot take the URL
 * for one to fetch. The folder is removed whether the writes pass or fail.
 *
 * @param {Args & { parameterStore: string }} args
 * @param {Io} io
 * @param {{ key: string, url: string, account: string, target: string[] }} values
 */
const writeParameters = (args, io, { key, url, account, target }) => {
  const keyName = `${args.parameterStore}/${KEY_PARAMETER}`;
  const urlName = `${args.parameterStore}/${URL_PARAMETER}`;
  io.hold();
  const dir = mkdtempSync(join(tmpdir(), 'hook-key-'));
  try {
    const put = (/** @type {string} */ name, /** @type {string} */ type, /** @type {string} */ value) => {
      const file = join(dir, name.slice(name.lastIndexOf('/') + 1));
      writeFileSync(file, value, { mode: 0o600 });
      io.aws(['ssm', 'put-parameter', '--name', name, '--type', type, '--value', `file://${file}`, '--overwrite', ...target]);
    };
    put(keyName, 'SecureString', key);
    try {
      put(urlName, 'String', url);
    } catch (error) {
      throw new Error(`account ${account} now holds ${keyName}, but writing ${urlName} failed: ${/** @type {Error} */ (error).message}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  io.out(`Account ${account}, Parameter Store:`);
  io.out(`  ${keyName}: the hook's key, version ${args.version}, for the action's hook-key-parameter`);
  io.out(`  ${urlName}: the hook's URL, for the action's hook-url-parameter`);
};

/**
 * One run: the key and the URL, then either both printed as above, or both
 * saved to `--env` or `--repository`, or both written to `--parameter-store`.
 *
 * @param {Args} args
 * @param {Io} io
 */
export const run = (args, io) => {
  const stack = args.stack ?? DEFAULT_STACK;
  const base = readWebhookUrl(stack, args.profile, io.aws);
  if (base === undefined) throw new Error(`stack ${stack} has no ${URL_OUTPUT} output, so there is no URL for the hook`);
  const url = hookUrl(base, args.repo, args.hook);
  const version = args.version ?? configuredVersion(args, io.gh);
  if (args.env !== undefined) {
    // GitHub matches an environment's name in any case. Checked before the
    // hook secret is read, so a run that can write nothing never reads it.
    const wanted = args.env.toLowerCase();
    const names = environmentsOf(args.repo, io.gh);
    if (!names.some((name) => name.toLowerCase() === wanted)) {
      throw new Error(`${args.repo} has no environment named ${args.env}, and this script creates none. `
        + (names.length === 0 ? `${args.repo} has no environments.` : `Its environments: ${names.join(', ')}.`));
    }
  }
  const target = args.targetProfile === undefined ? [] : ['--profile', args.targetProfile, ...(args.targetRegion ? ['--region', args.targetRegion] : [])];
  // Checked before the hook secret is read, as the environment is.
  const account = args.parameterStore === undefined ? undefined : targetAccount(args, io, target);
  if (account !== undefined) io.err(`Writing to account ${account}, with profile ${args.targetProfile}${args.targetRegion ? ` in ${args.targetRegion}` : ''}.`);
  const key = keyLine({ repo: args.repo, hook: args.hook, version, ...(args.profile ? { profile: args.profile } : {}) }, (secretId, profile) => io.aws([
    ...getArgv(secretId),
    ...(profile ? ['--profile', profile] : []),
  ]));

  if (args.parameterStore !== undefined && account !== undefined) {
    writeParameters({ ...args, parameterStore: args.parameterStore, version }, io, { key, url, account, target });
    return;
  }

  if (args.env === undefined && !args.repository) {
    io.out(key);
    io.err(`The hook's URL: ${url}`);
    io.err('Save the key and the URL in the caller\'s environment:');
    for (const command of saveCommands(args, url)) io.err(`  ${command}`);
    io.err('For a repo whose deploy uses no environment, leave out --env <environment> in both to save on the repo itself.');
    return;
  }

  const scope = ['--repo', args.repo, ...(args.env === undefined ? [] : ['--env', args.env])];
  const where = args.env === undefined ? args.repo : `${args.repo}'s ${args.env} environment`;
  const urlKind = args.urlSecret ? 'secret' : 'variable';
  io.gh(['secret', 'set', args.keyName, ...scope], key);
  try {
    // A secret's value goes on stdin, as the key's does.
    if (args.urlSecret) io.gh(['secret', 'set', args.urlName, ...scope], url);
    else io.gh(['variable', 'set', args.urlName, ...scope, '--body', url]);
  } catch (error) {
    throw new Error(`${where} now holds the secret ${args.keyName}, but saving the ${urlKind} ${args.urlName} failed: ${/** @type {Error} */ (error).message}`);
  }
  io.out(args.env === undefined ? `${args.repo}, on the repository:` : `${args.repo}, environment ${args.env}:`);
  io.out(`  secret ${args.keyName}: the hook's key, version ${version}`);
  io.out(`  ${urlKind} ${args.urlName}: ${url}`);
};

/**
 * Runs a CLI and answers its stdout, throwing with its stderr on failure.
 *
 * @param {string} cli
 * @param {string[]} argv
 * @param {string} [input]
 */
const runCli = (cli, argv, input) => {
  const done = spawnSync(cli, argv, { encoding: 'utf8', input: input ?? '', stdio: ['pipe', 'pipe', 'pipe'] });
  if (done.error) throw new Error(`${cli} could not run: ${done.error.message}`);
  if (done.status !== 0) throw new Error(`${cli} ${argv.slice(0, 2).join(' ')} failed: ${String(done.stderr ?? '').trim()}`);
  return String(done.stdout);
};

if (isCliEntry(import.meta.url, process.argv[1])) {
  await runStoppable(() => {
    run(parseArgs(process.argv.slice(2)), {
      aws: (argv) => runCli('aws', argv),
      gh: (argv, input) => runCli('gh', argv, input),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
      hold: holdSignals,
    });
  });
}
