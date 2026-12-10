/**
 * Pickup's sweep: how often the bare schedule fire reads a served repo's
 * ready tickets. A ready label, and a close that leaves a ready ticket
 * unblocked (dispatch/unblocked.mjs), pick up at once, each on its own
 * fire; the sweep is what catches a ticket whose event was lost. A ready
 * label added to a ticket before the repo's next turn writes it to the
 * receiver's hook table waits for it too.
 *
 * A repo's config file may set the interval in whole hours (`pickup`,
 * dispatch/repo-config.mjs), one when unset. The bare fire sweeps a repo
 * once its interval has passed since that repo's last sweep
 * ({@link sweepDue}), and records the sweep in the state table under
 * `pickup#<repo>` (`dynamoState`, dispatch/turn.mjs). The clock's tick is the
 * stack's `ScheduleExpression`, which the file cannot see, so the turn
 * applies the floor: the first fire at or after the interval sweeps, and an
 * interval of one hourly tick or less sweeps at every fire. A missing record, for
 * a new repo or a lost item, means sweep now; a read that fails refuses the
 * repo's sweep for the turn.
 *
 * A sweep that leaves a ready ticket unstarted is not recorded, so the next
 * fire sweeps the repo again: a failed launch, the turn's clock, or the
 * stack's `DispatchCap` cutting it in favour of another repo's older tickets.
 * The cap limits load; it does not set how often a repo is swept.
 */

import { HOUR_MS } from './periodics.mjs';
import { startOf, taskOf } from './trust.mjs';
import { adminAdded, countedLabels } from './start.mjs';
import { authorHasSay } from '../scripts/lib/ready-work.mjs';
import { routedRunOf } from './repo-config.mjs';
import { carriedName } from './webhook/label-names.mjs';

/**
 * The interval, in whole hours, for a file that sets none: the clock's own
 * hourly tick, so such a repo is swept at every fire. The heartbeat checker
 * (checker/heartbeat-check.mjs) reads it through `sweepHoursOf`.
 */
export const SWEEP_HOURS = 1;

/**
 * How far short of its interval a repo's last sweep may be and the fire
 * still sweep it. The record holds the time its turn ran, which can lag its
 * fire while the fire waits on the lane behind other turns, so the next fire
 * on the clock can read the interval a little short. Without this, such a
 * repo would skip a whole tick. An interval of one tick needs none: the
 * clock fires once a tick, so it sweeps at every fire ({@link sweepDue}).
 */
export const SWEEP_SLACK_MS = 30 * 60 * 1000;

/**
 * How long a ticket whose launch started nothing is held from pickup. Its
 * ready labels go back on at once (`claimRemoves`, dispatch/launch-plan.mjs),
 * and a ready label queues a selection fire whoever added it
 * (dispatch/webhook/route.mjs), so without the hold that fire would launch
 * the ticket again straight away, and it would most likely fail the same
 * way. Past the hour the ticket is picked up as before.
 */
export const PICKUP_FAILED_HOLD_MS = HOUR_MS;

/**
 * The log event for a `byLabel` entry's label on a ready ticket that does
 * not count, since nobody in `trust.start` added it last, or, for an entry
 * whose environment is a bridge, the repo's owner did not: it matches no
 * entry. Logged at warn, never error, so a stranger cannot page the
 * operator (trust.md).
 */
export const PICKUP_ROUTE_UNCOUNTED = 'dispatch-pickup-route-uncounted';

/**
 * The log event for a ready ticket carrying the label of a `byLabel` entry
 * whose environment did not resolve this turn (`dropped`, set by
 * dispatch/repos.mjs). Its verdict holds it (`rowVerdict`,
 * dispatch/ticket-verdict.mjs): nothing starts for it, it is not claimed
 * and takes no place under the cap, so the next sweep tries again, and it
 * starts once the entry resolves. The entry itself pages through
 * `dispatch-config-invalid`, so this is warn.
 */
export const PICKUP_ROUTE_DROPPED = 'dispatch-pickup-route-dropped';

/** Why pickup skipped a ticket carrying a dropped entry's label. */
export const DROPPED_REASON = 'it carries the label of a pickup byLabel entry whose environment does not resolve, so nothing starts for it and it is not claimed: the next sweep tries again, and it starts on the entry\'s environment once the entry resolves';

/** The log event for a failed-launch record that could not be put. */
export const PICKUP_FAILED_UNRECORDED = 'dispatch-pickup-failed-unrecorded';

/**
 * @typedef {{
 *   sweep: (repo: string) => Promise<string | null>,
 *   recordSweep: (repo: string, at: string) => Promise<boolean>,
 *   failedLaunches: (repo: string) => Promise<Array<{ issue: number, until: string }>>,
 *   recordFailedLaunch: (repo: string, issue: number, until: string) => Promise<void>,
 * }} PickupState
 *   A repo's last sweep's time: read (null when there is none; a read that
 *   fails throws), and written unless a later one stands (false then).
 *   A repo's failed-launch records, `pickup-failed#<repo>` / `<issue>`, each
 *   with the time it holds its ticket until: read all at once, lapsed ones
 *   included until the table expires them (a read that fails throws), and
 *   put after a launch that started nothing, over any earlier one.
 */

/**
 * The repo's tickets whose failed-launch record still stands at `now`, each
 * with the time it holds until. A missing record holds nothing; a read that
 * fails throws, and is never read as no record.
 *
 * @param {Pick<PickupState, 'failedLaunches'>} state
 * @param {string} repo
 * @param {number} now
 * @returns {Promise<Map<number, string>>}
 */
export const failedLaunchesOf = async (state, repo, now) => new Map(
  (await state.failedLaunches(repo)).filter(({ until }) => Date.parse(until) > now).map(({ issue, until }) => [issue, until]),
);

/**
 * Why pickup skipped a ticket its failed-launch record holds.
 *
 * @param {string} until
 */
export const failedReason = (until) => `its last launch started nothing, so pickup holds it until ${until}, whoever put its ready labels back`;

/**
 * A repo's sweep interval, in whole hours.
 *
 * @param {{ pickup?: { sweepHours?: number } }} config
 */
export const sweepHoursOf = (config) => config.pickup?.sweepHours ?? SWEEP_HOURS;

/**
 * Whose tickets pickup may start in a repo: the `author_association`
 * values its file lists in `trust.task`, or `PICKUP_BY`
 * (dispatch/webhook/fire.mjs) where it lists none, narrowed to fit a
 * `trust.relay` the file sets (`taskOf`, dispatch/trust.mjs).
 *
 * @param {import('./trust.mjs').TrustConfig} config
 * @returns {readonly string[]}
 */
export const byOf = (config) => taskOf(config);

/**
 * Whether a repo whose last sweep was at `last` (null for none) is due a
 * sweep at `now`, on an interval of `hours`. An interval of the clock's own
 * hourly tick ({@link SWEEP_HOURS}) is due at every fire, however late the
 * last sweep's turn ran after its fire.
 *
 * @param {string | null} last
 * @param {number} hours
 * @param {number} now
 */
export const sweepDue = (last, hours, now) => last === null || hours <= SWEEP_HOURS || now - Date.parse(last) >= hours * HOUR_MS - SWEEP_SLACK_MS;

/**
 * What a ready ticket's session runs on, from pickup's `byLabel` entries
 * (`routedRunOf`, dispatch/repo-config.mjs), read at the claim, which every
 * path that picks a ticket up passes. Only the entries' labels the ticket
 * carries are judged, by who added each last. An entry whose environment
 * is a Remote Control bridge (`bridge`, set by dispatch/repos.mjs) counts
 * only where someone with `admin` on the repo added its label last
 * (`adminAdded`, dispatch/start.mjs) and `trust.start` holds them: a bridge
 * session runs on a person's own machine as its user. Governor reads an
 * adder's permission only for a bridge entry's label `trust.start` counted. Any other entry counts where
 * someone in `trust.start`, or governor's App, added it last
 * (`countedLabels`, dispatch/start.mjs). A label that does not count for
 * an entry matches no entry, and is logged at warn. A ticket carrying no
 * entry's label reads nothing, and gets null: its plan's run stands. Where
 * who added a label, or an adder's permission, could not be read or looked up, or no event names a
 * bridge entry's label yet on a ticket whose author has a say, `unread`
 * says why, and nothing starts for the ticket that turn.
 *
 * @param {{
 *   config: import('./repo-config.mjs').RepoConfig,
 *   reader: Parameters<typeof countedLabels>[0]['reader'] & { permissionOf?: (login: string) => Promise<string> },
 *   repo: string,
 *   ticket: { number: number, labels?: readonly string[] | undefined, author?: string, association?: string },
 *   log: (event: string, context?: Record<string, unknown>) => void,
 * }} args
 * @returns {Promise<{ run: ReturnType<typeof routedRunOf> | null } | { unread: string }>}
 */
export const pickupRun = async ({ config, reader, repo, ticket, log }) => {
  const entries = config.pickup?.byLabel ?? [];
  /** Each of `chosen`'s labels as the ticket carries it, once. @param {typeof entries} chosen */
  const carriedOf = (chosen) => [...new Set(chosen.flatMap((e) => e.labels.flatMap((l) => carriedName(ticket.labels ?? [], l) ?? [])))];
  const carried = carriedOf(entries);
  if (carried.length === 0) return { run: null };
  const bridged = carriedOf(entries.filter((e) => e.bridge === true));
  // The label events are read once, whichever rule reads them.
  /** @type {ReturnType<typeof reader.labelAdds> | undefined} */
  let adds;
  const once = { ...reader, labelAdds: (/** @type {number} */ n) => (adds ??= reader.labelAdds(n)) };
  /** @type {Awaited<ReturnType<typeof countedLabels>>} */
  let judged;
  /** @type {Awaited<ReturnType<typeof adminAdded>>} */
  let owned = { admitted: [], others: [], unnamed: [] };
  try {
    judged = await countedLabels({ reader: once, repo, ticket, labels: carried, start: startOf(config) });
  } catch (error) {
    return { unread: `who added ${carried.join(', ')} could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  if ('unread' in judged) return { unread: `who added ${judged.unread} could not be looked up` };
  // Only a bridge entry's label trust.start counted needs an admin: one it
  // refused matches no entry whoever added it, so its adder is not read.
  const startCounted = new Set(judged.counted.map((l) => l.toLowerCase()));
  const toAdmit = bridged.filter((l) => startCounted.has(l.toLowerCase()));
  if (toAdmit.length > 0) {
    let bridgeAdds;
    try {
      bridgeAdds = await once.labelAdds(ticket.number);
    } catch (error) {
      return { unread: `who added ${toAdmit.join(', ')} could not be read: ${error instanceof Error ? error.message : String(error)}` };
    }
    try {
      owned = await adminAdded({ repo, adds: bridgeAdds, labels: toAdmit, permissionOf: reader.permissionOf });
    } catch (error) {
      return { unread: `whether whoever added ${toAdmit.join(', ')} holds admin could not be read: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  // As `countedLabels` reads a lagging label: on a ticket whose author has
  // a say, a label no event names yet is most likely one whose event lags.
  if (owned.unnamed.length > 0 && authorHasSay(ticket)) return { unread: `no labeled event names ${owned.unnamed.join(', ')} yet` };
  const counted = new Set(judged.counted.map((l) => l.toLowerCase()));
  const byAdmin = new Set(owned.admitted.map((l) => l.toLowerCase()));
  // A bridge entry's label passes both rules: trust.start's, and an admin's.
  /** @param {(typeof entries)[number]} entry @param {string} label */
  const counts = (entry, label) => counted.has(label.toLowerCase()) && (entry.bridge !== true || byAdmin.has(label.toLowerCase()));
  const kept = entries.filter((e) => e.labels.some((l) => counts(e, l)));
  // A carried label matches no entry where no entry naming it counts it.
  const uncounted = carried.filter((label) => !entries.some((e) => e.labels.some((l) => l.toLowerCase() === label.toLowerCase() && counts(e, l))));
  if (uncounted.length > 0) {
    /** Who added each label last, where a rule refused it. @type {Map<string, string | null>} */
    const actors = new Map([...owned.others, ...owned.unnamed.map((label) => ({ label, actor: null })), ...judged.uncounted].map((u) => [u.label.toLowerCase(), u.actor]));
    log(PICKUP_ROUTE_UNCOUNTED, { level: 'warn', repo, issue: ticket.number, labels: uncounted, addedBy: uncounted.map((l) => actors.get(l.toLowerCase()) ?? null), reason: 'these labels match no byLabel entry: an entry\'s label counts where someone in trust.start, or governor\'s App, added it last, and an entry whose environment is a bridge only where someone with admin on the repo did and trust.start holds them, so the ticket starts on the settings of the entries that do count, or on pickup\'s own' });
  }
  return { run: kept.length === 0 ? null : routedRunOf({ ...config, pickup: { ...config.pickup, byLabel: kept } }, carried) };
};
