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
 * counts it, whether the turn threw, proved nothing, had a fault, or ran out
 * of time. A quiet fault (a message an archived session refused, with no
 * fallback tried and no event the receiver queued it for) still exits 1 for
 * the by-hand caller, but logs `dispatch-result`: the dispatcher reached the
 * session, and nothing about it needs an operator. Any other fault in the
 * same turn, such as an unread repo, still logs `dispatch-failed`.
 */

import { isCliEntry } from '../scripts/lib/cli-entry.mjs';
import { ECSClient } from '@aws-sdk/client-ecs';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DEADLINE_MS } from './clock.mjs';
import { work, sqsLane, ecsSuperseded } from './lane.mjs';
import { CLAIM_STRANDED, run, ticketOf } from './turn.mjs';
import { clearTurnState, realDeps } from './real-deps.mjs';
import { taskMemory } from './task-memory.mjs';
import { SESSION_UNRECORDED, unrecordedLine } from './launcher.mjs';
import { errorText } from './webhook/error-text.mjs';
import { FIRE_VARIABLE } from './webhook/fire.mjs';

/** The turn's deadline lives with its clock (dispatch/clock.mjs). */
export { DEADLINE_MS };

/**
 * What the process exits with: a probe's proof, else 1 where the turn has a
 * fault, 0 where it has none. In any kind, a governor heartbeat block the
 * turn changed and did not write (`heartbeatUnwritten`), or a repo whose
 * part of the turn failed (`unread`), is a fault, refusal or not. A turn its
 * repo's config file refused (not served, or a switch turned off) is as
 * designed. Past those, what counts as a fault is the fire kind's own, in
 * its entry in `FIRE_KINDS` (dispatch/turn.mjs), and the turn hands back the
 * list as `faults`: this reads only how many.
 *
 * @param {{ kind: string, ok?: boolean, refusal?: string, unread?: unknown[], heartbeatUnwritten?: unknown[], faults?: import('./faults.mjs').Fault[], [field: string]: unknown }} result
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
  return (result.faults?.length ?? 0) > 0 ? 1 : 0;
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
    const result = await turn(eventOf(), { ...built, task: { claims, unrecorded, threw: (error) => { thrown = { error }; } } });
    const code = exitCodeFor(result);
    // A quiet fault, a message into an archived session, exits 1 for its
    // caller, but the dispatcher did not fail: the alarm reads the turn
    // without it, so any other fault in the turn still fails it.
    /** @type {import('./faults.mjs').Fault[]} */
    const faults = 'faults' in result && Array.isArray(result.faults) ? result.faults : [];
    const failed = code === 1 && exitCodeFor({ ...result, faults: faults.filter((f) => f.quiet !== true) }) === 1;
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
    const reads = built?.github.fileReads?.();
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
      return {
        ...sqsLane(new SQSClient({}), urls),
        superseded: ecsSuperseded(new ECSClient({}), process.env.ECS_CONTAINER_METADATA_URI_V4, fetch),
        reset: () => clearTurnState(process.env),
        now: Date.now,
      };
    },
  });
}
