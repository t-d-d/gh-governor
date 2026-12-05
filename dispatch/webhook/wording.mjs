/**
 * The wording the receiver and the task both put in their messages: the
 * hand-over a fresh session hears when it takes a PR over, what each role on
 * a ticket hears of a body edit, and the helper that folds text onto one
 * line. The receiver writes them into its fires (mention.mjs), and the
 * task's turns write them into theirs, so the two read the same. It lives
 * under dispatch/webhook/ because the receiver is packaged from that folder
 * alone, and imports only the fire's vocabulary, so the task loads none of
 * the receiver's routing to get a sentence.
 */

import { SIGN_POSTS } from './fire.mjs';

/**
 * What a message about a session's post naming no session adds: the
 * recipient may be its author, and is told to sign its posts so the next one
 * is skipped.
 */
export const UNSIGNED = `This post ends in the Claude Code footer and names no session, so governor cannot tell which session wrote it. If you wrote it, it has come back to you: post nothing about it. ${SIGN_POSTS}`;

/**
 * What the fallback's prompt adds: the fresh session takes the PR over. The
 * turn points the PR body's footer at it (`relinkSession`); the session
 * does so itself where that rewrite failed, and keeps the link there.
 */
export const HANDOFF = 'The session that wrote this PR is gone, so the PR is yours. Governor has pointed its description\'s session link at you. If it still names another session, put your link there. Keep it there, so later comments reach you.';

/** @param {unknown} text */
export const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

/**
 * What a ticket's spec owner is told of a body edit. The delivery names only
 * a login, and sessions edit as the operator's, so governor cannot tell the
 * spec owner's own edit from a person's.
 */
export const EDIT_SPEC_OWNER = 'The edit names only a login, and sessions edit as the operator\'s, so it may be your own. Read the body again before you next edit it, so you do not write over a person\'s change from an old copy.';

/** What a ticket's builder is told of a body edit. */
export const EDIT_BUILDER = 'Its spec changed. Build against the body as it now reads, and record in your PR description where your work differs from it.';

/**
 * What a closed ticket's builder is told of a body edit, in place of
 * {@link EDIT_BUILDER}, whether or not its PR merged. A spec change on a
 * closed ticket is the spec owner's to turn into a follow-up, so the
 * builder comments rather than builds, and two sessions never build one change.
 *
 * @param {number} issue
 */
export const editClosedBuilder = (issue) => `#${issue} is closed, so this spec change is not yours to build. If it needs new work, comment on #${issue}, and its spec owner decides whether to file a follow-up.`;
