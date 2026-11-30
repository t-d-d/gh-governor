/**
 * The login's cloud environment list, read from claude.ai. A turn reads it
 * once, to find each repo's environment, and a read that fails fails the
 * turn, which is not run again.
 *
 * It is a read, so it is safe to send again, and it is sent again where the
 * answer shows nothing changed: `fetch` threw (a dropped connection or the
 * timeout) or claude.ai answered a server error. It is sent a few times at
 * most, with a pause that doubles, as a GitHub read is
 * (scripts/lib/github-app.mjs). Any other answer, such as a 401 for a token
 * claude.ai refused, is not resent.
 */

import { ARCHIVE_TIMEOUT_MS } from '../scripts/lib/session-signoff.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';

/**
 * The login's cloud environments, the list `/remote-env` shows: the CLI
 * reads it with `GET /v1/environment_providers` under the login's token and
 * its organization, and a session-create falls back to the first entry when
 * its default environment ID is not in it. So the dispatcher turns a name
 * into its ID itself, and never hands the CLI a name.
 */
export const ENVIRONMENTS_API = 'https://api.anthropic.com/v1/environment_providers';

const SENDS = 3;
const RESEND_PAUSE_MS = 1_000;
const RESENT_STATUSES = new Set([500, 502, 503, 504]);

/**
 * @param {{
 *   fetch: typeof globalThis.fetch,
 *   sleep: (ms: number) => Promise<unknown>,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 * }} io
 * @param {string} token The login's access token.
 * @param {string | null} organization The login's organization, where it names one.
 * @returns {Promise<unknown>}
 */
export const environmentList = async ({ fetch, sleep, log }, token, organization) => {
  /** @returns {Promise<{ list: unknown } | { error: Error, resend: boolean }>} */
  const send = async () => {
    let response;
    try {
      response = await fetch(ENVIRONMENTS_API, {
        headers: { Authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01', ...(organization === null ? {} : { 'x-organization-uuid': organization }) },
        signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
      });
      if (!response.ok) return { error: new Error(`GET /v1/environment_providers: ${response.status}`), resend: RESENT_STATUSES.has(response.status) };
      // Read inside the send: fetch resolves on the headers, so a
      // connection that drops mid-body throws here.
      return { list: await response.json() };
    } catch (error) {
      return { error: error instanceof Error ? error : new Error(String(error)), resend: true };
    }
  };
  for (let sent = 1; ; sent += 1) {
    const answer = await send();
    if ('list' in answer) return answer.list;
    if (!answer.resend || sent >= SENDS) throw answer.error;
    const pause = RESEND_PAUSE_MS * 2 ** (sent - 1);
    log('dispatch-environments-resend', { level: 'warn', sent, pauseMs: pause, error: messageOf(answer.error) });
    await sleep(pause);
  }
};
