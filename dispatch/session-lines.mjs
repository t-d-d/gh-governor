/**
 * The fixed lines governor puts in what a session reads: that nobody is at
 * a fresh session, how a session signs its posts, what a session's
 * unsigned post adds, the hand-over a fresh session hears when it takes a
 * PR over, and what each role on a ticket hears of a body edit. The task
 * writes every message and prompt (dispatch/message-text.mjs), so these
 * live beside it. The receiver passes facts and loads none of them, which
 * `fitness: no module the receiver loads holds a sentence a session reads`
 * holds.
 */

/**
 * The last line of a prompt that starts a session: the dispatcher started
 * it, and nobody is at it. A message into a session that exists carries no
 * such line: its owner may be a local, Remote Control or cloud
 * session with its operator at it, which the dispatcher cannot tell.
 */
export const UNATTENDED = 'Unattended session: nobody answers a question here. Decide, act, and report on GitHub.';

/**
 * How a session signs what it posts on GitHub, so the receiver can skip
 * its own posts (`readPost`'s `signer`, dispatch/webhook/subscribe.mjs).
 * Claude Code ends a session's comment in a footer that names no session,
 * and a post naming none reaches every session that hears of it, its
 * author included. The turn ends every launch's prompt with it
 * (dispatch/turn.mjs), and a message about a post naming no session
 * carries it ({@link UNSIGNED}). In a repo whose file turns `sessionRules`
 * on, the three rules end the prompt in its place, the first of them this
 * same rule (dispatch/session-rules.mjs). It names no literal link: a
 * refused message goes on, as it is, to the fresh session that takes the
 * PR over, and a cloud session knows its own link.
 */
export const SIGN_POSTS = "On every comment, review and reply you post on GitHub, put this session's link, its https://claude.ai/code/session_… URL, alone on the line just above the Claude Code footer. Governor reads the link there, so it does not send you your own posts.";

/**
 * What ends every message governor sends a local session (the CLI, or the
 * desktop app with Remote Control on): its own link. Nothing else gives a
 * local session its link, so it cannot sign its posts as {@link SIGN_POSTS}
 * and session rule 1 ask, and governor can neither route by its PR body nor
 * tell its posts from another's. A cloud session knows its own link, and
 * hears nothing new. The delivery adds it, since only the delivery knows
 * whom a message reaches (dispatch/deliveries.mjs). Where the repo's file
 * leaves `sessionRules` off, the session has no rule 1, so the line says
 * where the link goes instead ({@link SIGN_POSTS}).
 *
 * @param {string} link the session's https://claude.ai/code/session_… URL
 * @param {boolean} rules whether the repo's file turns `sessionRules` on
 */
export const ownLink = (link, rules) => `This session's link is ${link}. ${rules ? 'Sign what you write on GitHub with it, as session rule 1 says.' : SIGN_POSTS}`;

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
