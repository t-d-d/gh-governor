/**
 * Environment aliases. A served repo's file may give `~name` in place of an
 * environment's name or ID, in `runsOn.environment` or a pickup `byLabel`
 * entry's, so a public repo's file need not show a Remote Control machine's
 * name (docs/serving-from-a-machine.md). The operator maps each repo's
 * aliases in one String parameter, a JSON object keyed by the repo's
 * `owner/name`, each holding that repo's aliases, without the `~`, each
 * mapped to an environment's name or ID:
 *
 *   { "acme/factory": { "mac": "<computer>:factory:<suffix>" } }
 *
 * It is keyed by repo because one Remote Control server serves one clone,
 * so the same alias names a different folder in each repo. It holds no
 * secret, only names kept out of public files, so it is a String, not a
 * SecureString. Governor reads it (dispatch/repos.mjs), and the operator
 * changes it with scripts/environment-alias.mjs.
 *
 * Node built-ins only: the operator's script runs from a bare checkout. No
 * fault here shows a mapped value, since a fault is logged.
 */

/** The parameter, under /governor/ with governor's other values. */
export const ENVIRONMENT_ALIASES = '/governor/environment-aliases';

/** An alias's name, as the parameter holds it and the file gives it after its `~`. */
export const ALIAS_NAME = /^[A-Za-z0-9_-]+$/;

/** What `runsOn.environment` holds: a name or ID that does not start with `~`, or an alias. */
export const ENVIRONMENT_VALUE = /^(?:[^~]|~[A-Za-z0-9_-]+$)/;

/** What the schema says of an alias that breaks {@link ENVIRONMENT_VALUE}. */
export const ALIAS_RULE = 'an environment alias is ~ followed by letters, digits, - or _';

/** A repo's `owner/name`, as GitHub spells one. */
export const REPO_NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/**
 * The alias a file's environment gives, without its `~`, or null where it
 * gives a name or an ID.
 *
 * @param {string} environment
 */
export const aliasOf = (environment) => (environment.startsWith('~') ? environment.slice(1) : null);

/** @typedef {Record<string, Record<string, string>>} AliasMap */

/** @param {unknown} value */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The parameter's text read into its map, or the fault that keeps it from
 * being one. Empty text is no parameter.
 *
 * @param {string} text
 * @returns {{ map: AliasMap } | { fault: string }}
 */
export const aliasMapOf = (text) => {
  if (text.trim() === '') return { fault: `no environment aliases are set: the operator writes ${ENVIRONMENT_ALIASES} with scripts/environment-alias.mjs` };
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { fault: `${ENVIRONMENT_ALIASES} is not JSON` };
  }
  if (!isObject(parsed)) return { fault: `${ENVIRONMENT_ALIASES} is not an object of repos, each an object of aliases` };
  /** @type {Array<[string, Record<string, string>]>} */
  const repos = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const [repo, aliases] of Object.entries(/** @type {Record<string, unknown>} */ (parsed))) {
    if (!REPO_NAME.test(repo)) return { fault: `${ENVIRONMENT_ALIASES}: ${JSON.stringify(repo)} is not a repo's owner/name` };
    // GitHub's repo names are not case-sensitive, so two keys that differ
    // only in case would each hide the other.
    if (seen.has(repo.toLowerCase())) return { fault: `${ENVIRONMENT_ALIASES}: ${repo} is given twice, in different cases` };
    seen.add(repo.toLowerCase());
    if (!isObject(aliases)) return { fault: `${ENVIRONMENT_ALIASES}: ${repo} is not an object of aliases` };
    /** @type {Array<[string, string]>} */
    const own = [];
    for (const [alias, environment] of Object.entries(/** @type {Record<string, unknown>} */ (aliases))) {
      if (!ALIAS_NAME.test(alias)) return { fault: `${ENVIRONMENT_ALIASES}: ${repo}'s alias ${JSON.stringify(alias)} is not letters, digits, - or _` };
      if (typeof environment !== 'string' || environment.trim() === '') return { fault: `${ENVIRONMENT_ALIASES}: ${repo}'s alias ${JSON.stringify(alias)} maps to no environment` };
      if (environment.trim().startsWith('~')) return { fault: `${ENVIRONMENT_ALIASES}: ${repo}'s alias ${JSON.stringify(alias)} maps to another alias, not an environment's name or ID` };
      own.push([alias, environment.trim()]);
    }
    // Built by fromEntries, which makes every key its own, `__proto__` too.
    repos.push([repo, Object.fromEntries(own)]);
  }
  return { map: Object.fromEntries(repos) };
};

/**
 * What `map` maps `alias` to for `repo`, undefined where it maps nothing.
 * GitHub's repo names are not case-sensitive, so neither is the repo key.
 *
 * @param {AliasMap} map
 * @param {string} repo
 * @param {string} alias
 */
export const mappedAlias = (map, repo, alias) => {
  const key = Object.keys(map).find((k) => k.toLowerCase() === repo.toLowerCase());
  const own = key === undefined ? undefined : map[key];
  // Own keys only: `constructor` is an alias name, not the object's.
  return own !== undefined && Object.hasOwn(own, alias) ? own[alias] : undefined;
};

/*
 * The login's environment list, which an alias resolves against. The
 * dispatcher (dispatch/environment-list.mjs) and the operator's script both
 * read it, so the two read the same list the same way.
 */

/**
 * The login's cloud environments, the list `/remote-env` shows: the CLI
 * reads it with `GET /v1/environment_providers` under the login's token and
 * its organization, and a session-create falls back to the first entry when
 * its default environment ID is not in it. So the dispatcher turns a name
 * into its ID itself, and never hands the CLI a name.
 */
export const ENVIRONMENTS_API = 'https://api.anthropic.com/v1/environment_providers';

/** The `kind` the login's environment list gives a Remote Control bridge, a session on someone's own machine. */
export const BRIDGE_KIND = 'bridge';

/**
 * The headers the list is read with.
 *
 * @param {string} token The login's access token.
 * @param {string | null} organization The login's organization, where it names one.
 * @returns {Record<string, string>}
 */
export const environmentHeaders = (token, organization) => ({
  Authorization: `Bearer ${token}`,
  'anthropic-version': '2023-06-01',
  ...(organization === null ? {} : { 'x-organization-uuid': organization }),
});
