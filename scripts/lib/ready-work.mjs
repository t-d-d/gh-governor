/**
 * Which open issues are dispatchable right now, and in what order.
 *
 * The dispatcher task has no model in the loop before dispatch, so the
 * selection rule lives here, unit-tested.
 *
 * Pure by design: it takes issue rows and a blocker map and returns rows. The
 * fetching belongs to `scripts/lib/github-app.mjs` and the walk to
 * `scripts/lib/dispatch-router.mjs`, so the interesting part — what counts as
 * eligible — is testable without a network or a GitHub token.
 *
 * Every ambiguous case resolves toward dropping the ticket. Dispatching one
 * that was not eligible puts an agent on work that is claimed, blocked, or
 * needs a human; skipping an eligible one costs nothing, because the next
 * fire re-selects whatever is still open. The dispatcher claims each ticket
 * it launches (`workflow: under development`, dispatch/launch-plan.mjs), and
 * the drop of that label here is what keeps a claimed ticket from being
 * selected again.
 *
 * Unit-tested in `test/scripts/ready-work.test.ts`.
 */

import { carries, sameLabel } from '../../dispatch/webhook/label-names.mjs';
import { PICKUP_BY, SUMMONERS, lets, waitLine } from '../../dispatch/webhook/fire.mjs';

/**
 * @typedef {object} IssueRow
 * @property {number} number
 * @property {string} [title]
 * @property {string} [state]
 * @property {string[]} [labels] Label names, already flattened from the API's
 *   objects by the caller.
 * @property {string} [created_at] ISO 8601.
 * @property {number} [openBlockers] The issue's open blockers, from its
 *   dependency summary (`issue_dependencies_summary.blocked_by`), where the
 *   row carries one.
 * @property {number} [totalBlockers] Every blocker the summary counts, open
 *   or closed, seen or not (`issue_dependencies_summary.total_blocked_by`),
 *   where the row carries one.
 * @property {Wait} [wait] What the body's `Blocked until:` line says
 *   (`waitOf`), where it has one.
 * @property {string} [author] The login that opened it.
 * @property {string} [association] Its `author_association`, which
 *   `authorHasSay` reads.
 */

/**
 * What a ticket's `Blocked until:` line says: the date it waits for, as
 * `YYYY-MM-DD`, or the time, as `YYYY-MM-DDTHH:MMZ` with any seconds the
 * line gives (`waitEnd` reads either); the label every blocker must carry
 * (`carry`); or the value governor could not read as any of them.
 *
 * @typedef {{ until: string } | { carry: string } | { unreadable: string }} Wait
 */

/**
 * @typedef {object} BlockerRow
 * @property {number} number
 * @property {string} [state] `open` or `closed`.
 */

/**
 * A `blocked_by` row as a ticket's status reads it.
 *
 * @typedef {object} StatusBlocker
 * @property {number} [number]
 * @property {string} [state] `open` or `closed`.
 * @property {string | null} [reason] GitHub's `state_reason` for a closed one.
 * @property {readonly string[]} [labels] Its label names.
 * @property {string} [repo] Its repo, where GitHub names one.
 */

/**
 * The labels a repo marks a ticket ready with, claims it with, and keeps it
 * out with. A served repo's come from its config file
 * (dispatch/repo-config.mjs); no caller has a default.
 *
 * @typedef {{ ready: readonly string[], claim: string, exclude: readonly string[] }} Labels
 */

/** @typedef {'excluded' | 'claimed' | 'ready' | 'not-ready'} LabelState */

/**
 * What a ticket's labels say about picking it up, under its repo's label
 * rules: `excluded` when it carries any excluded label, else `claimed` when
 * it carries the claim, else `ready` when it carries every ready label, else
 * `not-ready`. Only `ready` may be picked up.
 *
 * The selection (`selectReadyWork`), the claim's second read
 * (dispatch/launch-plan.mjs) and the unblocked row (`ticketRow`,
 * dispatch/unblocked.mjs) read it through `ticketStatus`, so a rule added
 * here holds in all three. Copies of it drifted once: the selection learned the excluded
 * labels and the claim did not, so a ticket labelled to keep out between
 * the plan and its launch was claimed anyway.
 *
 * The claim is checked whatever the ready labels say: a claim swaps the
 * ready label for the claim, but a worker that only adds leaves both, and
 * the ready label alone would dispatch it again.
 *
 * Labels match in any case, as GitHub matches them: a repo whose
 * `exclude` says `Type: PRD` keeps out a ticket labelled `type: prd`.
 *
 * @param {readonly string[] | undefined} on The ticket's label names. None
 *   read is the same answer as none.
 * @param {Labels} labels
 * @returns {LabelState}
 */
export const labelRow = (on, labels) => {
  const has = (/** @type {string} */ label) => carries(on, label);
  if (labels.exclude.some(has)) return 'excluded';
  if (has(labels.claim)) return 'claimed';
  if (labels.ready.every(has)) return 'ready';
  return 'not-ready';
};

/**
 * Whether any linked blocker is still open.
 *
 * `gh-deps list-blockers` returns every blocker ever linked, closed ones
 * included, so "has blockers" is not "is blocked". Reading it that way would
 * strand a ticket for good the moment anything was ever linked to it — the
 * kind of filter that looks like it is working because it only ever removes
 * rows. No rows means nothing was fetched for that issue, which is the
 * same answer as no blockers: not blocked.
 *
 * @param {ReadonlyArray<{ state?: string }> | undefined} rows
 */
const hasOpenBlocker = (rows) => (rows ?? []).some((b) => b.state === 'open');

/**
 * Whether an issue has an open blocker by its dependency summary, or, for a
 * row with no summary, by its `blocked_by` rows (`hasOpenBlocker`).
 *
 * GitHub leaves a blocker the caller cannot see, one in a repo the App is
 * not installed on, out of the rows and still answers 200. The summary
 * counts every blocker, seen or not, so where a row has one it decides.
 *
 * @param {{ openBlockers?: number }} issue
 * @param {ReadonlyArray<{ state?: string }> | undefined} rows Its `blocked_by` rows,
 *   if read. None read is the same answer as none: not blocked.
 */
export const isBlocked = (issue, rows) =>
  issue.openBlockers === undefined ? hasOpenBlocker(rows) : issue.openBlockers > 0;

/** A line's time of day: `HH:MM` or `HH:MM:SS`, with a `Z` after it or none. */
const TIME_OF_DAY = /^(\d{2}:\d{2}(?::\d{2})?)Z?$/;

/** A word that starts as a time of day does: digits, then a colon, or `am` or `pm`. */
const TIME_LIKE = /^\d{1,2}(?::|[ap]m\b)/i;

/** A wait's `until`: a date, or a date and a time with its `Z`. */
const UNTIL = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?Z)?$/;

/**
 * When a wait on `until` ends, in epoch ms: 00:00 UTC on a date, or the time
 * itself. NaN for anything else: a date the calendar does not hold, an hour
 * past 23, or a value `waitOf` does not write.
 *
 * @param {string} until `YYYY-MM-DD`, `YYYY-MM-DDTHH:MMZ` or `YYYY-MM-DDTHH:MM:SSZ`.
 */
export const waitEnd = (until) => {
  const parts = UNTIL.exec(until);
  if (parts === null) return NaN;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = parts.slice(1).map((part) => Number(part ?? 0));
  const at = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  // A part past its range rolls into the next, so the date reads back changed.
  const same = at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day
    && at.getUTCHours() === hour && at.getUTCMinutes() === minute && at.getUTCSeconds() === second;
  return same ? at.getTime() : NaN;
};

/** A line that waits for a label on the blockers: `blockers carry`, then the label. */
const CARRY = /^blockers\s+carry(?:\s+(.*))?$/i;

/**
 * What a ticket's body says about waiting, as `{ wait }`, or `{}` where it
 * has no `Blocked until:` line. A value of `blockers carry <label>` waits
 * for the label on every blocker the ticket's `blocked by` links name
 * (`carryOf`): the label is the rest of the line, trimmed, and a line that
 * ends after `blockers carry` is unreadable. Only the body's first non-empty line counts,
 * so a body that quotes the line further down holds nothing. The value is a
 * date, `YYYY-MM-DD`, that exists on the calendar, and may go on to a time
 * of day in UTC, past a space or a `T`: `HH:MM` or `HH:MM:SS` on the
 * 24-hour clock, with a `Z` after it or none. Text after the date or the
 * time, past a space, is a reason and is ignored. Any other value is
 * unreadable, a number of days after an issue closes included, which holds
 * the ticket too (`isWaiting`): a line a person wrote must never be
 * silently ignored. A word after the date that starts as a time does, with
 * digits and then a colon, `am` or `pm`, and is no time governor reads, such
 * as `9:00`, `2pm` or `14:00+11:00`, is unreadable too: read as a reason, it
 * would end the wait at 00:00, sooner than the line says.
 *
 * @param {string | null | undefined} body
 * @returns {{ wait?: Wait }}
 */
export const waitOf = (body) => {
  // The line is found as the receiver finds it (dispatch/webhook/fire.mjs).
  const value = waitLine(body);
  if (value === null) return {};
  const carry = CARRY.exec(value);
  if (carry !== null) {
    const label = (carry[1] ?? '').trim();
    return { wait: label === '' ? { unreadable: value } : { carry: label } };
  }
  const [first = '', second = ''] = value.split(/\s+/, 2);
  const joined = /^(\d{4}-\d{2}-\d{2})T(.*)$/.exec(first);
  // A time is the date's own word past a `T`, or the next word where that starts as a time does.
  const date = joined?.[1] ?? first;
  const time = joined === null ? (TIME_LIKE.test(second) ? second : undefined) : joined[2] ?? '';
  const clock = time === undefined ? '' : TIME_OF_DAY.exec(time)?.[1];
  const until = clock === undefined ? '' : clock === '' ? date : `${date}T${clock}Z`;
  if (!Number.isNaN(waitEnd(until))) return { wait: { until } };
  return { wait: { unreadable: value } };
};

/**
 * The value of a ticket's `Blocked until:` line where governor could not
 * read it as a date, or undefined for a readable line or none.
 *
 * @param {{ wait?: Wait }} issue
 * @returns {string | undefined}
 */
export const unreadableOf = ({ wait }) => (wait !== undefined && 'unreadable' in wait ? wait.unreadable : undefined);

/**
 * Whether a ticket's own `Blocked until:` line holds it at `now`: a date or
 * a time still to come, whose wait ends at 00:00 UTC on the date or at the
 * time (`waitEnd`), or a line governor could not read. A row with no line is not held.
 * A line that waits for a label on the blockers is judged by its blockers
 * (`carryOf`), not by the clock, so it reads as holding here.
 *
 * Like `labelRow` and `isBlocked`, every readiness path asks this through
 * `ticketStatus`, which reads it only where `waitHolds` says the labels let
 * the line hold. The wait label's pass (dispatch/waits.mjs) also calls it
 * on a line alone, to ask whether its date has passed. It holds in every served
 * repo, whatever its config file says.
 *
 * @param {{ wait?: Wait }} issue
 * @param {number} now Epoch ms.
 */
export const isWaiting = ({ wait }, now) => {
  if (wait === undefined) return false;
  if (!('until' in wait)) return true;
  return now < waitEnd(wait.until);
};

/**
 * What a `Blocked until: blockers carry <label>` line says of a ticket's
 * blockers: the label, and, from its `blocked_by` rows, each blocker that
 * holds it. A blocker holds it while it is open (`open`), or closed as
 * completed without the label in any case, as GitHub matches labels
 * (`lacking`). A close GitHub gives no reason for reads as completed; one
 * closed as not planned or as a duplicate needs no label. One the rows
 * leave out, in a repo the App is not installed on, holds it too: the
 * summary's `total_blocked_by` (`totalBlockers`) counts more blockers than
 * the rows hold (`hidden`). With no summary (`uncounted`) and no rows,
 * governor cannot tell no blocker from one it cannot see (`unseen`), and
 * that holds it. `none`: the summary counts no blocker at all, so the line holds
 * nothing. Rows not read (`unread`) cannot say, and hold it. Undefined for
 * a ticket whose line is not this one.
 *
 * @template {StatusBlocker} B
 * @param {{ wait?: Wait | undefined, totalBlockers?: number | undefined }} ticket
 * @param {ReadonlyArray<B> | undefined} rows Its `blocked_by` rows, if read.
 * @returns {{ label: string, unread: true } | { label: string, unread?: undefined, open: B[], lacking: B[], hidden: number, uncounted: boolean, unseen: boolean, none: boolean } | undefined}
 */
export const carryOf = ({ wait, totalBlockers }, rows) => {
  if (wait === undefined || !('carry' in wait)) return undefined;
  const label = wait.carry;
  if (rows === undefined) return { label, unread: true };
  const open = rows.filter((b) => b.state === 'open');
  const lacking = rows.filter((b) => b.state !== 'open' && (b.reason ?? 'completed') === 'completed' && !carries(b.labels, label));
  const uncounted = totalBlockers === undefined;
  const hidden = Math.max(0, (totalBlockers ?? rows.length) - rows.length);
  return { label, open, lacking, hidden, uncounted, unseen: uncounted && rows.length === 0, none: !uncounted && rows.length === 0 && hidden === 0 };
};

/**
 * Whether what `carryOf` says holds the ticket.
 *
 * @param {ReturnType<typeof carryOf<StatusBlocker>>} carry
 */
export const carryHolds = (carry) => carry !== undefined
  && (carry.unread === true || carry.open.length > 0 || carry.lacking.length > 0 || carry.hidden > 0 || carry.unseen);

/**
 * Whether a ticket's own `Blocked until:` line can hold it, by its labels:
 * only where they read ready or not ready. A claimed ticket is someone's
 * work, whose session is already running and still hears its blocker
 * close, and an excluded one is never picked up, so the line holds neither
 * and an unreadable one gets no comment on them.
 *
 * @param {readonly string[] | undefined} on The ticket's label names.
 * @param {Labels} labels
 */
export const waitHolds = (on, labels) => {
  const row = labelRow(on, labels);
  return row === 'ready' || row === 'not-ready';
};

/**
 * What keeps an open ticket from starting: an open blocker (`isBlocked`),
 * its own `Blocked until:` line (`isWaiting`), a line governor could not
 * read (`unreadableOf`), or a line whose label a blocker lacks (`carry`,
 * `carryOf`). A line or an unreadable line holds only where the labels
 * read ready or not ready, as `waitHolds` says.
 *
 * @typedef {'blocker' | 'line' | 'unreadable' | 'carry'} Hold
 */

/**
 * @typedef {{ open: false } | { open: true, labels: LabelState, holds: readonly Hold[] }} TicketStatus
 */

/**
 * The ticket fields its status reads. A row with no state read is open, as
 * the selection reads it.
 *
 * @typedef {{ state?: string, labels?: readonly string[], openBlockers?: number, totalBlockers?: number, wait?: Wait }} StatusRow
 */

/**
 * Everything that decides whether a ticket may start, read once: whether it
 * is open, what its labels say (`labelRow`), and what holds it, the blocker
 * first.
 *
 * @param {StatusRow} ticket
 * @param {{ labels: Labels, now: number, blockers?: ReadonlyArray<StatusBlocker> | undefined }} rules
 *   `blockers`: the ticket's `blocked_by` rows, read where it carries no
 *   dependency summary (`isBlocked`), or where its line waits for a label
 *   on them (`carryOf`). A line of that kind with no rows read holds it.
 * @returns {TicketStatus}
 */
export const ticketStatus = (ticket, { labels, now, blockers }) => {
  if ((ticket.state ?? 'open') !== 'open') return { open: false };
  /** @type {Hold[]} */
  const holds = [];
  if (isBlocked(ticket, blockers)) holds.push('blocker');
  if (waitHolds(ticket.labels, labels)) {
    const carry = carryOf(ticket, blockers);
    if (unreadableOf(ticket) !== undefined) holds.push('unreadable');
    else if (carry !== undefined) {
      if (carryHolds(carry)) holds.push('carry');
    } else if (isWaiting(ticket, now)) holds.push('line');
  }
  return { open: true, labels: labelRow(ticket.labels, labels), holds };
};

/**
 * Pickup may start the ticket: open, ready, and nothing holds it.
 * `selectReadyWork` asks this. The paths that start a ticket take their
 * verdict from dispatch/ticket-verdict.mjs, which reads `ticketStatus`.
 *
 * @param {TicketStatus} status
 */
export const mayPickUp = (status) => status.open && status.labels === 'ready' && status.holds.length === 0;

/**
 * Whether a ticket's author has a say in its repo: their association is one
 * of `SUMMONERS` (dispatch/webhook/fire.mjs), the set that decides who may
 * summon governor. An association not read is no say.
 *
 * @param {{ association?: string }} ticket
 */
export const authorHasSay = (ticket) => SUMMONERS.has(String(ticket.association ?? 'NONE'));

/**
 * Whether pickup may start a ticket by who opened it: `by`, the repo's
 * `trust.task` (`byOf`, dispatch/pickup.mjs), `PICKUP_BY` where unset, lets
 * its author in (`lets`): a bot by its login, anyone else by association,
 * `NONE` where none was read. The verdict (`rowVerdict`, dispatch/ticket-verdict.mjs) asks
 * this, before it reads any label event.
 *
 * @param {{ author?: string, association?: string }} ticket
 * @param {readonly string[]} [by]
 */
export const authorPicked = (ticket, by = PICKUP_BY) => lets(by, { ...(ticket.author === undefined ? {} : { author: ticket.author }), ...(ticket.association === undefined ? {} : { association: ticket.association }) });

/**
 * One label addition, from the ticket's events: the label, the login that
 * added it, whether that login is a bot's, and whether governor's own App
 * added it (`postedByApp`, dispatch/webhook/review-comment.mjs).
 *
 * @typedef {{ label: string, actor: string, bot?: boolean, ours?: boolean }} LabelAdd
 */

/**
 * Whether a label add was a bot's: GitHub says so, or the login is one
 * GitHub gives only to a bot, for a row whose type was not read.
 *
 * @param {LabelAdd} add
 */
export const botAdd = (add) => add.bot === true || /\[bot\]$/i.test(add.actor);

/**
 * Whether a ticket's `labeled` events are read to judge its ready labels
 * ({@link startRefused}): always where the repo's `trust.start` leaves out
 * any of the authors with a say, and otherwise only where the ticket's
 * author has none ({@link authorHasSay}). At the default `start`, someone
 * without triage access can add a label only through an issue template, so
 * on a ticket whose author has a say every person who could add one is in
 * `start`.
 *
 * @param {{ association?: string }} ticket
 * @param {readonly string[]} start The repo's `trust.start`.
 */
export const readsAdders = (ticket, start) => !authorHasSay(ticket) || [...SUMMONERS].some((a) => !start.includes(a));

/**
 * Why a ready label does not count: its latest add was the outside author's
 * own (`template`: an issue template adds its labels this way), a bot's
 * (`bot`), named by no event (`unknown`), a person's `trust.start` leaves out
 * (`outside`), or a person's governor could not look up (`unread`).
 *
 * @typedef {'template' | 'bot' | 'unknown' | 'outside' | 'unread'} Unstarted
 * @typedef {{ label: string, actor: string | null, bot: boolean, why: Unstarted, kind?: string }} Refused
 *   `kind`: what the adder counts as, for `outside`.
 */

/**
 * The ready labels on a ticket whose latest add was by no one in the repo's
 * `trust.start`, nor by governor's own App, which puts back only the ready
 * labels a failed launch took off. Anyone may open an issue on a public
 * repo, and an issue template's `labels:` field adds its labels whoever
 * opens it. A labelling workflow (`github-actions[bot]`) or another App acts
 * on rules, not on someone reading the ticket, and `start` never holds a
 * bot. A label no `labeled` event names does not count either: who added it
 * is unknown, and the events can lag the label.
 *
 * The author is judged by the association on the issue. Anyone else is
 * judged by `kindOf`, which looks them up and answers null where the
 * lookup failed. Without `kindOf`, at the default `start`, anyone else is
 * in it, since only someone with triage access can add a label but through
 * a template, as before `trust.start` existed, and the events are read then
 * only for a ticket whose author has no say ({@link readsAdders}).
 *
 * @param {{ author?: string, association?: string }} ticket
 * @param {ReadonlyArray<LabelAdd>} adds The ticket's `labeled` events,
 *   oldest first.
 * @param {readonly string[]} ready The repo's ready labels.
 * @param {readonly string[]} start The repo's `trust.start`.
 * @param {(login: string) => string | null} [kindOf] What a login other
 *   than the author's counts as, null where it could not be looked up.
 * @returns {Refused[]}
 */
export const startRefused = (ticket, adds, ready, start, kindOf) => {
  const author = String(ticket.author ?? '').toLowerCase();
  const association = String(ticket.association ?? 'NONE');
  const say = authorHasSay(ticket);
  /** @type {Refused[]} */
  const refused = [];
  for (const label of ready) {
    const last = adds.filter((a) => sameLabel(a.label, label)).at(-1);
    if (last === undefined) {
      refused.push({ label, actor: null, bot: false, why: 'unknown' });
      continue;
    }
    if (last.ours === true) continue;
    const actor = last.actor;
    if (botAdd(last)) {
      refused.push({ label, actor, bot: true, why: 'bot' });
      continue;
    }
    const own = author !== '' && actor.toLowerCase() === author;
    if (own || (author === '' && !say)) {
      // Who opened it is unknown: on a stranger's ticket, the label is
      // taken for their own.
      if (own && start.includes(association)) continue;
      refused.push({ label, actor, bot: false, why: say ? 'outside' : 'template', ...(say ? { kind: association } : {}) });
      continue;
    }
    if (kindOf === undefined) continue;
    const kind = kindOf(actor);
    if (kind === null) refused.push({ label, actor, bot: false, why: 'unread' });
    else if (!start.includes(kind)) refused.push({ label, actor, bot: false, why: 'outside', kind });
  }
  return refused;
};

/**
 * The ready labels that do not count on a ticket at the default
 * `trust.start` ({@link startRefused}): none where its author has a say.
 *
 * @param {{ author?: string, association?: string }} ticket
 * @param {ReadonlyArray<LabelAdd>} adds The ticket's `labeled` events,
 *   oldest first.
 * @param {readonly string[]} ready The repo's ready labels.
 * @returns {string[]}
 */
export const uncountedReady = (ticket, adds, ready) =>
  (authorHasSay(ticket) ? [] : startRefused(ticket, adds, ready, [...SUMMONERS]).map((r) => r.label));

/**
 * Who added each of `labels` last, from a ticket's `labeled` events, for
 * the log and the ticket's comment: the login, or null where no event
 * names the label, and whether it was a bot.
 *
 * @param {ReadonlyArray<LabelAdd>} adds Oldest first.
 * @param {readonly string[]} labels
 * @returns {Array<{ label: string, actor: string | null, bot: boolean }>}
 */
export const addedBy = (adds, labels) => labels.map((label) => {
  const last = adds.filter((a) => sameLabel(a.label, label)).at(-1);
  return { label, actor: last?.actor ?? null, bot: last !== undefined && botAdd(last) };
});

/**
 * Whether the selection takes a ticket: pickup may start it
 * (`mayPickUp`), by its status read with its `blocked_by` rows where the
 * map has them. `state` is defensive: the caller queries open issues, but a
 * stale page or a hand-assembled list should not be able to put a closed
 * ticket in front of an agent, and a closed one has no status to start.
 *
 * @param {IssueRow} issue
 * @param {Map<number, BlockerRow[]>} blockers
 * @param {Labels} labels
 * @param {number} now
 */
const isEligible = (issue, blockers, labels, now) =>
  mayPickUp(ticketStatus(issue, { labels, now, blockers: blockers.get(issue.number) }));

/**
 * Sort key: oldest first, then number.
 *
 * No label ranks a ticket. The order matters only when more tickets are
 * eligible than the cap allows, in the sweep whose queue spans every served
 * repo, and a label scheme is one repo's, so it cannot rank that queue.
 *
 * The number is the final tiebreak so the order is total. Two issues filed in
 * the same second would otherwise sort by whatever order the API paged them
 * in, which makes a dry run disagree with the dispatch that follows it.
 *
 * @param {IssueRow} a @param {IssueRow} b
 */
export const byAge = (a, b) => {
  const age = Date.parse(a.created_at ?? '') - Date.parse(b.created_at ?? '');
  if (Number.isFinite(age) && age !== 0) return age;
  return a.number - b.number;
};

/**
 * The issues to dispatch, in dispatch order.
 *
 * The cap is applied last, after the ordering, so raising it only ever adds
 * work to the tail. Capping before the sort would let an arbitrary page order
 * decide which ticket a cap of 1 picks.
 *
 * @param {IssueRow[]} issues
 * @param {object} options
 * @param {number} [options.cap] Maximum to return. Defaults to 1; 0 selects
 *   nothing.
 * @param {Map<number, BlockerRow[]>} [options.blockers]
 * @param {Labels} options.labels The repo's ready, claim and excluded labels.
 * @param {number} [options.now] Epoch ms, which a ticket's `Blocked until:`
 *   date is judged against. Defaults to the clock.
 * @returns {IssueRow[]}
 */
export const selectReadyWork = (
  issues,
  { cap = 1, blockers = new Map(), labels, now = Date.now() },
) =>
  issues
    .filter((issue) => isEligible(issue, blockers, labels, now))
    .sort(byAge)
    .slice(0, Math.max(0, cap));
