/**
 * The run of a script that hands a CLI a value in a file and removes the file
 * in a `finally`.
 *
 * Node's default for a signal is to end without running a `finally`, which
 * would leave the value on disk. So a script calls `holdSignals` just before
 * it writes the file. From there a signal waits for the script's next stop
 * point or its end, by when its `finally` has run. The process then ends by
 * that same signal, so a shell loop around it stops too. Before the hold, a
 * signal ends the script at once, as it does any other.
 *
 * The scripts wait on a CLI in `spawnSync`, where no handler can run. Ctrl-C
 * stops the CLI as well, and so ends the run at once. A held signal sent to
 * the script alone waits for the CLI call under way, and for any after it
 * that has no stop point before it.
 *
 * Node built-ins only: the scripts run from a bare checkout.
 */

/** Ctrl-C, `kill`, and a closed terminal. */
const SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP']);

/** @type {typeof SIGNALS[number] | undefined} The first signal that came since the hold. */
let held;

/** @param {typeof SIGNALS[number]} signal */
const hold = (signal) => { held ??= signal; };

/** What a stop point throws. */
class Stopped extends Error {}

/** Hold each signal from here on. A second call changes nothing. */
export const holdSignals = () => {
  for (const signal of SIGNALS) {
    if (!process.listeners(signal).includes(hold)) process.on(signal, hold);
  }
};

/**
 * Throws where a held signal has come, so the caller's `finally` runs and
 * nothing after it does. Awaited before a write that a stopped run must not
 * make.
 */
export const stopPoint = async () => {
  // Node hands over a signal only when its event loop reads its input. The
  // first turn may already be past that, where an input event led here, so
  // it takes a second.
  await new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
  if (held !== undefined) throw new Stopped();
};

/**
 * Runs `main`, a script's whole run. Exits 1 with its message where it
 * throws, and ends by the signal where one was held, whatever `main` made of
 * it.
 *
 * @param {() => unknown} main
 */
export const runStoppable = async (main) => {
  let failed = false;
  try {
    await main();
  } catch (error) {
    failed = true;
    if (!(error instanceof Stopped)) console.error(/** @type {Error} */ (error).message);
  }
  // A CLI that Ctrl-C stopped fails the run before the signal is read.
  await stopPoint().catch(() => {});
  if (held !== undefined) {
    console.error(`Stopped by ${held}.`);
    for (const signal of SIGNALS) process.off(signal, hold);
    // The kernel drops the signal where the script is a container's first process.
    process.exitCode = 1;
    process.kill(process.pid, held);
  } else if (failed) process.exit(1);
};
