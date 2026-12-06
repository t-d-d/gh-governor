/**
 * What a `message` fire the receiver queued tells its session, what a
 * `ticket` fire tells each of the ticket's roles, and what a summons's
 * `dispatch` fire tells the session it starts, written once, here, from
 * the fire's facts (`About`, dispatch/webhook/fire.mjs) and what only the
 * task knows: the repo's deploy targets, read at the merge, who made a
 * body edit, from the editor search, and a ticket's roles.
 *
 * The receiver holds no token and reads a copy of the repo's config that
 * can lag, so it says what happened and the task says what it means. A
 * post's excerpt is the receiver's cut of the post's own body, which the
 * session reads as it is.
 *
 * Pure: no I/O. The message turn (dispatch/message-fire.mjs), the
 * ticket turn (dispatch/ticket-fire.mjs) and the dispatch turn
 * (dispatch/dispatch-fire.mjs) call it.
 */

import { askedOf, linkWords, rolesText, titleLink } from './webhook/roles-text.mjs';
import { quoted } from './webhook/fire.mjs';
import { EDIT_BUILDER, HANDOFF, UNATTENDED, UNSIGNED, editClosedBuilder } from './session-lines.mjs';
import { oneLine } from './webhook/wording.mjs';
import { deployNote } from './merge-notice.mjs';
import { ownerLine } from './editor.mjs';
import { MENTION } from './webhook/handle.mjs';

/**
 * @typedef {import('./webhook/fire.mjs').About} About
 * @typedef {import('./webhook/fire.mjs').Ref} Ref
 * @typedef {import('./webhook/fire.mjs').Writer} Writer
 * @typedef {{ deployedLabels: boolean, targets: readonly string[] | null }} Deploys
 *   A merge's deploys to come, in a repo with deploy messages on: whether
 *   its shipping jobs label the tickets, and its targets, or null where
 *   governor could not read them (dispatch/merge-notice.mjs).
 * @typedef {{ deploys?: Deploys | null | undefined, edited?: import('./editor.mjs').EditFound | null, asks?: boolean }} Known
 *   What the task knows beside the fire. `deploys`: a merge's deploys, or
 *   null where none will come. `edited`: who made a body edit, as the
 *   editor search found it, or null where nothing was searched. `asks`:
 *   whether governor asks the editor to comment instead (`sessionRules`).
 */

/**
 * What a PR's owner decides on a comment, a review comment or a review. An
 * edit to the description is among the choices, since a reply on the thread
 * reaches only whoever reads the thread: the PR review reads the
 * description and no comment, and an edit to it runs the review again.
 */
const OWN_PR = 'This is your pull request. Decide what it needs: a code change (commit and push to its branch), an edit to its description, a reply on the thread, or nothing. Put a new fact about the change in the description, not only in a reply. Do not open a new branch or PR.';

/**
 * The first line of a message to a PR's owner: what was written on its PR.
 *
 * @param {string} what
 */
const heading = (what) => `A ${what} on your pull request.`;

/**
 * An issue or a PR as a message names it: a Markdown link on its number,
 * then its title. Each is left out where the fire lacks it: with no page
 * the number and title are plain text, and with no number the title names
 * it alone.
 *
 * @param {Ref} ref
 */
const refLine = (ref) => {
  const label = ref.number === undefined ? '' : `#${ref.number}`;
  const words = [label, linkWords(String(ref.title ?? '').replace(/`/g, ''))].filter((w) => w !== '').join(' ') || 'an issue or pull request';
  if (ref.url === undefined) return words;
  return ref.number === undefined ? `[${words}](${ref.url})` : titleLink(label, ref.title, ref.url);
};

/**
 * The issue or PR as a summons's instructions name it: `issue #7`, or
 * `the issue` where the fire lacks its number.
 *
 * @param {string} kind such as `issue` or `PR`
 * @param {Ref} ref
 */
const numbered = (kind, ref) => (ref.number === undefined ? `the ${kind}` : `${kind} #${ref.number}`);

/**
 * A post as a message names it: a link on what it is where the fire has
 * its page, else the plain word.
 *
 * @param {string} what such as `Comment`
 * @param {string | undefined} url
 */
const postLink = (what, url) => (url === undefined ? what : `[${what}](${url})`);

/**
 * Who acted, as a clause: ` by alice`, or nothing where the fire has no
 * login.
 *
 * @param {string | undefined} login
 */
const byClause = (login) => (login === undefined ? '' : ` by ${login}`);

/**
 * A PR's head branch, as the clause after its link: nothing where the fire
 * lacks it.
 *
 * @param {string | undefined} head
 */
const headClause = (head) => (head === undefined ? '' : `, head branch "${head}"`);

/**
 * A review's state, as the clause after who wrote it: nothing where the
 * fire lacks it.
 *
 * @param {string | undefined} state
 */
const stateClause = (state) => (state === undefined ? '' : `, state ${state}`);

/**
 * Where a summons says to work: the named head branch, or its head branch
 * where the fire lacks the name.
 *
 * @param {string | undefined} head
 */
const checkOut = (head) => (head === undefined ? 'Check out its head branch' : `Check out branch "${head}"`);

/**
 * A label as an issue's event names it: quoted, or `a label` where the
 * fire lacks it.
 *
 * @param {string | undefined} label
 */
const labelWords = (label) => (label === undefined ? 'a label' : `"${label}"`);

/**
 * Who wrote a post, as the line above its quote names them.
 *
 * @param {Writer} author
 */
const byLine = (author) => `${author.login ?? 'someone'} (${author.kind})`;

/**
 * The excerpt of a post as the message carries it, quoted line by line. An
 * empty excerpt quotes nothing.
 *
 * @param {string} excerpt
 */
const relayed = (excerpt) => (excerpt === '' ? '' : quoted(excerpt));

/**
 * The role lines of the session an issue's body names, which holds no
 * other role the receiver could see.
 *
 * @param {{ duty?: boolean, notice?: boolean }} [asked]
 */
const specOwnerLines = (asked) => rolesText({ issue: 0, owner: null, builders: [] }, { role: 'spec owner', merged: false }, asked);

/**
 * What a merge's message says of what comes next: the deploys, in a repo
 * with deploy messages on that has any, or that nothing else is left.
 *
 * @param {Deploys | null | undefined} deploys
 */
const afterMerge = (deploys) => {
  const done = 'Nothing else on it is left to do unless its thread says so.';
  return deploys == null ? done : `${done}\n\n${deployNote(deploys)}`;
};

/**
 * An issue's event, in one line naming the issue as a link.
 *
 * @param {Extract<About, { what: 'issue' }>} about
 */
const issueLine = (about) => `${refLine(about.ref)} ${issueEvent(about)}.`;

/**
 * An issue's body edited, in one line naming the issue as a link.
 *
 * @param {Extract<About, { what: 'edit' }>} about
 */
const editLine = (about) => `The body of ${refLine(about.ref)} was edited${byClause(about.by)}.`;

/**
 * What a message about an issue's event says happened.
 *
 * @param {Extract<About, { what: 'issue' }>} about
 */
const issueEvent = ({ action, label, target, reason, by }) => {
  if (target !== undefined) return `reached ${target}, labelled ${labelWords(label)}${byClause(by)}`;
  const what = {
    labeled: `was labelled ${labelWords(label)}`,
    unlabeled: `lost ${label === undefined ? 'a label' : `the label "${label}"`}`,
    closed: `was closed${reason ? ` (${reason.replace(/_/g, ' ')})` : ''}`,
    reopened: 'was reopened',
  }[action];
  return `${what}${byClause(by)}`;
};

/**
 * A comment on an issue: what was written, quoted under who wrote it.
 *
 * @param {Extract<About, { what: 'comment' }>} about
 */
const issueComment = (about) => ['A comment on an issue.', '', refLine(about.ref), `${postLink('Comment', about.url)} by ${byLine(about.author)}:`, relayed(about.excerpt)].join('\n');

/**
 * The message, before what a session's unsigned post adds.
 *
 * @param {About} about
 * @param {Known} known
 * @returns {string}
 */
const said = (about, { deploys, edited = null, asks = true }) => {
  switch (about.what) {
    case 'comment':
      return about.pr
        ? [heading('comment'), '', refLine(about.ref), `${postLink('Comment', about.url)} by ${byLine(about.author)}:`, relayed(about.excerpt), '', OWN_PR].join('\n')
        : `${issueComment(about)}\n\n${specOwnerLines(askedOf('comment', about.open))}`;
    case 'review comment':
      return [
        heading('review comment'),
        '',
        `${refLine(about.ref)}${headClause(about.head)}`,
        `${postLink('Review comment', about.url)} by ${byLine(about.author)} on ${oneLine(about.path)} line ${about.line ?? '?'}:`,
        relayed(about.excerpt),
        '',
        OWN_PR,
      ].join('\n');
    case 'review':
      return [
        heading('review'),
        '',
        `${refLine(about.ref)}${headClause(about.head)}`,
        `${postLink('Review', about.url)} by ${byLine(about.author)}${stateClause(about.state)}:`,
        relayed(about.excerpt),
        '',
        OWN_PR,
      ].join('\n');
    case 'push':
      return [
        'A push to your pull request.',
        '',
        `${refLine(about.ref)}${headClause(about.head)}`,
        `Pushed${byClause(about.by)}: ${about.compare}`,
        '',
        'Someone else pushed to your branch: pull it before you push again, and decide whether it needs anything from you.',
      ].join('\n');
    case 'close':
      return [
        `Your pull request was ${about.merged ? 'merged' : 'closed without merging'}.`,
        '',
        `${refLine(about.ref)}, ${about.merged ? 'merged' : 'closed'}${byClause(about.by)}`,
        '',
        about.merged ? afterMerge(deploys) : 'Nothing on it is left to do unless its thread says so.',
      ].join('\n');
    case 'issue':
      return `${issueLine(about)}\n\n${specOwnerLines(askedOf('notice', about.open))}`;
    case 'edit':
      return `${editLine(about)}\n\n${specOwnerLines()}\n\n${ownerLine(edited, asks)}`;
    default:
      throw new Error(`no message for ${JSON.stringify(/** @type {{ what?: unknown }} */ (about).what)}`);
  }
};

/**
 * What the session is told of `about`, from the fire's facts and what the
 * task knows besides ({@link Known}). A session's post naming no session
 * ends with what tells the reader it may be its own ({@link UNSIGNED}).
 *
 * @param {About} about
 * @param {Known} [known]
 * @returns {string}
 */
export const messageText = (about, known = {}) => {
  const text = said(about, known);
  return 'unsigned' in about && about.unsigned === true ? `${text}\n\n${UNSIGNED}` : text;
};

/**
 * The prompt of the fresh session that takes a PR over where its owner
 * refuses as archived: the message, then the hand-over, then the line that
 * says nobody is at it.
 *
 * @param {About} about
 * @returns {string}
 */
export const takeoverPrompt = (about) => `${said(about, {})}\n${HANDOFF}\n${UNATTENDED}`;

/** What a summons on a PR asks of the fresh session, beside what the post asks. */
const ON_PR = 'You are updating an existing PR.';

/**
 * What summoned a fresh session, as its prompt says it, before the line
 * that says nobody is at it: where the mention is, the post quoted under
 * who wrote it, and what to do. A live owner or role that takes the
 * summons in place of a fresh session reads the same
 * (dispatch/dispatch-fire.mjs).
 *
 * @param {import('./webhook/fire.mjs').Summons} summons
 * @returns {string}
 */
export const summonsText = (summons) => {
  const { ref } = summons;
  switch (summons.what) {
    case 'comment':
      return summons.pr
        ? [
          `A comment on a pull request mentioned ${MENTION}.`,
          '',
          refLine(ref),
          `${postLink('Comment', summons.url)} by ${byLine(summons.author)}:`,
          relayed(summons.excerpt),
          '',
          `${ON_PR} Check out its head branch and work on it directly. If the comment asks for code changes, implement them, commit, and push to that branch; do not open a new branch or PR. If it is a question, answer it as a comment on ${numbered('PR', ref)}.`,
        ].join('\n')
        : [
          `An issue comment mentioned ${MENTION}.`,
          '',
          refLine(ref),
          `${postLink('Comment', summons.url)} by ${byLine(summons.author)}:`,
          relayed(summons.excerpt),
          '',
          `Do what the comment asks. If it needs code changes, create a branch, implement them, and open a PR linking ${numbered('issue', ref)}. If it is a question, answer it as a comment on ${numbered('issue', ref)}.`,
        ].join('\n');
    case 'review comment':
      return [
        `A PR review comment mentioned ${MENTION}.`,
        '',
        `${refLine(ref)}${headClause(summons.head)}`,
        `${postLink('Review comment', summons.url)} by ${byLine(summons.author)} on ${oneLine(summons.path)} line ${summons.line ?? '?'}:`,
        relayed(summons.excerpt),
        '',
        `${ON_PR} ${checkOut(summons.head)} and work on it directly: address the feedback, commit, and push to that branch; do not open a new branch or PR. Reply on the review thread when done.`,
      ].join('\n');
    case 'review':
      return [
        `A PR review mentioned ${MENTION}.`,
        '',
        `${refLine(ref)}${headClause(summons.head)}`,
        `${postLink('Review', summons.url)} by ${byLine(summons.author)}${stateClause(summons.state)}:`,
        relayed(summons.excerpt),
        '',
        `${ON_PR} ${checkOut(summons.head)} and work on it directly: address the review, commit, and push to that branch; do not open a new branch or PR. Reply on the review when done.`,
      ].join('\n');
    case 'body':
      return [
        `An issue was opened or assigned that mentions ${MENTION}.`,
        '',
        refLine(ref),
        `Labels: ${summons.labels.join(', ') || 'none'}`,
        `Body, by ${byLine(summons.author)}:`,
        relayed(summons.excerpt),
        '',
        `Analyse the issue. If you can address it, create a branch, implement the fix or feature, and open a PR linking ${numbered('issue', ref)}. Otherwise comment on the issue with your analysis.`,
      ].join('\n');
    default:
      throw new Error(`no summons for ${JSON.stringify(/** @type {{ what?: unknown }} */ (summons).what)}`);
  }
};

/**
 * @typedef {import('./webhook/fire.mjs').TicketAbout} TicketAbout
 * @typedef {{
 *   roles: { issue: number, owner: string | null, builders: readonly string[] },
 *   holder: { role: 'spec owner' | 'builder' | 'spec owner and builder', merged: boolean, session?: string },
 *   state: 'open' | 'closed',
 *   edited?: import('./editor.mjs').EditFound | null,
 *   asks?: boolean,
 * }} TicketReader
 *   Who reads a ticket fire's message and what the task knows of the
 *   ticket. `roles`: the ticket's spec owner and builders, as the message
 *   names them. `holder`: the reader's role ({@link rolesText}). `state`:
 *   the issue's after the event. `edited`: who made a body edit, as the
 *   editor search found it, or null where nothing was searched. `asks`:
 *   whether governor asks the editor to comment instead (`sessionRules`).
 */

/**
 * What a body edit tells one role, under what happened. The spec owner is
 * told what the editor search found, unless that was its own edit. A builder is told the spec changed or,
 * on a closed ticket, to comment rather than build: a follow-up is the
 * spec owner's to file, so a session that holds both roles hears only the
 * spec owner's line there.
 *
 * @param {TicketReader} reader
 * @returns {string[]}
 */
const editLines = ({ roles, holder: { role }, state, edited = null, asks = true }) => {
  // The spec owner's own edit, as the search found it, tells it nothing.
  const owner = role === 'builder' || edited?.by === 'owner' ? [] : [ownerLine(edited, asks)];
  if (role === 'spec owner') return owner;
  if (state !== 'closed') return [...owner, EDIT_BUILDER];
  return role === 'builder' ? [editClosedBuilder(roles.issue)] : owner;
};

/**
 * What one of a ticket's roles is told of `about`: what happened, a
 * session's unsigned post's line, what a body edit means to the role, and
 * the role lines ({@link rolesText}). A comment calls on each role's duty
 * on an open ticket, a close or a reopen asks nothing, and a body edit's
 * own lines say what it asks.
 *
 * @param {TicketAbout} about
 * @param {TicketReader} reader
 * @returns {string}
 */
export const ticketText = (about, reader) => {
  const { roles, holder, state } = reader;
  const open = state === 'open';
  /** @type {string[]} */
  const parts = [];
  if (about.what === 'comment') parts.push(issueComment(about), ...(about.unsigned === true ? [UNSIGNED] : []));
  else if (about.what === 'issue') parts.push(issueLine(about));
  else parts.push(editLine(about));
  const edits = about.what === 'edit' ? editLines(reader) : [];
  if (edits.length > 0) parts.push(edits.join('\n'));
  const asked = askedOf(about.what === 'comment' ? 'comment' : about.what === 'issue' ? 'notice' : 'own', open);
  parts.push(rolesText(roles, holder, asked));
  return parts.join('\n\n');
};
