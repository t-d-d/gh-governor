/**
 * Whether a ticket may start, decided in one place: start, hold with why,
 * or refuse with why (docs/constraints/ticket-readiness.md). Every path that
 * may start a ticket takes its verdict from here: the selection
 * (`planSchedule`, scripts/lib/dispatch-router.mjs) for the sweep, a ready
 * label's fire and a blocker's close, and the claim's second read
 * (dispatch/launch-plan.mjs). {@link sayVerdict} posts the one refusal
 * comment a verdict calls for, and logs it.
 *
 * The checks run in one order: the ticket is open and its labels read
 * ready; its own `Blocked until:` line does not hold it, readable or not;
 * no open blocker holds it by its dependency summary; no failed-launch
 * record holds it (`failedLaunchesOf`, dispatch/pickup.mjs); it carries no
 * label of a pickup `byLabel` entry the repo's read dropped, since its
 * environment did not resolve (dispatch/repos.mjs); its author is
 * one the repo's `trust.task` lists (`authorPicked`); no open blocker holds
 * it by its `blocked_by` rows, read only where it has no summary; where its
 * line waits for a label on its blockers, every blocker its `blocked_by`
 * rows and summary count carries it (`carryOf`), those rows read only for
 * a ticket nothing else holds; and its
 * ready labels count under the repo's `trust.start` (`judgeReady`). The
 * first that fails is the verdict. The line comes before every other hold,
 * so a line governor cannot read is said on the ticket whatever else holds
 * it.
 *
 * The checks the ticket's row answers ({@link rowVerdict}) come before
 * those that read GitHub, so the selection can ask the row of every ready
 * ticket and spend reads only as far as its cap needs.
 */

import { authorPicked, carryOf, ticketStatus } from '../scripts/lib/ready-work.mjs';
import { outsiderReason, strangerReason } from '../scripts/lib/dispatch-router.mjs';
import { judgeReady } from './start.mjs';
import { START, authorKind, startOf } from './trust.mjs';
import { DROPPED_REASON, PICKUP_ROUTE_DROPPED, byOf, failedReason } from './pickup.mjs';
import { carriedName } from './webhook/label-names.mjs';
import { reportUncounted, reportUnlooked, reportUnstarted, reportUntasked } from './uncounted.mjs';
import { reportCarry, reportUnlinked, reportUnreadable } from './waits.mjs';

/**
 * A served repo's rules for starting its tickets: its labels, whose
 * tickets pickup starts (`by`, `byOf`; `PICKUP_BY` where unset), who may
 * ready one (`start`, `startOf`; `START` where unset), and the tickets its
 * failed-launch records hold, each with the time its record holds until,
 * and the labels of its dropped pickup `byLabel` entries.
 *
 * @typedef {{ labels: import('../scripts/lib/ready-work.mjs').Labels, by?: readonly string[] | undefined, start?: readonly string[] | undefined, failed?: ReadonlyMap<number, string> | undefined, dropped?: readonly string[] | undefined }} Rules
 */

/**
 * A served repo's rules, from its config file, with its failed-launch
 * records where the path read them.
 *
 * @param {{ labels: import('../scripts/lib/ready-work.mjs').Labels, pickup?: { dropped?: ReadonlyArray<{ labels: readonly string[] }> } | undefined } & import('./trust.mjs').TrustConfig} config
 * @param {ReadonlyMap<number, string>} [failed]
 * @returns {Rules}
 */
export const rulesOf = (config, failed) => {
  const dropped = (config.pickup?.dropped ?? []).flatMap((d) => d.labels);
  return { labels: config.labels, by: byOf(config), start: startOf(config), ...(failed === undefined ? {} : { failed }), ...(dropped.length === 0 ? {} : { dropped }) };
};

/**
 * A blocker a ticket's line names by its number, and its repo where GitHub
 * names one.
 *
 * @typedef {{ number: number, repo?: string }} BlockerRef
 */

/**
 * @typedef {{ verdict: 'start', unlinked?: string }
 *   | { verdict: 'refuse', why: 'closed' }
 *   | { verdict: 'refuse', why: 'labels', labels: Exclude<import('../scripts/lib/ready-work.mjs').LabelState, 'ready'> }
 *   | { verdict: 'hold', why: 'line', until: string }
 *   | { verdict: 'hold', why: 'unreadable', value: string }
 *   | { verdict: 'hold', why: 'blocker', open: number }
 *   | { verdict: 'hold', why: 'carry', label: string, lacking: BlockerRef[], open: number, hidden: number, uncounted?: true }
 *   | { verdict: 'hold', why: 'failed', until: string }
 *   | { verdict: 'hold', why: 'dropped', labels: string[] }
 *   | { verdict: 'refuse', why: 'stranger', stranger: import('../scripts/lib/dispatch-router.mjs').Stranger }
 *   | { verdict: 'refuse', why: 'outsider', outsider: import('../scripts/lib/dispatch-router.mjs').Outsider }
 *   | { verdict: 'refuse', why: 'unstarted', unstarted: import('./start.mjs').Unstarted }
 *   | { verdict: 'hold', why: 'unlooked', unlooked: import('./start.mjs').Unlooked }} Verdict
 *   A hold may lift by itself: a date passes, a blocker closes or gains a
 *   label, a record ends, a lookup works next turn. A refusal waits on a
 *   person. `carry`: the label the line waits for, each closed blocker
 *   that lacks it, how many of its rows are still open, and how many
 *   blockers governor cannot see, and `uncounted` where GitHub gave no
 *   count of them and the rows held none. `unlinked` on a start: the label of a
 *   line that held nothing, since the ticket has no blocker.
 */

/**
 * The ticket fields a verdict reads.
 *
 * @typedef {import('../scripts/lib/ready-work.mjs').StatusRow & { number: number, association?: string, author?: string }} VerdictRow
 */

/**
 * The verdict a ticket's row answers alone, or null where only the reads
 * ({@link ticketVerdict}) can decide.
 *
 * @param {VerdictRow} ticket
 * @param {Rules} rules
 * @param {number} now Epoch ms.
 * @param {string} [repo] For the stranger's record.
 * @returns {Verdict | null}
 */
export const rowVerdict = (ticket, { labels, by, failed, dropped }, now, repo = '') => {
  const status = ticketStatus(ticket, { labels, now });
  if (!status.open) return { verdict: 'refuse', why: 'closed' };
  if (status.labels !== 'ready') return { verdict: 'refuse', why: 'labels', labels: status.labels };
  const { wait } = ticket;
  if (status.holds.includes('unreadable') && wait !== undefined && 'unreadable' in wait) return { verdict: 'hold', why: 'unreadable', value: wait.unreadable };
  if (status.holds.includes('line') && wait !== undefined && 'until' in wait) return { verdict: 'hold', why: 'line', until: wait.until };
  if (status.holds.includes('blocker')) return { verdict: 'hold', why: 'blocker', open: ticket.openBlockers ?? 0 };
  const until = failed?.get(ticket.number);
  if (until !== undefined) return { verdict: 'hold', why: 'failed', until };
  // Whoever added the label, as for an excluded label: a hold only keeps a
  // session from starting, and the entry's environment is unknown.
  const held = [...new Set((dropped ?? []).flatMap((l) => carriedName(ticket.labels ?? [], l) ?? []))];
  if (held.length > 0) return { verdict: 'hold', why: 'dropped', labels: held };
  if (!authorPicked(ticket, by)) {
    return { verdict: 'refuse', why: 'stranger', stranger: { repo, issue: ticket.number, association: authorKind(ticket), ...(ticket.author === undefined ? {} : { author: ticket.author }) } };
  }
  return null;
};

/**
 * The verdict the reads give a ticket whose row decided nothing
 * ({@link rowVerdict}): its `blocked_by` rows, where it has no dependency
 * summary or its line waits for a label on its blockers, and who added
 * its ready labels. A read that fails throws.
 *
 * @param {{
 *   reader: Parameters<typeof judgeReady>[0]['reader'] & { blockers: (n: number) => Promise<ReadonlyArray<import('../scripts/lib/ready-work.mjs').BlockerRow & import('../scripts/lib/ready-work.mjs').StatusBlocker>> },
 *   repo: string,
 *   ticket: VerdictRow,
 *   rules: Rules,
 *   now: number,
 * }} args
 * @returns {Promise<Verdict>}
 */
export const readVerdict = async ({ reader, repo, ticket, rules, now }) => {
  /** @type {string | undefined} */
  let unlinked;
  if (ticket.openBlockers === undefined || carryOf(ticket, []) !== undefined) {
    const rows = await reader.blockers(ticket.number);
    const status = ticketStatus(ticket, { labels: rules.labels, now, blockers: rows });
    if (status.open && status.holds.includes('blocker')) return { verdict: 'hold', why: 'blocker', open: rows.filter((b) => b.state === 'open').length };
    const carry = carryOf(ticket, rows);
    if (status.open && status.holds.includes('carry') && carry !== undefined && carry.unread === undefined) {
      const ref = (/** @type {import('../scripts/lib/ready-work.mjs').BlockerRow & { repo?: string }} */ b) => ({ number: b.number, ...(b.repo === undefined ? {} : { repo: b.repo }) });
      return { verdict: 'hold', why: 'carry', label: carry.label, lacking: carry.lacking.map(ref), open: carry.open.length, hidden: carry.hidden, ...(carry.unseen ? { uncounted: /** @type {const} */ (true) } : {}) };
    }
    if (carry !== undefined && carry.unread === undefined && carry.none) unlinked = carry.label;
  }
  const judged = await judgeReady({ reader, repo, ticket, ready: rules.labels.ready, start: rules.start ?? START });
  if (judged.counts) return { verdict: 'start', ...(unlinked === undefined ? {} : { unlinked }) };
  if ('outsider' in judged) return { verdict: 'refuse', why: 'outsider', outsider: judged.outsider };
  if ('unstarted' in judged) return { verdict: 'refuse', why: 'unstarted', unstarted: judged.unstarted };
  return { verdict: 'hold', why: 'unlooked', unlooked: judged.unread };
};

/**
 * Whether a ticket may start: its row's verdict, or else the reads'.
 *
 * @param {Parameters<typeof readVerdict>[0]} args
 * @returns {Promise<Verdict>}
 */
export const ticketVerdict = async (args) => rowVerdict(args.ticket, args.rules, args.now, args.repo) ?? readVerdict(args);

/**
 * Whether {@link sayVerdict} says anything of its own for a verdict: a
 * line in the log or a comment on the ticket. A path that logs its own line
 * for a ticket it did not start leaves these out.
 *
 * @param {Verdict} verdict
 */
export const saysOwn = (verdict) => verdict.verdict !== 'start' && (verdict.why === 'failed' || verdict.why === 'dropped' || verdict.why === 'stranger' || verdict.why === 'outsider' || verdict.why === 'unstarted' || verdict.why === 'unlooked');

/**
 * Say a verdict where it calls for it: governor's one comment on the
 * ticket, and the log. A start, a closed or unready ticket, a blocker and
 * a date still to come say nothing here. An unreadable line gets its one
 * comment (`reportUnreadable`). A line whose label a blocker lacks gets its
 * one comment once no blocker is open (`reportCarry`), and a start whose
 * line held nothing, as the ticket has no blocker, gets its own
 * (`reportUnlinked`); each tells the spec owner as an unreadable line's does. A failed launch is logged at info, and a
 * dropped entry's label at warn on its own event. A
 * stranger's ticket is logged at info and, where a person readied it, gets
 * the `trust.task` refusal (`reportUntasked`). Ready labels no one with a
 * say added get the uncounted comment at warn (`reportUncounted`), and a
 * line on `event` where it is not pickup's own, a person
 * outside `trust.start` the refusal at info (`reportUnstarted`), and an
 * adder governor could not look up a warn line and no comment
 * (`reportUnlooked`). Each report catches its own failure.
 *
 * @param {{
 *   verdict: Verdict,
 *   reader: Parameters<typeof reportUnreadable>[0]['reader'] & Parameters<typeof reportUntasked>[0]['reader'],
 *   repo: string,
 *   issue: number,
 *   rules: Rules,
 *   event: string,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 *   tell?: Parameters<typeof reportUnreadable>[0]['tell'],
 * }} args
 */
export const sayVerdict = async ({ verdict, reader, repo, issue, rules, event, log, tell }) => {
  if (verdict.verdict === 'start') {
    if (verdict.unlinked !== undefined) await reportUnlinked({ reader, repo, issue, label: verdict.unlinked, log, tell });
    return;
  }
  switch (verdict.why) {
    case 'unreadable':
      await reportUnreadable({ reader, repo, issue, value: verdict.value, log, tell });
      return;
    case 'carry':
      if (verdict.open === 0) await reportCarry({ reader, repo, issue, label: verdict.label, lacking: verdict.lacking, hidden: verdict.hidden, uncounted: verdict.uncounted === true, log, tell });
      return;
    case 'failed':
      log(event, { level: 'info', repo, issue, outcome: 'skipped', reason: failedReason(verdict.until) });
      return;
    case 'dropped':
      log(PICKUP_ROUTE_DROPPED, { level: 'warn', repo, issue, labels: verdict.labels, reason: DROPPED_REASON });
      return;
    case 'stranger':
      log(event, { level: 'info', repo, issue, outcome: 'skipped', reason: strangerReason(verdict.stranger) });
      await reportUntasked({ reader, stranger: verdict.stranger, what: 'readied', ready: rules.labels.ready, start: rules.start ?? START, event, log });
      return;
    case 'outsider':
      // The uncounted warning is always on pickup's event; a claim or an
      // unblocked fire says it on its own event too.
      if (event !== 'dispatch-pickup') log(event, { repo, issue, outcome: 'skipped', reason: outsiderReason(verdict.outsider) });
      await reportUncounted({ reader, outsider: verdict.outsider, log });
      return;
    case 'unstarted':
      await reportUnstarted({ reader, unstarted: verdict.unstarted, what: 'readied', event, log });
      return;
    case 'unlooked':
      reportUnlooked({ unlooked: verdict.unlooked, event, log });
      return;
    default:
  }
};
