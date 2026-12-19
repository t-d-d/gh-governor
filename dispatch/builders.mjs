/**
 * A ticket's builders, found one way wherever governor looks for them, and
 * called from `rolesOf` alone (dispatch/roles.mjs), which finds every role
 * on a ticket. The
 * builder is the session building the ticket. It holds the branch and the
 * PR, and never writes the issue body.
 *
 * 1. The owner (`ownerOf`, dispatch/deliveries.mjs) of each open PR whose
 *    body closes the ticket, read from the open list the standing line
 *    reads (`openClosing`). Where two open PRs close it, both owners are
 *    builders.
 * 2. Where no open PR names one and a merge closed the ticket, that PR's
 *    owner, found with `closure`.
 * 3. Otherwise, the session the newest dispatch comment names
 *    (`lastDispatch`), read over the whole thread, so a thread past one
 *    page of comments still finds its newest. Only a comment governor's App
 *    posted counts. A newest dispatch comment that names no session, where
 *    pickup's launch printed none, leaves the builder unknown.
 * 4. Otherwise, none. The body's owner link names the spec owner, never
 *    the builder: a builder can claim a ticket governor never dispatched
 *    it to, such as an ADR its PR also lands, and nothing names it until
 *    its PR opens. A spec owner that builds its own ticket is found by its
 *    PR the same way.
 *
 * A read that fails rejects. It never reads as no builder.
 */

import { lastDispatch } from './webhook/fire.mjs';
import { sameSession } from './webhook/subscribe.mjs';

/**
 * @typedef {{
 *   openClosing: (n: number) => Promise<Array<{ number: number }>>,
 *   closure: (n: number) => Promise<{ pr: { number: number } | null }>,
 *   allComments: (n: number) => Promise<Array<{ body: string, ours: boolean }>>,
 * }} BuilderReader
 *
 * @typedef {'open PR' | 'merged PR' | 'dispatch comment'} BuilderSource
 *
 * @typedef {{ sessions: string[], by: BuilderSource | null, prs: number[], owns: Record<string, number[]> }} Builders
 *   `sessions`: each builder once. `by`: the step that found them, null for
 *   none. `prs`: the PRs whose owners they are, for the first two steps.
 *   `owns`: each of those builders' own PRs, keyed by the session as
 *   `sessions` spells it, so a send to one can hand the message to the live
 *   session on its PRs' head branches should it answer archived.
 */

/**
 * Each PR's owner, once each, the PRs whose owner was found, and each
 * owner's own PRs.
 *
 * @param {number[]} prs
 * @param {(pr: number) => Promise<{ session: string | null }>} ownerOf
 */
const ownersOf = async (prs, ownerOf) => {
  /** @type {string[]} */
  const sessions = [];
  /** @type {number[]} */
  const owned = [];
  /** @type {Record<string, number[]>} */
  const owns = {};
  for (const pr of prs) {
    const { session } = await ownerOf(pr);
    if (session === null) continue;
    const known = sessions.find((s) => sameSession(s, session));
    if (known === undefined) {
      sessions.push(session);
      owns[session] = [pr];
    } else {
      owns[known]?.push(pr);
    }
    owned.push(pr);
  }
  return { sessions, prs: owned, owns };
};

/**
 * @param {{
 *   reader: BuilderReader,
 *   ownerOf: (pr: number) => Promise<{ session: string | null }>,
 *   issue: number,
 *   ticket: { state: string },
 * }} args
 *   `ticket`: the ticket as just read, or as a delivery carried it. The
 *   caller, `rolesOf`, has found it claimed.
 * @returns {Promise<Builders>}
 */
export const buildersOf = async ({ reader, ownerOf, issue, ticket }) => {
  const open = (await reader.openClosing(issue)).map((p) => p.number);
  if (open.length > 0) {
    const found = await ownersOf(open, ownerOf);
    if (found.sessions.length > 0) return { ...found, by: 'open PR' };
  }
  if (ticket.state === 'closed') {
    const { pr } = await reader.closure(issue);
    if (pr !== null) {
      const found = await ownersOf([pr.number], ownerOf);
      if (found.sessions.length > 0) return { ...found, by: 'merged PR' };
    }
  }
  const newest = lastDispatch(await reader.allComments(issue));
  if (newest !== null) {
    // A comment that names no session records a builder nobody knows, and
    // the spec owner is not it.
    return newest.sessionUrl === null
      ? { sessions: [], by: null, prs: [], owns: {} }
      : { sessions: [newest.sessionUrl], by: 'dispatch comment', prs: [], owns: {} };
  }
  return { sessions: [], by: null, prs: [], owns: {} };
};
