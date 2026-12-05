/**
 * What a turn counts as a fault, the pieces each fire kind's entry in
 * `FIRE_KINDS` (dispatch/turn.mjs) builds its own list from. The exit code
 * (dispatch/cli.mjs) reads only how many faults a turn has.
 */

/**
 * @typedef {{ reason: string, quiet?: true }} Fault
 *   One thing the turn was asked to do and did not. `quiet`: a fault for
 *   the by-hand caller that is not the dispatcher's, so the alarm hears
 *   nothing of it (a message into an archived session).
 *
 * @typedef {{ ok: boolean, refused?: boolean, capped?: boolean, fallback?: { outcome: string } | null }} Send
 *   A send's answer, as a delivery hands it back (dispatch/deliveries.mjs).
 *
 * @typedef {{ ok?: boolean, refused?: boolean, capped?: boolean, fallback?: { outcome: string } | null }} Sends
 *   A result that is itself a send's answer, as a message's is.
 */

/**
 * A send's fault: the CLI never answered, answered anything but the session
 * gone, or its fallback started nothing. A send held at the ceiling is
 * none: its first logs `dispatch-message-capped`, which pages once, and a
 * failed turn would page again for each held send. A refusal with no
 * fallback is a gone session, told enough.
 *
 * @param {Send} send
 */
export const faultedSend = (send) => !send.ok && send.capped !== true && (!send.refused || send.fallback?.outcome === 'failed');

/**
 * A send that faulted, as a fault naming `what` was sent, or none for a send
 * that did not or that was never made.
 *
 * @param {string} what
 * @param {Send | null | undefined} send
 * @returns {Fault[]}
 */
export const sendFaults = (what, send) => (send != null && faultedSend(send) ? [{ reason: `${what} faulted` }] : []);

/**
 * A fire's launches: a fault where it had launches and every one failed,
 * a dispatcher that cannot dispatch. A fire with nothing to start is a
 * success, as the heartbeat rule says.
 *
 * @param {{ dispatched?: Array<{ outcome: string }> }} result
 * @returns {Fault[]}
 */
export const launchFaults = ({ dispatched = [] }) => (dispatched.length > 0 && dispatched.every((d) => d.outcome === 'failed') ? [{ reason: `every launch failed (${dispatched.length})` }] : []);
