/**
 * What a `schedule` fire starts: the ready issues, up to the cap, or the
 * one issue (`issue`) the fire names (dispatch/webhook/fire.mjs reads the
 * fire; dispatch/turn.mjs runs it), and what an `unblocked` fire for a
 * ready ticket starts (dispatch/unblocked.mjs).
 *
 * The selection walks `scripts/lib/ready-work.mjs`'s ordered candidates,
 * asking about blockers and who added the ready labels only as far as the
 * cap needs. The turn claims each planned issue before its launch
 * (`workflow: under development`), which drops it from the selection, and
 * puts the ready label back on a launch that started nothing. The claim
 * label alone keeps a ticket out while it is built: a dispatch comment's
 * age holds nothing, and a ticket whose claim a person removed is selected
 * again. Fires run one at a time in the lane's one message group (`LANE`,
 * dispatch/webhook/fire.mjs), so a fire cannot race another's claim.
 */

import { promptFor, sessionName } from './dispatch-prompt.mjs';
import { byAge } from './ready-work.mjs';
import { readVerdict, rowVerdict } from '../../dispatch/ticket-verdict.mjs';

/**
 * @typedef {{ issue?: number, repo: string, prompt: string, sessionName: string }} Dispatch
 *
 * @typedef {import('./github-app.mjs').IssueRow} IssueRow
 * @typedef {{
 *   readyIssues: (labels: readonly string[]) => Promise<IssueRow[]>,
 *   ticket: (number: number) => Promise<import('./github-app.mjs').TicketRow>,
 *   blockers: (number: number) => Promise<import('./github-app.mjs').BlockerRow[]>,
 *   comments: (number: number, options?: { since?: string }) => Promise<import('./github-app.mjs').CommentRow[]>,
 *   labelAdds: (number: number) => Promise<import('./ready-work.mjs').LabelAdd[]>,
 *   repoOwnerType?: () => Promise<string>,
 *   outsideCollaborators?: () => Promise<string[]>,
 * }} Reader
 *
 * @typedef {{ repo: string, issue: number, labels: string[], openBlockers?: number, wait?: import('./ready-work.mjs').Wait }} Seen
 *   What a named issue's read saw: its labels, its open blockers by its
 *   dependency summary or, where it has none and was read, its `blocked_by`
 *   rows, and its `Blocked until:` line, where it has one.
 *
 * @typedef {{ label: string, actor: string | null, bot: boolean }} AddedBy
 *   Who added a ready label last: the login, null where no event names it,
 *   and whether it was a bot.
 *
 * @typedef {{ repo: string, issue: number, labels: string[], author: string, association: string, addedBy: AddedBy[] }} Outsider
 *   A ready ticket whose ready labels `labels` no person but its outside
 *   author, or only a bot, added (`uncountedReady`), so the selection skips
 *   it, with who added each.
 *
 * @typedef {{ repo: string, issue: number, association: string, author?: string }} Stranger
 *   A ready ticket whose author's association the repo's `trust.task` does
 *   not list (`authorPicked`), so the selection skips it, with the author's
 *   login where it was read.
 *
 * @typedef {{ repo: string, issue: number, labels: readonly string[], verdict: import('../../dispatch/ticket-verdict.mjs').Verdict }} Refused
 *   A ready-labelled ticket the selection did not start, with its labels
 *   and its verdict.
 */

/**
 * @typedef {{ repo: string, reader: Reader, labels: import('./ready-work.mjs').Labels, by?: readonly string[] | undefined, start?: readonly string[] | undefined, prompts?: Record<string, string | undefined>, signOff?: boolean, deployMessages?: boolean, failed?: ReadonlyMap<number, string> | undefined, dropped?: readonly string[] | undefined }} Source
 *   A served repo's tickets: its reader, its config file's ready, claim and
 *   excluded labels, whose tickets pickup starts (`byOf`,
 *   dispatch/pickup.mjs; `PICKUP_BY` where unset), who may ready one
 *   (`startOf`, dispatch/trust.mjs; `START` where unset), its prompts, whether
 *   its file turns `signOff` on, which the pickup prompt's ask reads, whether
 *   it turns `deployMessages` on, which says when that ask comes, and
 *   the tickets its failed-launch records hold (`failed`).
 */

/**
 * Why a ticket whose ready labels no person with a say added is skipped,
 * for its warn line: the selection's (dispatch/sweep.mjs,
 * dispatch/unblocked-fire.mjs) and the claim's (dispatch/launch-plan.mjs).
 *
 * @param {{ labels: readonly string[], author: string, association: string }} outsider
 */
export const outsiderReason = ({ labels, author, association }) =>
  `ready labels ${JSON.stringify(labels)} were added last by its ${association} author ${JSON.stringify(author)}, by a bot, or by no one the events name: someone with triage access takes them off and puts them back to pick it up, since adding a label the ticket already carries records no event`;

/**
 * Why work may not be about a ticket whose author `trust.task` does not
 * list, for its info line.
 *
 * @param {{ association: string }} stranger
 */
export const strangerReason = ({ association }) =>
  `opened by a ${association} author, and the repo's trust.task, or where it sets none the default narrowed to fit its trust.relay, does not list ${association}, so no work is started on it`;

/**
 * The schedule's plan: eligible issues oldest first, up to the cap,
 * asking about blockers and recent dispatches only as far as the cap
 * needs. The order runs over every source's tickets together:
 * oldest, then number, whichever repo each is in. With `only`, those issues
 * and no other, still in the selector's
 * order and under the cap: the fire for an issue just labelled ready, or
 * a ready ticket whose blocker just closed, dispatches it if the selection
 * would, leaving the rest of the backlog to the sweep, so a batch of labels
 * is a session each and not the cap's worth per label. A fire naming
 * issues names one repo, so `only` is for one source.
 *
 * A named issue is read on its own (`reader.ticket`), never found in the
 * ready list: GitHub's filtered list shows a label change about four seconds
 * after it, and a label fire's turn runs inside that, while the single
 * issue shows it on its first read. `seen` gets what each named issue's read
 * saw, so a fire that starts nothing can log why.
 *
 * With `unread`, a source whose read fails is recorded there and left out
 * of the rest of the plan, so one repo's refusal does not stop the others;
 * without it, the read's failure throws.
 *
 * With `cut`, the walk goes on past the cap to add each repo with a ticket
 * the selection would have started had the cap allowed it. It stops asking
 * about a repo's tickets once it finds the first: a recent-dispatch read for
 * each ticket up to it, and a blockers read for each one whose row carries no
 * dependency summary. The bare fire leaves such a repo's sweep
 * unrecorded: the cap limits load, and does not set how often a repo is
 * swept.
 *
 * With `refused`, each open, ready-labelled ticket the plan looked at and
 * did not start is recorded there with its labels and its verdict
 * (`ticketVerdict`, dispatch/ticket-verdict.mjs), so the turn can say why
 * (`sayVerdict`) and add the repo's wait label to one its own line holds
 * (dispatch/waits.mjs). The checks the row answers run on every ready
 * ticket; the reads, only as far as the cap needs. A ticket held or refused
 * takes no place under the cap. A ticket whose read failed is not recorded.
 * With `noted`, each ticket the plan starts whose verdict still has
 * something to say, a `Blocked until:` line that held nothing as the
 * ticket has no blocker (`unlinked`), is recorded there, so the turn can
 * say it (`sayVerdict`).
 *
 * @param {{ sources: readonly Source[], cap: number, now: number, only?: readonly number[], seen?: Seen[], unread?: Array<{ repo: string, error: string }>, cut?: Set<string>, refused?: Refused[], noted?: Refused[] }} args
 * @returns {Promise<Dispatch[]>}
 */
export const planSchedule = async ({ sources, cap, now, only, seen = [], unread, cut, refused, noted }) => {
  /** @type {Set<string>} */
  const failed = new Set();
  /**
   * @template T
   * @param {string} repo
   * @param {() => Promise<T>} read
   * @returns {Promise<T | null>}
   */
  const guarded = async (repo, read) => {
    if (unread === undefined) return read();
    try {
      return await read();
    } catch (error) {
      failed.add(repo);
      unread.push({ repo, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };
  /** Each named issue's record in `seen`, by repo and number. @type {Map<string, Seen>} */
  const records = new Map();
  /**
   * The source's rows: the named issues, each read on its own, or else its ready list.
   * @param {Source} source
   * @returns {Promise<import('./ready-work.mjs').IssueRow[]>}
   */
  const rowsOf = async ({ repo, reader, labels }) => {
    if (only === undefined) return reader.readyIssues(labels.ready);
    // A moved issue's read follows GitHub's redirect to another repository's
    // issue, under another number; that one, and an issue that is gone (404,
    // or 410 for a deleted one), is no ticket here and starts nothing.
    /** @param {number} n */
    const readOne = (n) => reader.ticket(n).then((t) => (t.number === n ? t : null), (error) => {
      const status = /** @type {{ status?: number }} */ (error)?.status;
      if (status === 404 || status === 410) return null;
      throw error;
    });
    const read = (await Promise.all([...new Set(only)].map(readOne))).filter((t) => t !== null);
    for (const { number, labels: on, openBlockers, wait } of read) {
      const record = { repo, issue: number, labels: on, ...(openBlockers === undefined ? {} : { openBlockers }), ...(wait === undefined ? {} : { wait }) };
      records.set(`${repo}#${number}`, record);
      seen.push(record);
    }
    return read.filter((t) => !t.pull);
  };
  /** @type {Array<import('./ready-work.mjs').IssueRow & { source: Source }>} */
  const tagged = [];
  for (const source of sources) {
    const rows = await guarded(source.repo, () => rowsOf(source));
    if (rows === null) continue;
    // Each row's own verdict first: a ticket the row decides is recorded,
    // or, closed or unready by its labels, left out, and asks nothing more.
    for (const row of rows) {
      const verdict = rowVerdict(row, source, now, source.repo);
      if (verdict === null) tagged.push({ ...row, source });
      else if (verdict.verdict !== 'refuse' || (verdict.why !== 'closed' && verdict.why !== 'labels')) {
        refused?.push({ repo: source.repo, issue: row.number, labels: row.labels ?? [], verdict });
      }
    }
  }
  const candidates = tagged.sort(byAge);
  /**
   * Whether the selection starts a candidate, by the reads' verdict
   * (`readVerdict`). A read `read` answers with null starts nothing, and
   * records nothing.
   * @param {(typeof candidates)[number]} candidate
   * @param {typeof guarded} read
   * @param {boolean} [past] Past the cap, where a start only marks the repo cut.
   */
  const starts = async (candidate, read, past = false) => {
    const { source } = candidate;
    const { reader, repo } = source;
    const verdict = await read(repo, () => readVerdict({ reader, repo, ticket: candidate, rules: source, now }));
    if (verdict === null) return false;
    // A row with no dependency summary had its `blocked_by` rows read.
    const record = records.get(`${repo}#${candidate.number}`);
    if (record !== undefined && candidate.openBlockers === undefined) record.openBlockers = verdict.verdict === 'hold' && verdict.why === 'blocker' ? verdict.open : 0;
    if (verdict.verdict === 'start') {
      if (!past && verdict.unlinked !== undefined) noted?.push({ repo, issue: candidate.number, labels: candidate.labels ?? [], verdict });
      return true;
    }
    refused?.push({ repo, issue: candidate.number, labels: candidate.labels ?? [], verdict });
    return false;
  };
  /** @type {Dispatch[]} */
  const plan = [];
  for (const candidate of candidates) {
    const full = plan.length >= cap;
    if (full && cut === undefined) break;
    const { repo, labels, prompts, signOff, deployMessages } = candidate.source;
    if (failed.has(repo) || (full && cut?.has(repo))) continue;
    if (full) {
      // Past the cap a read that fails starts nothing, so it is no refusal:
      // the repo counts as cut, and the next fire sweeps it again.
      const cutHere = await starts(candidate, (_, read) => read(), true).catch(() => true);
      if (cutHere) cut?.add(repo);
      continue;
    }
    if (!(await starts(candidate, guarded))) continue;
    plan.push({
      issue: candidate.number,
      repo,
      prompt: promptFor(candidate.number, candidate.title, repo, labels.claim, prompts, { signOff: signOff === true, deployMessages: deployMessages === true }),
      sessionName: sessionName(candidate.number, candidate.title),
    });
  }
  return plan;
};
