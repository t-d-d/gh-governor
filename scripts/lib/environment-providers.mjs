/**
 * The login's environment list on claude.ai, as governor's dispatcher
 * (dispatch/environment-list.mjs) and the operator's alias script
 * (scripts/environment-alias.mjs) both read it, so the two read the same
 * list the same way. Node built-ins only: the operator's script runs from a
 * bare checkout.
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
