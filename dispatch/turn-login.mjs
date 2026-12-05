/**
 * The claude.ai login for one turn. One is made a turn (dispatch/turn.mjs),
 * and it alone restores the stored login, gives the expiry warnings, hands
 * out the access token, and stores a refreshed login back.
 *
 * The CLI rotates the refresh token whenever it refreshes, so the copy the
 * secret held stops working the moment a child refreshes. Each CLI child
 * the turn runs goes through `after`, which stores the login back as the
 * child exits, whatever it answered. The turn's end stores once more
 * (`run`, dispatch/turn.mjs), for a store-back that failed. A child that
 * outlived its budget and is still running then stores only as it exits.
 */

import { describeLogin, parseLogin, readStoredLogin, refreshExpiring, storedLogin } from '../scripts/lib/claude-login.mjs';
import { accessToken } from '../scripts/lib/session-signoff.mjs';
import { outputTail } from './deliveries.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';

/** What a login that lacks its ids, or whose refresh is close to expiry, is told to do. */
export const REMINT = 're-mint: node scripts/mint-claude-login.mjs';

/**
 * A token the turn cannot hand out: one still expired after the turn's
 * refresh, or a login on disk that is missing or the CLI marked dead. The
 * asker is refused, and the turn goes on.
 */
export class TokenRefused extends Error {}

/** Why a token is refused once this turn's refresh has run. */
const REFRESH_FAILED = 'the access token has expired, and the CLI call that refreshes it did not (dispatch-login-refresh says why)';

/**
 * @typedef {{
 *   restore: () => Promise<void>,
 *   organization: () => Promise<string | null>,
 *   token: (what: string) => Promise<string>,
 *   store: () => Promise<void>,
 *   after: <A extends unknown[], R>(child: (...args: A) => Promise<R>) => (...args: A) => Promise<R>,
 * }} TurnLogin
 *   `restore`: the stored login written to disk with its account, once a
 *   turn; a secret that is not a login throws. `organization`: the
 *   restored login's organization, null where it was stored without its
 *   ids. `token`: the access token on
 *   disk, refreshed through one minimal CLI call where it has expired, at
 *   most once a turn; a token still expired throws, saying `what` it was
 *   for ({@link TokenRefused}), and a refresh the secret refused throws
 *   its own error. A login missing from disk, or one the CLI marked dead,
 *   throws {@link TokenRefused} with its own reason and runs no refresh:
 *   it needs re-minting, which a refresh cannot do. `store`: a login on disk
 *   that differs from the one last restored or stored, put back with its
 *   account, unless the CLI marked it dead; a put that fails throws.
 *   `after`: `child`, with the login stored as it settles; a store that
 *   fails there is logged and left to the next store, so the child's own
 *   answer stands.
 */

/**
 * @param {{
 *   secret: { get: () => Promise<string>, put: (text: string) => Promise<void> },
 *   workspace: {
 *     writeLogin: (text: string) => void,
 *     readLogin: () => string | null,
 *     useAccount: (account: import('../scripts/lib/claude-login.mjs').LoginAccount | null) => void,
 *   },
 *   refreshLogin: () => Promise<{ status: number | null, output: string }>,
 *   now: () => number,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 *   timeoutMs?: number | undefined,
 * }} deps
 *   `refreshLogin`: one minimal CLI call under the restored login, which
 *   refreshes it when its access token has expired. `timeoutMs`: how long
 *   that call may run before the turn stops waiting for it.
 * @returns {TurnLogin}
 */
export const turnLogin = ({ secret, workspace, refreshLogin, now, log, timeoutMs }) => {
  /** @type {Promise<void> | null} */
  let restored = null;
  /** The login last restored or stored: what is on disk unless a child refreshed it. @type {string | null} */
  let held = null;
  /** @type {import('../scripts/lib/claude-login.mjs').LoginAccount | null} */
  let account = null;
  /** The turn's one refresh. @type {Promise<void> | null} */
  let refreshed = null;
  /** Store-backs run one at a time, so two children that exit together put once. @type {Promise<unknown>} */
  let queue = Promise.resolve();
  /** The dead login last logged, so each child that exits after it does not log it again. @type {string | null} */
  let dead = null;

  const restore = () => (restored ??= (async () => {
    const stored = readStoredLogin(await secret.get());
    const parsed = parseLogin(stored.credentials);
    if (!parsed.ok) throw new Error(`the stored login is not a login: ${parsed.reason}`);
    workspace.writeLogin(stored.credentials);
    held = stored.credentials;
    account = stored.account;
    // Without the ids each CLI call looks the org up with a profile fetch,
    // whose failure the CLI reports without its cause. Re-minting
    // stores them.
    if (account === null) log('dispatch-login-lacks-ids', { remedy: REMINT });
    // The refresh expiry is fixed at mint: say so while there is time
    // to re-mint, before the CLI's refresh fails and the dispatcher stops.
    const expiring = refreshExpiring(parsed.login, now());
    if (expiring !== null) log('dispatch-login-expiring', { refreshExpiresAt: expiring.toISOString(), remedy: REMINT });
    workspace.useAccount(account);
  })());

  /** @returns {Promise<void>} */
  const store = () => {
    const next = queue.then(async () => {
      if (held === null) return;
      const after = workspace.readLogin();
      if (after === null || after === held) return;
      const parsed = parseLogin(after);
      if (!parsed.ok) {
        if (after !== dead) log('dispatch-login-dead', { reason: parsed.reason });
        dead = after;
        return;
      }
      await secret.put(storedLogin(after, account));
      held = after;
      log('dispatch-login-stored', { login: describeLogin(parsed.login) });
    });
    queue = next.catch(() => {});
    return next;
  };

  /** @returns {Promise<void>} */
  const refresh = async () => {
    try {
      const begun = refreshLogin();
      const { status, output } = await (timeoutMs === undefined ? begun : within(begun, timeoutMs));
      log('dispatch-login-refresh', { status, tail: outputTail(output) });
    } catch (error) {
      log('dispatch-login-refresh', { level: 'error', error: messageOf(error) });
    }
    // Stored even when the call failed: the CLI may have refreshed before it
    // did. A put that fails fails the refresh: the secret's copy is dead.
    await store();
  };

  /** @param {string} what */
  const token = async (what) => {
    await restore();
    // A refresh the secret refused fails every ask after it.
    if (refreshed !== null) await refreshed;
    let usable = accessToken(workspace.readLogin(), now());
    if ('reason' in usable && usable.expired) {
      await (refreshed ??= refresh());
      usable = accessToken(workspace.readLogin(), now());
      if ('reason' in usable && usable.expired) throw new TokenRefused(`cannot ${what}: ${REFRESH_FAILED}`);
    }
    if ('reason' in usable) throw new TokenRefused(`cannot ${what}: ${usable.reason}; ${REMINT}`);
    return usable.token;
  };

  return {
    restore,
    organization: async () => {
      await restore();
      return account?.organizationUuid ?? null;
    },
    token,
    store,
    after: (child) => async (...args) => {
      try {
        return await child(...args);
      } finally {
        await store().catch((error) => {
          log('dispatch-login-unstored', { level: 'error', error: messageOf(error), reason: 'the turn tries again at its end, unless it has ended' });
        });
      }
    },
  };
};

/**
 * `begun`, or a throw once `ms` have passed.
 *
 * @template T
 * @param {Promise<T>} begun
 * @param {number} ms
 * @returns {Promise<T>}
 */
const within = (begun, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`the login refresh ran past ${ms} ms`)), ms);
  begun.then(
    (value) => { clearTimeout(timer); resolve(value); },
    (error) => { clearTimeout(timer); reject(error); },
  );
});
