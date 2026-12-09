/**
 * The note governor leaves on a ticket whose spec owner is kept for its
 * owner's trusted devices.
 *
 * A session that attached its owner's computer is kept for that owner's
 * trusted devices from then on, and refuses every send from governor. It is
 * still running and still owns the ticket by its body's link, unlike an
 * archived session, which signed off and gave its tickets up. So the first
 * time a message to a ticket's spec owner is refused as kept, governor
 * comments once on the ticket: the owner is running but cannot be messaged,
 * so it must read the ticket itself, and a person or another session can
 * take the ticket by editing its body. The comment ends in
 * `<!-- governor:kept <session id> -->`, and one governor's App posted for
 * that owner holds every later one. The note is a record for people, and
 * tells no session: the one it is about cannot be messaged.
 *
 * The delivery that was refused calls {@link noteKept}
 * (dispatch/deliveries.mjs), where its caller marks the send as one to a
 * ticket's spec owner (`specOwnerOf`).
 */

import { sessionLink } from './webhook/roles-text.mjs';
import { sessionId } from './webhook/subscribe.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';

/** The start of the marker the note ends with. */
export const KEPT_MARKER = '<!-- governor:kept ';

/** The log event for the note. */
export const KEPT = 'dispatch-kept';

/**
 * The marker the note about `owner` ends with.
 *
 * @param {string} owner The spec owner's session link or id.
 */
export const keptMarker = (owner) => `${KEPT_MARKER}${sessionId(owner)} -->`;

/**
 * The note that `owner`, the ticket's spec owner, is running but cannot be
 * messaged.
 *
 * @param {string} owner
 */
export const keptComment = (owner) => [
  `This ticket's spec owner, ${sessionLink('its session', owner)}, is still running, but it is kept for its owner's trusted devices, so governor cannot message it.`,
  'That session hears nothing from governor about this ticket, so it must read this ticket itself to learn of comments, reviews and builders here.',
  'A person or another session can take the ticket by editing its body so that their own session link ends it.',
  '',
  keptMarker(owner),
].join('\n');

/**
 * Whether governor's App has left the note about `owner` on the thread: a
 * marker in anyone else's comment is text.
 *
 * @param {ReadonlyArray<{ body: string, ours: boolean }>} thread
 * @param {string} owner
 */
export const keptOn = (thread, owner) => thread.some((row) => row.ours && row.body.trimEnd().endsWith(keptMarker(owner)));

/**
 * Leave the note on `issue` about `owner`, unless governor's App left one
 * for that owner already. A reader that cannot be built or a thread that
 * cannot be read posts nothing, and they and a comment GitHub refuses are
 * logged at error: the message's refusal stands either way, and the next
 * refused message tries again.
 *
 * @param {{
 *   reader: () => Promise<{ allComments: (n: number) => Promise<ReadonlyArray<{ body: string, ours: boolean }>>, comment: (n: number, body: string) => Promise<unknown> }>,
 *   repo: string,
 *   issue: number,
 *   owner: string,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 * }} args
 * @returns {Promise<boolean>} Whether the ticket carries the note now.
 */
export const noteKept = async ({ reader, repo, issue, owner, log }) => {
  const about = { repo, issue, session: owner };
  /** @type {Awaited<ReturnType<typeof reader>>} */
  let github;
  try {
    github = await reader();
    if (keptOn(await github.allComments(issue), owner)) {
      log(KEPT, { level: 'info', ...about, outcome: 'noted already' });
      return true;
    }
  } catch (error) {
    log(KEPT, { level: 'error', ...about, outcome: 'not noted', error: messageOf(error), reason: 'the ticket\'s comments could not be read' });
    return false;
  }
  try {
    await github.comment(issue, keptComment(owner));
    log(KEPT, { ...about, outcome: 'commented' });
    return true;
  } catch (error) {
    log(KEPT, { level: 'error', ...about, outcome: 'not noted', error: messageOf(error) });
    return false;
  }
};
