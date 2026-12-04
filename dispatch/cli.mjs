/**
 * The dispatcher task's entrypoint. A task is the fire lane's one reader:
 * it takes each fire off governor-fires.fifo and runs it as its own turn
 * (dispatch/lane.mjs), until the lane stays empty, then exits. A task
 * started with an event in DISPATCH_EVENT (a probe, by scripts/run-turn.mjs)
 * runs that one turn and exits with its code.
 *
 * Each turn is dispatch/turn.mjs's `run` with the real dependencies, and
 * what this file adds is the edge: the result logged as one JSON line, an
 * exit code the probe reads, and a deadline on each turn. A Fargate task
 * has no timeout of its own; a launcher that hangs would otherwise hold the
 * task, and the lane behind it, at a few cents an hour.
 *
 * The one line the stack alarms on is `dispatch-failed`: the metric filter
 * counts it, whether the turn threw, proved nothing, started nothing it was
 * asked to start, or ran out of time. A message an archived session
 * refused, with no fallback tried and no event the receiver queued it for,
 * still exits 1 for the by-hand caller, but logs `dispatch-result`: the dispatcher reached
 * the session, and nothing about it needs an operator. Any other fault in
 * the same turn, such as an unread repo, still logs `dispatch-failed`.
 */

import { isCliEntry } from '../scripts/lib/cli-entry.mjs';
import { SQSClient } from '@aws-sdk/client-sqs';
import { work, sqsLane } from './lane.mjs';
import { CLAIM_STRANDED, clearTurnState, realDeps, run, ticketOf } from './turn.mjs';
import { taskMemory } from './task-memory.mjs';
import { SESSION_UNRECORDED, unrecordedLine } from './launcher.mjs';
import { errorText } from './webhook/error-text.mjs';
import { FIRE_VARIABLE } from './webhook/fire.mjs';

/**
 * Two sessions at four minutes each, the reads around them, and the image
 * pull; a workflow turn's send window and one delivery's budget after it
 * (dispatch/turn.mjs) are the longest of these.
 */
export const DEADLINE_MS = 18 * 60 * 1000;

/**
 * What the process exits with, 0 when:
 * - a probe: it proved the runtime;
 * - a message: the session took it; or, refusing, its fallback started,
 *   and for a takeover the PR body's link now names it; or the session the
 *   PR body names now took it; or the PR had closed so nothing started; or
 *   a session gone since refused a message about an event on an issue or
 *   PR the receiver queued it for, with no fallback (`archived` and
 *   `event`); or the push was the session's own;
 * - a workflow, job or branch run: no send faulted (taken, or refused by a
 *   gone session), every fallback or triage session started, and every
 *   ticket label was read and added;
 * - a review: every PR came to an outcome (a merge GitHub refused, an
 *   answer outside the checklist or a failed read is a fault; a run the
 *   login's session limit refused is not);
 * - an issue review: every review that ran posted its comment (a failed
 *   run, an answer outside the schema or a refused comment is a fault; a
 *   run the login's session limit refused is not);
 * - a conflicts check: every PR was checked;
 * - an unblocked fire for a claimed ticket: its session took the message,
 *   or is gone; for a not-ready ticket's owner, the same, unless the spec
 *   session that replaced a gone owner started nothing;
 * - a fire: not every launch failed, and every served repo's config file
 *   was read; a summons sent to the live session that owns its PR, that
 *   the send did not fault, nor the lookup for that session fail. A fire with nothing
 *   to start is a success, as the heartbeat rule says;
 * - a turn its repo's config file refused: not served, or a switch turned
 *   off, is as designed;
 * - a periodics fire: every periodic's record and window was read, and no
 *   launch of a periodic it brought due failed.
 * In any kind, every governor heartbeat block the turn changed was read and
 * written (`heartbeatUnwritten`), and no repo's part of the turn failed
 * (`unread`), refusal or not.
 *
 * @param {{ kind: string, ok?: boolean, answered?: boolean | null, archived?: boolean, event?: string, skipped?: string | null, relinked?: boolean | null, detail?: string, dispatched?: Array<{ outcome: string }>, sessionUrl?: string | null, error?: string | null, fallback?: { outcome: string, sessionUrl: string | null } | null, deliveries?: Array<{ ok: boolean, refused: boolean, capped?: boolean, fallback: { outcome: string } | null }>, triage?: { outcome: string } | null, labels?: { failed: unknown[] } | null, cursor?: { moved: boolean } | { held: number } | { error: string } | null, reviews?: Array<{ outcome: string, loop?: { error?: string }, untold?: string }>, checks?: Array<{ outcome: string }>, loginStored?: boolean, refusal?: string, unread?: unknown[], heartbeatUnwritten?: unknown[], messaged?: { ok: boolean, refused?: boolean, capped?: boolean, skipped?: string | null, fallback?: { outcome: string } | null } | null, offered?: { ok: boolean, refused: boolean, capped?: boolean, fallback: { outcome: string } | null }, took?: { ok: boolean, refused: boolean, capped?: boolean, fallback: { outcome: string } | null }, nudged?: Array<{ ok: boolean, refused: boolean, capped?: boolean, fallback: { outcome: string } | null }>, capped?: boolean }} result
 * @returns {0 | 1}
 */
export const exitCodeFor = (result) => {
  if (result.kind === 'probe') return result.ok ? 0 : 1;
  // A heartbeat line the turn could not write goes stale, whatever the turn's own work.
  if ((result.heartbeatUnwritten?.length ?? 0) > 0) return 1;
  // A repo whose part of the turn failed, its config file or its hook table
  // write, fails the turn of any kind, refused or not.
  if ((result.unread?.length ?? 0) > 0) return 1;
  if (typeof result.refusal === 'string') return 0;
  /**
   * A send's fault: the CLI never answered, answered anything but the
   * session gone, or its fallback started nothing. A send held at the
   * ceiling is none: its first logs `dispatch-message-capped`, which pages
   * once, and a failed turn would page again for each held send.
   *
   * @param {{ ok: boolean, refused?: boolean, capped?: boolean, fallback?: { outcome: string } | null }} d
   */
  const faultedSend = (d) => !d.ok && d.capped !== true && (!d.refused || d.fallback?.outcome === 'failed');
  // A refusal with no fallback is a gone session, which owes a deploy check
  // nothing and waits on no branch run.
  if (result.kind === 'workflow' || result.kind === 'job' || result.kind === 'branch-run') {
    const faulted = (result.deliveries ?? []).some(faultedSend)
      || result.triage?.outcome === 'failed'
      || (result.labels?.failed.length ?? 0) > 0
      || (result.cursor != null && 'error' in result.cursor);
    return faulted ? 1 : 0;
  }
  if (result.kind === 'review' || result.kind === 'issueReview' || result.kind === 'conflicts') {
    const outcomes = result.kind === 'conflicts' ? result.checks ?? [] : result.reviews ?? [];
    // A loop guard's comment that did not post leaves the review standing,
    // and the operator is told. So does a PR review's message to the PR's
    // owner that could not be queued: its comment stands, and nobody heard it.
    return outcomes.some((r) => r.outcome === 'failed' || /** @type {{ loop?: { error?: string } }} */ (r).loop?.error !== undefined || /** @type {{ untold?: string }} */ (r).untold !== undefined) ? 1 : 0;
  }
  // A hook fire sent into its open session: the send is the turn.
  if (result.kind === 'hook' && result.messaged != null) return result.messaged.ok || result.messaged.capped === true ? 0 : 1;
  // An unblocked fire's message to a claimed ticket's session, or to a
  // not-ready ticket's owner: a gone session is told enough, unless the spec
  // session in its place started nothing.
  if (result.kind === 'unblocked' && result.messaged != null) return faultedSend(result.messaged) ? 1 : 0;
  // A ticket fire's messages to a claimed ticket's spec owner and builders:
  // the planner hands back a send that faulted where one did, so the turn
  // fails on it, and a gone session is told enough.
  if (result.kind === 'ticket' && result.messaged != null) return faultedSend(result.messaged) ? 1 : 0;
  // The offer of an ownerless issue to the session that commented on it: a
  // send that faulted fails the turn, and a gone session is told enough.
  if (result.kind === 'offer') return result.messaged != null && faultedSend(result.messaged) ? 1 : 0;
  // A PR body edit that moved its session link: the owner's notice or the
  // editor's correction that faulted fails the turn, and a gone session is
  // told enough.
  if (result.kind === 'prEdit') return result.messaged != null && faultedSend(result.messaged) ? 1 : 0;
  // A session's unsigned post no role hears: a nudge that faulted fails the
  // turn, and a gone session is told enough.
  if (result.kind === 'author') return result.messaged != null && faultedSend(result.messaged) ? 1 : 0;
  // A summons sent to the live session that owns its PR: a send that
  // faulted, or a lookup that failed, fails the turn, as a message's does.
  // No live owner is no fault: the summons was judged as before.
  if (result.kind === 'dispatch' && result.messaged != null && result.messaged.skipped == null && faultedSend(result.messaged)) return 1;
  if (result.kind === 'message') {
    // A takeover's session whose link the PR body did not take: the body
    // still names the archived owner, so the operator is told.
    if (result.relinked === false) return 1;
    // The offer that followed an issue owner's refusal faulted.
    if (result.offered !== undefined && faultedSend(result.offered)) return 1;
    // The take's confirmation or the correction that followed a body edit faulted.
    if (result.took !== undefined && faultedSend(result.took)) return 1;
    // A nudge to the author of an unsigned post, or to a candidate, faulted.
    if ((result.nudged ?? []).some((n) => faultedSend(n))) return 1;
    // A refusal of a message about an event, with no fallback: the session
    // is gone, and owed nothing.
    return result.ok || result.capped === true || result.skipped != null || (result.archived === true && result.event != null)
      || (result.fallback != null && result.fallback.outcome !== 'failed') ? 0 : 1;
  }
  const dispatched = result.dispatched ?? [];
  // A periodics fire's launches are one repo's, and a failed one holds the
  // rest: it fails the turn even after another started.
  if (result.kind === 'periodics') return dispatched.some((d) => d.outcome === 'failed') ? 1 : 0;
  return dispatched.length > 0 && dispatched.every((d) => d.outcome === 'failed') ? 1 : 0;
};

/**
 * @typedef {{
 *   env: Record<string, string | undefined>,
 *   run: typeof run,
 *   deps: () => ReturnType<typeof realDeps>,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 *   exit: (code: number) => void,
 *   schedule: (fn: () => void, ms: number) => unknown,
 *   cancel: (handle: unknown) => void,
 *   lane: () => Omit<import('./lane.mjs').Deps, 'turn' | 'log'>,
 * }} Args
 */

/**
 * One turn under its own deadline. The result line carries `tag`: in the
 * lane, the fire's message id and the turn's exit code, so the by-hand
 * script finds its turn by its message (scripts/run-turn.mjs).
 *
 * @param {() => unknown} eventOf The event, read inside the turn so a refusal is the turn's failure.
 * @param {(code: number) => Record<string, unknown>} tag
 * @param {Args} args
 * @returns {Promise<0 | 1>}
 */
const oneTurn = async (eventOf, tag, { run: turn, deps, log, exit, schedule, cancel }) => {
  // The tickets the turn claimed that no marker names a session for yet.
  // The deadline unwinds nothing, so it logs them itself.
  /** Each `owner/name#number`. @type {Set<string>} */
  const claims = new Set();
  // The session records the turn is still writing. One the deadline or a
  // throw cuts off may never land, so it is logged as unrecorded here.
  /** @type {Set<import('./launcher.mjs').PendingRecord>} */
  const unrecorded = new Set();
  // The error the turn threw, told before it waits for its records. A
  // record write that hangs holds the throw past the deadline, which logs it.
  /** @type {{ error: unknown } | null} */
  let thrown = null;
  // The deadline ends the task, not just the turn: a launcher that hangs
  // cannot be unwound, and a second turn beside it would share its login.
  // A fire behind it was never received, so it waits on the lane for the
  // task the stop event starts.
  const deadline = schedule(() => {
    for (const key of claims) log(CLAIM_STRANDED, { ...ticketOf(key), reason: `claimed, and the deadline (${DEADLINE_MS} ms) ended the turn before a dispatch marker named its session` });
    for (const pending of unrecorded) log(SESSION_UNRECORDED, unrecordedLine(pending, `the deadline (${DEADLINE_MS} ms) ended the turn while its record was being written, so it may not have landed`));
    log('dispatch-failed', { reason: 'deadline', deadlineMs: DEADLINE_MS, ...(thrown === null ? {} : { error: errorText(thrown.error) }), ...tag(1) });
    exit(1);
  }, DEADLINE_MS);
  /** @type {ReturnType<typeof realDeps> | null} */
  let built = null;
  try {
    built = deps();
    const result = await turn(eventOf(), { ...built, claims, unrecorded, threw: (error) => { thrown = { error }; } });
    const code = exitCodeFor(result);
    // A message into an archived session exits 1 for its caller, but the
    // dispatcher did not fail: the send counts as taken for the alarm, so
    // any other fault in the turn still fails it.
    const archived = 'archived' in result && result.archived === true;
    const failed = code === 1 && (!archived || exitCodeFor({ ...result, ok: true }) === 1);
    log(failed ? 'dispatch-failed' : 'dispatch-result', { ...result, ...tag(code) });
    return code;
  } catch (error) {
    // The turn waits for its records before it throws, so none should be
    // left; one that is may be cut off when the task exits, so it is logged
    // as at the deadline.
    for (const pending of unrecorded) log(SESSION_UNRECORDED, unrecordedLine(pending, 'the turn threw while its record was being written, so it may not have landed'));
    log('dispatch-failed', { reason: 'threw', error: errorText(error), ...tag(1) });
    return 1;
  } finally {
    cancel(deadline);
    // What the task's held files saved: a 304 costs a round trip and no call.
    const reads = built?.fileReads?.();
    if (reads !== undefined) log('dispatch-file-reads', reads);
  }
};

/**
 * A task started with an event on its override (a probe, by
 * scripts/run-turn.mjs) runs that one turn and exits with its code. Any
 * other task is the lane's reader (dispatch/lane.mjs): it runs each fire it
 * takes as its own turn, and exits once the lane stays empty.
 *
 * @param {Args} args
 */
export const main = async (args) => {
  const { env, log, exit } = args;
  const raw = env[FIRE_VARIABLE];
  if (raw !== undefined && raw !== '') {
    const eventOf = () => {
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error(`${FIRE_VARIABLE} is not JSON: ${raw}`);
      }
    };
    exit(await oneTurn(eventOf, () => ({}), args));
    return;
  }
  const code = await work({
    ...args.lane(),
    log,
    turn: async (fire, messageId) => {
      await oneTurn(() => fire, (exitCode) => ({ messageId, exitCode }), args);
    },
  });
  exit(code);
};

if (isCliEntry(import.meta.url, process.argv[1])) {
  // What the task keeps from one turn to the next, and drops when it exits.
  const memory = taskMemory({ now: Date.now });
  await main({
    env: process.env,
    run,
    deps: () => realDeps(memory),
    log: (event, context = {}) => console.log(JSON.stringify({ event, ...context })),
    exit: (code) => process.exit(code),
    // unref: the deadline fires while a hung launcher keeps the loop alive,
    // and never keeps the process alive on its own after a clean exit.
    schedule: (fn, ms) => setTimeout(fn, ms).unref(),
    cancel: (handle) => clearTimeout(/** @type {NodeJS.Timeout} */ (handle)),
    lane: () => {
      const urls = { lane: String(process.env.DISPATCH_FIRES_QUEUE_URL), dead: String(process.env.DISPATCH_FIRES_DEAD_QUEUE_URL) };
      return { ...sqsLane(new SQSClient({}), urls), reset: () => clearTurnState(process.env), now: Date.now };
    },
  });
}
