/**
 * Which repos the dispatcher serves: a repo an account on the
 * stack's owner list installed the dispatcher's App on, whose default
 * branch carries a config file that reads valid (dispatch/repo-config.mjs).
 *
 * The bare schedule fire lists the App's installations on listed owners and
 * keeps the repos whose file reads valid ({@link servedRepos}); a fire that
 * names its repo reads that one repo ({@link repoServed}). A listing or a
 * token mint that fails refuses the turn. A contents read that fails refuses
 * that repo's part of the turn, and is never taken for a missing file. No
 * file is `not served`, at info, or at warn naming the file to add where
 * the repo still has the older `.github/dispatch.json`. A file that fails its schema, or names an
 * environment no one environment in the login's list has, is an alarmed
 * `dispatch-config-invalid` naming the repo and the fault. An environment
 * list read that fails refuses the repo's part as a failed contents read does.
 * So does a prompt file's read; a prompt file that is
 * missing or empty is `dispatch-config-invalid`, naming the key and path.
 *
 * An environment alias, `~name` (scripts/lib/environment-aliases.mjs), is
 * looked up in the operator's `/governor/environment-aliases` for the repo,
 * then resolved as a name or ID is. The parameter is read only for a file
 * that gives an alias. An alias it does not map for the repo, an alias with
 * no parameter, or a parameter not in its shape is `dispatch-config-invalid`,
 * and no fault shows what an alias maps to. A read of the parameter that
 * fails refuses the repo's part as a failed contents read does.
 */

import { CONFIG_PATH, OLD_CONFIG_PATH, environmentFrom, isBridge, namesEnvironment, readConfig, resolveFiles } from './repo-config.mjs';
import { ENVIRONMENT_ALIASES, aliasMapOf, aliasOf, mappedAlias } from '../scripts/lib/environment-aliases.mjs';
import { ownerListed } from './webhook/fire.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';

/** The event an invalid config file logs; its own alarm pages on it (infra/governor.cfn.yml). */
export const CONFIG_INVALID = 'dispatch-config-invalid';

/**
 * @typedef {{ repo: string, token: string, config: import('./repo-config.mjs').RepoConfig }} Served
 *
 * @typedef {{
 *   owners: readonly string[],
 *   token: (repo: string) => Promise<string>,
 *   config: (repo: string, token: string, path?: string) => Promise<string | null>,
 *   environments: () => Promise<unknown>,
 *   environmentAliases: () => Promise<string>,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 * }} Reads
 *   `token`: an installation token for the repo; a mint that fails throws.
 *   `config`: the config file's text on the repo's default branch, or the
 *   text of the file at `path` beside it (a prompt file), null
 *   when GitHub says it is not there; any other failure throws.
 *   `environments`: the login's cloud environment list, parsed, read only
 *   for a file that names its environment, or whose pickup `byLabel`
 *   entries name any environment; a read that fails throws.
 *   `environmentAliases`: the text of the operator's
 *   `/governor/environment-aliases`, empty where there is none, read only
 *   for a file that gives an alias; a read that fails throws.
 */

/** Whether `account` is on the owner list: the receiver's own test (webhook/fire.mjs). */
export { ownerListed };

/**
 * One repo's file, read and judged: served, not served, or unread (the
 * error, and what could not be read, for the caller to refuse on).
 *
 * @param {Reads} reads
 * @param {string} repo
 * @returns {Promise<{ served: Served } | { notServed: true } | { unread: string, what: string }>}
 */
const judge = async ({ token: mint, config, environments, environmentAliases, log }, repo) => {
  const token = await mint(repo);
  /** @type {string | null} */
  let text;
  try {
    text = await config(repo, token);
  } catch (error) {
    log('dispatch-config-unread', { level: 'error', repo, error: messageOf(error) });
    return { unread: messageOf(error), what: `${repo}'s ${CONFIG_PATH}` };
  }
  if (text === null) {
    // A repo still on the file before #525 is told which file to add. A
    // failed read of the old file is only a lost hint: the repo is unserved
    // either way.
    const old = await config(repo, token, OLD_CONFIG_PATH).catch(() => null);
    if (old !== null) log('dispatch-not-served', { level: 'warn', repo, reason: `no ${CONFIG_PATH} on its default branch, and governor no longer reads ${OLD_CONFIG_PATH}: add ${CONFIG_PATH}, one section per feature (docs/serving-a-repo.md)` });
    else log('dispatch-not-served', { level: 'info', repo, reason: `no ${CONFIG_PATH} on its default branch` });
    return { notServed: true };
  }
  const parsed = readConfig(text);
  if (!parsed.ok) {
    log(CONFIG_INVALID, { level: 'error', repo, fault: parsed.fault });
    return { notServed: true };
  }
  /** @type {Awaited<ReturnType<typeof resolveFiles>>} */
  let read;
  try {
    read = await resolveFiles(parsed.config, (path) => config(repo, token, path).catch((error) => { throw new Error(`${path}: ${messageOf(error)}`); }));
  } catch (error) {
    log('dispatch-config-unread', { level: 'error', repo, error: messageOf(error) });
    return { unread: messageOf(error), what: `a prompt file ${CONFIG_PATH} names in ${repo}` };
  }
  if (!read.ok) {
    log(CONFIG_INVALID, { level: 'error', repo, fault: read.fault });
    return { notServed: true };
  }
  // The file's environment and each pickup `byLabel` entry's, each a name
  // or an ID. The login's list is read once, where one is a name, or where
  // an entry names any environment: an entry's label counts by a stricter
  // rule where its environment is a bridge (`pickupRun`,
  // dispatch/pickup.mjs), and only the list gives an environment's kind.
  const routes = read.config.pickup?.byLabel ?? [];
  const named = [{ path: 'environment', environment: read.config.environment }, ...routes.flatMap((r, i) => (r.environment === undefined ? [] : [{ path: `pickup.byLabel.${i}.runsOn.environment`, environment: r.environment }]))];
  if (named.length === 1 && !namesEnvironment(read.config.environment)) return { served: { repo, token, config: read.config } };
  /** @type {import('../scripts/lib/environment-aliases.mjs').AliasMap} */
  let aliases = {};
  if (named.some(({ environment }) => aliasOf(environment) !== null)) {
    let text;
    try {
      text = await environmentAliases();
    } catch (error) {
      log('dispatch-environment-aliases-unread', { level: 'error', repo, error: messageOf(error) });
      return { unread: messageOf(error), what: `the environment aliases (${ENVIRONMENT_ALIASES}) for ${repo}` };
    }
    const map = aliasMapOf(text);
    if ('fault' in map) {
      log(CONFIG_INVALID, { level: 'error', repo, fault: map.fault });
      return { notServed: true };
    }
    aliases = map.map;
  }
  /** @type {unknown} */
  let listed;
  /** @type {string[]} */
  const ids = [];
  /** @type {boolean[]} */
  const bridges = [];
  try {
    listed = await environments();
    for (const [at, { path, environment }] of named.entries()) {
      const alias = aliasOf(environment);
      const mapped = alias === null ? environment : mappedAlias(aliases, repo, alias);
      if (mapped === undefined) {
        log(CONFIG_INVALID, { level: 'error', repo, fault: `${path}: the environment alias "${environment}" is not mapped for ${repo} in ${ENVIRONMENT_ALIASES}` });
        return { notServed: true };
      }
      const resolved = environmentFrom(mapped, listed);
      if ('fault' in resolved) {
        // An alias's fault names the alias alone: what it maps to is the
        // name the repo's file keeps out of sight.
        const fault = alias === null ? resolved.fault : `the environment alias "${environment}" names no one cloud environment in the login's list`;
        log(CONFIG_INVALID, { level: 'error', repo, fault: `${path}: ${fault}` });
        return { notServed: true };
      }
      ids.push(resolved.id);
      if (at > 0) bridges.push(isBridge(resolved.id, listed));
    }
  } catch (error) {
    log('dispatch-environments-unread', { level: 'error', repo, error: messageOf(error) });
    return { unread: messageOf(error), what: `the login's cloud environment list for ${repo}` };
  }
  const [environment = read.config.environment, ...routed] = ids;
  /** @type {import('./repo-config.mjs').RepoConfig} */
  const resolvedConfig = { ...read.config, environment };
  if (read.config.pickup?.byLabel !== undefined) {
    let at = 0;
    resolvedConfig.pickup = {
      ...read.config.pickup,
      byLabel: read.config.pickup.byLabel.map((r) => {
        if (r.environment === undefined) return r;
        const bridge = bridges[at];
        const id = routed[at++] ?? r.environment;
        return { ...r, environment: id, ...(bridge === true ? { bridge: /** @type {const} */ (true) } : {}) };
      }),
    };
  }
  return { served: { repo, token, config: resolvedConfig } };
};

/**
 * Every served repo, for the bare schedule fire, and the repos whose file
 * could not be read.
 *
 * @param {Reads & { installations: () => Promise<Array<{ account: string, repos: string[] }>> }} reads
 * @returns {Promise<{ served: Served[], unread: Array<{ repo: string, error: string }> }>}
 */
export const servedRepos = async (reads) => {
  /** @type {Served[]} */
  const served = [];
  /** @type {Array<{ repo: string, error: string }>} */
  const unread = [];
  for (const { account, repos } of await reads.installations()) {
    if (!ownerListed(reads.owners, account)) {
      reads.log('dispatch-not-served', { level: 'info', account, reason: 'the account is not on the owner list' });
      continue;
    }
    for (const repo of repos) {
      const judged = await judge(reads, repo);
      if ('served' in judged) served.push(judged.served);
      else if ('unread' in judged) unread.push({ repo, error: judged.unread });
    }
  }
  return { served, unread };
};

/**
 * The repo a fire names, when it is served; null when it is not. A read
 * that fails throws: the turn refuses.
 *
 * @param {Reads & { repo: string }} reads
 * @returns {Promise<Served | null>}
 */
export const repoServed = async (reads) => {
  const owner = reads.repo.split('/')[0] ?? '';
  if (!ownerListed(reads.owners, owner)) {
    reads.log('dispatch-not-served', { level: 'info', repo: reads.repo, reason: 'its owner is not on the owner list' });
    return null;
  }
  const judged = await judge(reads, reads.repo);
  if ('unread' in judged) throw new Error(`could not read ${judged.what}: ${judged.unread}`);
  return 'served' in judged ? judged.served : null;
};

/**
 * The repo a fire names, for a planner of a fire that acts on one repo.
 * The bare schedule fire names none, and nothing falls back to a default
 * repo, so a fire without one throws.
 *
 * @param {{ kind: string, repo?: string | undefined }} fire
 */
export const fireRepoOf = (fire) => {
  if (fire.repo === undefined) throw new Error(`the bare ${fire.kind} fire names no repo`);
  return fire.repo;
};
