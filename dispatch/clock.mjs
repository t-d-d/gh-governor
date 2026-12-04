/**
 * A turn's one clock. The task ends a turn at its deadline
 * (dispatch/cli.mjs) from a timer, which unwinds nothing, so the turn keeps
 * a reserve at the end for the work no limit bounds: storing the refreshed
 * login, the heartbeat lines, and the waits for session records. Everything
 * else asks this clock, which counts from the turn's start, as the deadline
 * does: whether work of a given cost can still start, and what limit a call
 * gets.
 */

/**
 * How long a turn may run before the task exits. Two launches at their full
 * budget, the reads around them and the image pull fit inside it.
 */
export const DEADLINE_MS = 18 * 60 * 1000;

/**
 * The launcher's own budget: its four-minute confirmation window, the
 * preflight before it, and margin. It bounds a launch, a PR review's model
 * run and a message send, and is what a launch costs the clock.
 */
export const LAUNCH_TIMEOUT_MS = 6 * 60 * 1000;

/**
 * What the turn keeps after the last bounded work: the login's store-back,
 * the heartbeat lines and the record waits, a few calls each.
 */
export const RESERVE_MS = 90 * 1000;

/**
 * How long into a turn work that may take `costMs` can still start.
 *
 * @param {number} costMs
 */
export const latestStart = (costMs) => DEADLINE_MS - RESERVE_MS - costMs;

/**
 * A call the clock stopped: it ran past its limit (`started`, with the
 * limit it had), or there was no time left to start it.
 */
export class OutOfTime extends Error {
  /**
   * @param {string} message
   * @param {{ started: boolean, limitMs?: number | undefined }} how
   */
  constructor(message, { started, limitMs }) {
    super(message);
    /** Whether the call had begun before the clock stopped it. */
    this.started = started;
    /** The limit a started call ran past. */
    this.limitMs = limitMs;
  }
}

/**
 * What a bounded call is held to. `maxMs`: its own limit. `until`: when the
 * larger piece of work it belongs to runs out. `onOver`: runs when the call
 * outlives its limit, before the clock rejects.
 *
 * @typedef {{ maxMs?: number | undefined, until?: number | undefined, onOver?: (() => void) | undefined }} Limits
 */

/**
 * @typedef {{
 *   canStart: (costMs: number) => boolean,
 *   left: () => number,
 *   latest: (costMs: number) => number,
 *   within: <T>(begin: (signal: AbortSignal) => Promise<T>, name: string, limits: Limits) => Promise<T>,
 * }} Clock
 *   `canStart`: whether work that may take `costMs` still ends inside the
 *   deadline less the reserve. `left`: how long is left before then, so a
 *   caller weighing two costs reads the time once. `latest`: the time, on `now`'s scale, past
 *   which such work no longer starts. `within`: a call held to the shortest
 *   of its own limit, its `until` and the time left. With none left it is
 *   not started: a child left running past the store-back could refresh the
 *   login after it was read. A call over its limit has its signal aborted,
 *   which stops a CLI child, and rejects with {@link OutOfTime}.
 */

/**
 * The clock of a turn that starts now.
 *
 * @param {() => number} now
 * @returns {Clock}
 */
export const turnClock = (now) => {
  const end = now() + DEADLINE_MS - RESERVE_MS;
  return {
    canStart: (costMs) => now() + costMs <= end,
    left: () => end - now(),
    latest: (costMs) => end - costMs,
    within: (begin, name, { maxMs, until, onOver } = {}) => {
      const at = now();
      const ms = Math.min(maxMs ?? Infinity, (until ?? Infinity) - at, end - at);
      if (ms <= 0) return Promise.reject(new OutOfTime(`no budget left to start ${name}: the turn's time is spent`, { started: false }));
      const stop = new AbortController();
      return new Promise((resolveCall, rejectCall) => {
        /** @type {Promise<any>} */
        let begun;
        try {
          begun = begin(stop.signal);
        } catch (error) {
          // A call that threw before it returned never started: no limit
          // is set, so none fires later and pages a call that ran over.
          rejectCall(error);
          return;
        }
        const timer = setTimeout(() => {
          stop.abort();
          onOver?.();
          rejectCall(new OutOfTime(`the launcher for ${name} ran past ${ms} ms`, { started: true, limitMs: ms }));
        }, ms);
        begun.then(
          (value) => { clearTimeout(timer); resolveCall(value); },
          (error) => { clearTimeout(timer); rejectCall(error); },
        );
      });
    },
  };
};
