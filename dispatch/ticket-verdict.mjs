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
 * record holds it (`failedLaunchesOf`, dispatch/pickup.mjs); its author is
 * one the repo's `trust.task` lists (`authorPicked`); no open blocker holds
 * it by its `blocked_by` rows, read only where it has no summary; and its
 * ready labels count under the repo's `trust.start` (`judgeReady`). The
 * first that fails is the verdict. The line comes before every other hold,
 * so a line governor cannot read is said on the ticket whatever else holds
 * it.
 *
 * The checks the ticket's row answers ({@link rowVerdict}) come before
 * those that read GitHub, so the selection can ask the row of every ready
 * ticket and spend reads only as far as its cap needs.
 */

import { authorPicked, ticketStatus } from '../scripts/lib/ready-work.mjs';
import { strangerReason } from '../scripts/lib/dispatch-router.mjs';
import { judgeReady } from './start.mjs';
import { START, startOf } from './trust.mjs';
import { byOf, failedReason } from './pickup.mjs';
import { reportUncounted, reportUnlooked, reportUnstarted, reportUntasked } from './uncounted.mjs';
import { reportUnreadable } from './waits.mjs';

/**
 * A served repo's rules for starting its tickets: its labels, whose
 * tickets pickup starts (`by`, `byOf`; `PICKUP_BY` where unset), who may
 * ready one (`start`, `startOf`; `START` where unset), and the tickets its
 * failed-launch records hold, each with the time its record holds until.
 *
 * @typedef {{ labels: import('../scripts/lib/ready-work.mjs').Labels, by?: readonly string[] | undefined, start?: readonly string[] | undefined, failed?: ReadonlyMap<number, string> | undefined }} Rules
 */

/**
 * A served repo's rules, from its config file, with its failed-launch
 * records where the path read them.
 *
 * @param {{ labels: import('../scripts/lib/ready-work.mjs').Labels } & import('./trust.mjs').TrustConfig} config
 * @param {ReadonlyMap<number, string>} [failed]
 * @returns {Rules}
 */
export const rulesOf = (config, failed) => ({ labels: config.labels, by: byOf(config), start: startOf(config), ...(failed === undefined ? {} : { failed }) });

/**
 * @typedef {{ verdict: 'start' }
 *   | { verdict: 'refuse', why: 'closed' }
 *   | { verdict: 'refuse', why: 'labels', labels: Exclude<import('../scripts/lib/ready-work.mjs').LabelState, 'ready'> }
 *   | { verdict: 'hold', why: 'line', until: string }
 *   | { verdict: 'hold', why: 'unreadable', value: string }
 *   | { verdict: 'hold', why: 'blocker', open: number }
 *   | { verdict: 'hold', why: 'failed', until: string }
 *   | { verdict: 'refuse', why: 'stranger', stranger: import('../scripts/lib/dispatch-router.mjs').Stranger }
 *   | { verdict: 'refuse', why: 'outsider', outsider: import('../scripts/lib/dispatch-router.mjs').Outsider }
 *   | { verdict: 'refuse', why: 'unstarted', unstarted: import('./start.mjs').Unstarted }
 *   | { verdict: 'hold', why: 'unlooked', unlooked: import('./start.mjs').Unlooked }} Verdict
 *   A hold may lift by itself: a date passes, a blocker closes, a record
 *   ends, a lookup works next turn. A refusal waits on a person.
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
export const rowVerdict = (ticket, { labels, by, failed }, now, repo = '') => {
  const status = ticketStatus(ticket, { labels, now });
  if (!status.open) return { verdict: 'refuse', why: 'closed' };
  if (status.labels !== 'ready') return { verdict: 'refuse', why: 'labels', labels: status.labels };
  const { wait } = ticket;
  if (status.holds.includes('unreadable') && wait !== undefined && 'unreadable' in wait) return { verdict: 'hold', why: 'unreadable', value: wait.unreadable };
  if (status.holds.includes('line') && wait !== undefined && 'until' in wait) return { verdict: 'hold', why: 'line', until: wait.until };
  if (status.holds.includes('blocker')) return { verdict: 'hold', why: 'blocker', open: ticket.openBlockers ?? 0 };
  const until = failed?.get(ticket.number);
  if (until !== undefined) return { verdict: 'hold', why: 'failed', until };
  if (!authorPicked(ticket, by)) {
    return { verdict: 'refuse', why: 'stranger', stranger: { repo, issue: ticket.number, association: ticket.association ?? 'NONE', ...(ticket.author === undefined ? {} : { author: ticket.author }) } };
  }
  return null;
};

/**
 * The verdict the reads give a ticket whose row decided nothing
 * ({@link rowVerdict}): its `blocked_by` rows, where it has no dependency
 * summary, and who added its ready labels. A read that fails throws.
 *
 * @param {{
 *   reader: Parameters<typeof judgeReady>[0]['reader'] & { blockers: (n: number) => Promise<ReadonlyArray<{ number?: number, state?: string }>> },
 *   repo: string,
 *   ticket: VerdictRow,
 *   rules: Rules,
 *   now: number,
 * }} args
 * @returns {Promise<Verdict>}
 */
export const readVerdict = async ({ reader, repo, ticket, rules, now }) => {
  if (ticket.openBlockers === undefined) {
    const rows = await reader.blockers(ticket.number);
    const status = ticketStatus(ticket, { labels: rules.labels, now, blockers: rows });
    if (status.open && status.holds.includes('blocker')) return { verdict: 'hold', why: 'blocker', open: rows.filter((b) => b.state === 'open').length };
  }
  const judged = await judgeReady({ reader, repo, ticket, ready: rules.labels.ready, start: rules.start ?? START });
  if (judged.counts) return { verdict: 'start' };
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
 * Why a verdict starts nothing, for a log line.
 *
 * @param {Verdict} verdict
 */
export const verdictReason = (verdict) => {
  if (verdict.verdict === 'start') return 'it may start';
  switch (verdict.why) {
    case 'closed': return 'it is closed';
    case 'labels': return `its labels read ${verdict.labels}`;
    case 'line': return `its Blocked until: line holds it until ${verdict.until}`;
    case 'unreadable': return `its Blocked until: line, ${JSON.stringify(verdict.value)}, holds no date governor can read`;
    case 'blocker': return `${verdict.open} open blocker(s) hold it`;
    case 'failed': return failedReason(verdict.until);
    case 'stranger': return strangerReason(verdict.stranger);
    default: return `its ready labels do not count (${verdict.why})`;
  }
};

/**
 * Whether {@link sayVerdict} says anything of its own for a verdict: a
 * line in the log or a comment on the ticket. A path that logs its own line
 * for a ticket it did not start leaves these out.
 *
 * @param {Verdict} verdict
 */
export const saysOwn = (verdict) => verdict.verdict !== 'start' && (verdict.why === 'failed' || verdict.why === 'stranger' || verdict.why === 'outsider' || verdict.why === 'unstarted' || verdict.why === 'unlooked');

/**
 * Say a verdict where it calls for it: governor's one comment on the
 * ticket, and the log. A start, a closed or unready ticket, a blocker and
 * a date still to come say nothing here. An unreadable line gets its one
 * comment (`reportUnreadable`). A failed launch is logged at info. A
 * stranger's ticket is logged at info and, where a person readied it, gets
 * the `trust.task` refusal (`reportUntasked`). Ready labels no one with a
 * say added get the uncounted comment at warn (`reportUncounted`), a person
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
  if (verdict.verdict === 'start') return;
  switch (verdict.why) {
    case 'unreadable':
      await reportUnreadable({ reader, repo, issue, value: verdict.value, log, tell });
      return;
    case 'failed':
      log(event, { level: 'info', repo, issue, outcome: 'skipped', reason: failedReason(verdict.until) });
      return;
    case 'stranger':
      log(event, { level: 'info', repo, issue, outcome: 'skipped', reason: strangerReason(verdict.stranger) });
      await reportUntasked({ reader, stranger: verdict.stranger, what: 'readied', ready: rules.labels.ready, start: rules.start ?? START, event, log });
      return;
    case 'outsider':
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
