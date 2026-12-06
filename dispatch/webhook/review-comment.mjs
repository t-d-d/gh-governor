/**
 * The PR review's comment (dispatch/review.mjs): its words, and the marker
 * the receiver reads to tell a person quoting it from governor. It lives
 * beside the receiver because the receiver's Lambda ships this directory
 * alone. The receiver reads no verdict from the words: the review turn
 * messages the PR's owner itself, from its own answer ({@link asksOwner}).
 *
 * Pure: no I/O.
 */

/** The start of the marker every review comment ends with. */
export const REVIEW_MARKER = '<!-- governor:pr-review ';

/**
 * Whether App `appId` posted `row` as its bot. Another App, or
 * `github-actions[bot]`, is not this one, nor a person acting through this
 * App with a user access token; without `appId`, no App posted anything.
 *
 * @param {{ user?: { type?: string } | null, performed_via_github_app?: { id?: unknown } | null } | undefined} row
 * @param {number | undefined} appId
 */
export const postedByApp = (row, appId) => appId !== undefined
  && row?.user?.type === 'Bot'
  && row?.performed_via_github_app?.id === appId;

/** What a conflict asks of the author session, in both conflict comments. */
const BASE_MERGE = "merging the base branch in is the author session's to push, and the review runs again on the push.";

/** A conflict comment's fixed opening, before the model's reason. */
const CONFLICT = `Passes the PR review, but conflicts with its base: ${BASE_MERGE}`;

/**
 * The conflict comment a merge to main left on a PR it conflicted:
 * the review's conflict shape, naming the commit main was at and the merge
 * that moved it. Nothing posts one any more: the conflicts check messages
 * the session (dispatch/conflicts.mjs). The words stay so the review
 * keys the ones still on open PRs as its own conflict (`commentKey`).
 *
 * @param {{ mainSha: string, merged: number }} moved
 */
export const mergeConflictText = ({ mainSha, merged }) =>
  `Conflicts with its base since main moved to ${mainSha} (after #${merged} merged): ${BASE_MERGE}`;

const MERGE_CONFLICT = /^Conflicts with its base since main moved to ([0-9a-f]{40}) /;

/**
 * The commit of main a `mergeConflictText` names, or null for any other
 * text. Two merges read at one commit of main name different PRs, so the
 * commit, not the whole text, says whether a PR was already told.
 *
 * @param {string} text
 */
export const mergeConflictSha = (text) => MERGE_CONFLICT.exec(text)?.[1] ?? null;

/** `text` trimmed, ending in a full stop unless it ends a sentence already. @param {string} text */
export const sentence = (text) => {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

/** A claim fail's fixed opening. */
const CLAIM = 'Waits for its ticket to be claimed: ';

/** A red required check's fixed opening (test 8). */
const PUSH = 'Waits for a push: ';

/** What a pass says where the repo's `review.merge` is false: nothing merged, and the owner merges it. */
const OWNER_MERGES = 'The repo\'s owner merges it.';

/** A pass's fixed opening. */
const PASSES = 'Passes the PR review: ';

/** The words around the head a reused pass names. */
const REUSES = 'Reuses the answer given at ';
const REUSED_SINCE = ': nothing the model reads has changed since.';

/**
 * What a pass reused at a new head says after its reason: the head the
 * model gave the answer at.
 *
 * @param {string} sha
 */
const reusedText = (sha) => `${REUSES}${sha}${REUSED_SINCE}`;

/** A neutral's fixed opening, and its close. */
const NEUTRAL = 'Waits for a person: ';
const A_PERSON = 'A person merges it.';

/** The openings of a fail whose first test the author session meets and a later one only a person does. */
const CLAIM_THEN = 'Waits for its ticket to be claimed, then a person: ';
const EDIT_THEN = 'Waits for a description edit, then a person: ';
const PUSH_THEN = 'Waits for a push, then a person: ';

/**
 * A push fail's words up to any later test a person meets.
 *
 * @param {string} reason The reason, its closing stop taken off.
 * @param {number} test
 * @param {boolean} person Whether a later test waits for a person.
 */
const pushText = (reason, test, person) => (person
  ? `${PUSH_THEN}${reason} (test ${test}). A push that turns it green meets test ${test}, and the review runs again on the push.`
  : `${PUSH}${reason} (test ${test}). A push that turns it green meets it, and the review runs again on the push.`);

/**
 * Whether `text` is the comment `answer`, a push fail, posts, beside a
 * later test only a person meets or not: the review reads its last comment
 * to tell a check's end on the same red checks.
 *
 * @param {string} text
 * @param {import('../checklist.mjs').Answer} answer
 */
export const saysPushFail = (text, answer) => {
  if (answer.conclusion !== 'failure' || !answer.push) return false;
  const reason = answer.reason.trim().replace(/[.!?]$/, '');
  if (text === pushText(reason, answer.test, false)) return true;
  return text.startsWith(`${pushText(reason, answer.test, true)} Test `);
};

/**
 * What the comment says: a success, a success left for the owner to merge
 * (`merge` false), a success that conflicts, a failure an edit meets, a
 * ticket the author session claims, a red required check its push meets,
 * and a neutral, which waits for a person and names its failed test only
 * where it has one, and a later test the model names beside it. A failure with `person` says the session's part (the
 * edit, the claim or the push) first, then the later test that waits for a person.
 *
 * @param {import('../checklist.mjs').Answer} answer
 * @param {{ conflict: boolean, merge?: boolean }} options
 */
export const commentText = (answer, { conflict, merge = true }) => {
  if (answer.conclusion === 'success') {
    const reason = answer.reused === undefined ? sentence(answer.reason) : `${sentence(answer.reason)} ${reusedText(answer.reused)}`;
    if (conflict) return `${CONFLICT} ${reason}`;
    return merge ? `${PASSES}${reason}` : `${PASSES}${reason} ${OWNER_MERGES}`;
  }
  const reason = answer.reason.trim().replace(/[.!?]$/, '');
  if (answer.conclusion === 'neutral') {
    const { person } = answer;
    if (answer.test === undefined) {
      const also = person ? ` Test ${person.test} fails whatever the description says: ${sentence(person.reason)}` : '';
      return `${NEUTRAL}${reason}.${also} ${A_PERSON}`;
    }
    const also = person ? ` Test ${person.test} fails whatever the description says too: ${sentence(person.reason)}` : '';
    return `${NEUTRAL}${reason} (test ${answer.test}). No edit to the description makes it pass.${also} ${A_PERSON}`;
  }
  const { person } = answer;
  const then = person ? ` Test ${person.test} fails whatever the description says: ${sentence(person.reason)} A person merges it.` : '';
  if (answer.claim) {
    return `${person ? CLAIM_THEN : CLAIM}${reason} (test ${answer.test}). The author session claims each ticket named, then pushes or edits the description, and the review runs again.${then}`;
  }
  if (answer.push) return `${pushText(reason, answer.test, person !== undefined)}${then}`;
  if (person) return `${EDIT_THEN}${reason} (test ${answer.test}). An edit to the description meets test ${answer.test}, and the review runs again on the edit.${then}`;
  return `Waits for a description edit: ${reason} (test ${answer.test}). An edit to the description meets it, and the review runs again on the edit.`;
};

const FAIL = /^Waits for (a description edit|a person): [\s\S]* \(test (\d+)\)\. (?:An|No) edit to the description (?:meets|makes it pass)/;
const DOUBT = /^Waits for a person: [\s\S]*\. A person merges it\.$/;
const EDIT_THEN_FAIL = /^Waits for a description edit, then a person: [\s\S]* \(test (\d+)\)\. An edit to the description meets test \1,/;

/**
 * What a comment says, less the model's reason: a fail's test and whether
 * an edit meets it, `claim` for a claim, `push` for a push, each with `then a person` when a
 * later test waits for one, `a person` for a neutral naming no test,
 * `conflict` for a conflict, the review's or a
 * merge to main's, or null for any other comment. The reason is free text and
 * rewords on every run, so two comments on the same key say the same
 * thing: a review that finds the conflict a merge's comment already told
 * edits that comment. `meets this one` is an older person-fail wording,
 * still on PRs.
 *
 * @param {string} text
 */
export const commentKey = (text) => {
  if (text.startsWith(CONFLICT) || mergeConflictSha(text) !== null) return 'conflict';
  if (text.startsWith(CLAIM)) return 'claim';
  if (text.startsWith(PUSH)) return 'push';
  if (text.startsWith(CLAIM_THEN)) return 'claim, then a person';
  if (text.startsWith(PUSH_THEN)) return 'push, then a person';
  const owed = EDIT_THEN_FAIL.exec(text);
  if (owed) return `test ${owed[1]}, an edit meets it, then a person`;
  const found = FAIL.exec(text);
  if (found) return `test ${found[2]}, ${found[1] === 'a person' ? 'no edit' : 'an edit'} meets it`;
  return DOUBT.test(text) ? 'a person' : null;
};

/**
 * Whether the review's answer asks the owner session for work: a failure
 * (an edit, a claim or a push, beside a later test only a person meets or
 * not), or a success that conflicts. A success, and a neutral, ask nothing
 * of it. Only an answer that asks carries the fallback that takes a gone
 * session's PR over, and only such an answer is the `governor` check's
 * `failure` rather than `neutral` (dispatch/review.mjs). It reads the
 * answer, never the comment's words.
 *
 * @param {import('../checklist.mjs').Answer} answer
 * @param {{ conflict: boolean }} options
 */
export const asksOwner = (answer, { conflict }) => (answer.conclusion === 'success' ? conflict : answer.conclusion === 'failure');
