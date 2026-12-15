/**
 * Who owns and who hears a PR or an issue: the one place governor decides
 * it, from a webhook payload's row (the receiver, mention.mjs) or a REST
 * reader's row (the task: dispatch/deliveries.mjs, dispatch/coverage.mjs,
 * dispatch/roles.mjs and the rest, and the standing search in
 * scripts/lib/github-app.mjs).
 *
 * A PR's or an issue's owner is the session its body names (subscribe.mjs),
 * read only where the repo's `trust.relay` lets the body's author in
 * ({@link relayedBody}). A PR whose body names none is the live session's on
 * its head branch, or else the live local session's whose events record
 * raising it: the task looks that up ({@link ownerOf}), and the
 * receiver, which holds no token, marks its fire for the task to.
 *
 * The owner hears of every event but labels, and on an issue but deploys
 * ({@link hears}). A label carries no text, so nothing names the session
 * that set it, and a filer that labels its own issue would be told of it.
 * An owner link stays when its session refuses, an issue's as a PR's.
 * Nobody else hears of a PR or an issue.
 *
 * Pure but for the head branch's lookup, which the caller hands in. The
 * image copies it with subscribe.mjs.
 */

import { readPost, relayedBody } from './subscribe.mjs';
import { postedByApp } from './review-comment.mjs';

/** @typedef {import('./fire.mjs').Author} Author */
/** @typedef {import('./fire.mjs').SubscriptionEvent} SubscriptionEvent */
/** @typedef {import('./subscribe.mjs').Post} Post */

/**
 * @typedef {{
 *   body?: unknown,
 *   user?: { login?: string, type?: string } | null,
 *   author_association?: unknown,
 *   performed_via_github_app?: { id?: unknown } | null,
 *   author?: unknown,
 *   association?: unknown,
 *   bot?: unknown,
 *   own?: unknown,
 *   app?: unknown,
 * }} Row
 * An issue, a PR or a remark: as a webhook payload carries it (`user`,
 * `author_association`, `performed_via_github_app`), or as a REST reader
 * returns it (`author`, `association`, `bot`, and `own` or `app` for one
 * governor's App wrote).
 */

/**
 * The author of `row`, as a trust list judges it: a payload's, where it
 * carries a `user` or an `author_association`, with governor's own App
 * (`appId`) `own`; else a REST reader's, with a row the reader marks as the
 * App's (`own` or `app`) `own`. A field not read is left out, so an
 * association not read is judged `NONE` (fire.mjs).
 *
 * @param {Row | null | undefined} row
 * @param {number | undefined} [appId]
 * @returns {Author & { bot: boolean, own: boolean }}
 */
export const authorOf = (row, appId) => {
  if (row?.user != null || row?.author_association !== undefined) {
    return {
      ...(typeof row.user?.login === 'string' ? { author: row.user.login } : {}),
      ...(typeof row.author_association === 'string' ? { association: row.author_association } : {}),
      bot: row.user?.type === 'Bot',
      own: postedByApp(row, appId),
    };
  }
  return {
    ...(typeof row?.author === 'string' ? { author: row.author } : {}),
    ...(typeof row?.association === 'string' ? { association: row.association } : {}),
    bot: row?.bot === true,
    own: row?.own === true || row?.app === true,
  };
};

/**
 * One read ({@link readPost}) of `row`'s body, or of `body` in its place
 * under the same author, as governor routes by it: the empty body where
 * `relay`, the repo's `trust.relay`, does not let the author in.
 *
 * @param {Row | null | undefined} row
 * @param {readonly string[]} relay
 * @param {{ appId?: number | undefined, body?: unknown }} [options] `body`:
 *   another body of the row's, such as an edit's old one.
 * @returns {Post}
 */
export const readOwned = (row, relay, { appId, body } = {}) => readPost(relayedBody({ ...authorOf(row, appId), body: body === undefined ? row?.body : body }, relay));

/**
 * The session `row`'s body names, its owner where it is a PR's or an
 * issue's, or null ({@link readOwned}).
 *
 * @param {Row | null | undefined} row
 * @param {readonly string[]} relay
 * @param {{ appId?: number | undefined, body?: unknown }} [options]
 * @returns {string | null}
 */
export const ownerNamed = (row, relay, options) => readOwned(row, relay, options).owner;

/**
 * Who hears of `event` on a PR or an issue owned by `owner`: the owner,
 * unless the event is `labels`, or `deploys` on an issue (`issue`).
 *
 * @param {string | null} owner
 * @param {SubscriptionEvent} event
 * @param {{ issue?: boolean }} [on] `issue`: an issue's owner, not a PR's.
 * @returns {Array<{ session: string, owner: true }>}
 */
export const hears = (owner, event, { issue = false } = {}) => {
  if (owner === null || event === 'labels' || (issue && event === 'deploys')) return [];
  return [{ session: owner, owner: true }];
};

/**
 * The owner of PR `row`: the session its body names (`linked`), or else
 * the live session on its head branch, as `onBranch` looks it up, or else
 * the live local session whose events record raising the PR, as `raised`
 * looks it up: a local session working in a git worktree keeps naming the
 * branch it started on. A PR on a fork has no head branch here (`''`), and
 * nobody owns one that names nobody. With no `onBranch`, nothing is looked
 * up, and with no `raised`, no events are read. A lookup that fails fails
 * the call, and never reads as nobody.
 *
 * @param {Row & { head: string }} row
 * @param {readonly string[]} relay
 * @param {(branch: string) => Promise<string | null>} [onBranch]
 * @param {() => Promise<string | null>} [raised]
 * @returns {Promise<{ session: string | null, branch: string, linked: boolean }>}
 */
export const ownerOf = async (row, relay, onBranch, raised) => {
  const { head } = row;
  const named = ownerNamed(row, relay);
  if (named !== null) return { session: named, branch: head, linked: true };
  if (head === '' || onBranch === undefined) return { session: null, branch: head, linked: false };
  const held = await onBranch(head);
  return { session: held ?? (raised === undefined ? null : await raised()), branch: head, linked: false };
};
