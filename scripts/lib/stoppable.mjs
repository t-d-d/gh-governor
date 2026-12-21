/**
 * The run of a script that hands a CLI a value in a file and removes the file
 * in a `finally`.
 *
 * Node's default for a signal is to end without running a `finally`, which
 * would leave the value on disk. A handler holds the signal instead, until
 * the script reaches a stop point or its end, with its `finally` run. The
 * process then ends by that same signal, so a shell loop around it stops too.
 *
 * The scripts wait in `spawnSync`, where no handler can run. Ctrl-C stops the
 * CLI as well, and so ends the run at once. A signal sent to the script alone
 * waits for the CLI call under way, and for any after it that has no stop
 * point before it.
 *
 * Node built-ins only: the scripts run from a bare checkout.
 */

/** Ctrl-C, `kill`, and a closed terminal. */
const SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP']);

/** @type {typeof SIGNALS[number] | undefined} The first signal that came while a stop point waited. */
let held;
/** Whether a stop point is waiting, and so will throw for the signal itself. */
let atStopPoint = false;

/**
 * End the process by `signal`, as if nothing had held it.
 *
 * @param {typeof SIGNALS[number]} signal
 */
const endBy = (signal) => {
  // Nothing puts the terminal back after a signal's default action.
  if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false);
  console.error(`Stopped by ${signal}. A write reported above as done stands.`);
  for (const each of SIGNALS) process.removeAllListeners(each);
  process.kill(process.pid, signal);
};

/**
 * Throws where a signal has come, so the caller's `finally` runs and nothing
 * after it does. Awaited before a write that a stopped run must not make.
 */
export const stopPoint = async () => {
  atStopPoint = true;
  // Node hands over a signal only when its event loop reads its input. The
  // first turn may already be past that, where an input event led here, so
  // it takes a second.
  await new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
  atStopPoint = false;
  if (held !== undefined) throw new Error(`stopped by ${held}`);
};

/**
 * Runs `main`. Exits 1 with its message where it throws, and ends by the
 * signal where one came during the run, whatever `main` made of it.
 *
 * @param {() => unknown} main
 */
export const runStoppable = async (main) => {
  for (const signal of SIGNALS) {
    process.on(signal, () => {
      // Outside a stop point the run waits on input or the network, with no file.
      if (atStopPoint) held ??= signal;
      else endBy(signal);
    });
  }
  /** @type {unknown} */
  let failure;
  try {
    await main();
    await stopPoint();
  } catch (error) {
    failure = error;
    // A CLI that Ctrl-C stopped fails the run before the signal is read.
    await stopPoint().catch(() => {});
  }
  if (held !== undefined) endBy(held);
  else if (failure !== undefined) {
    console.error(/** @type {Error} */ (failure).message);
    process.exit(1);
  }
};
