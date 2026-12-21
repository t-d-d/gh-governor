/**
 * The run of a script that hands a CLI a value in a file and removes the file
 * in a `finally`.
 *
 * Node's default for a signal is to exit without running a `finally`, which
 * would leave the value on disk. A handler holds the signal instead. The
 * script is waiting in `spawnSync` when the signal comes, so the handler runs
 * only once the script's own code, its `finally` with it, is done. Ctrl-C
 * stops the CLI too, and so ends the run at once. A signal sent to the script
 * alone waits for the CLI calls still to come.
 *
 * Node built-ins only: the scripts run from a bare checkout.
 */

/** Ctrl-C, `kill`, and a closed terminal. */
const SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP']);

/**
 * Runs `main`. Exits 1 with its message where it throws, and 1 where a signal
 * came during the run, whatever `main` made of it.
 *
 * @param {() => unknown} main
 */
export const runStoppable = async (main) => {
  for (const signal of SIGNALS) {
    process.on(signal, () => {
      console.error(`Stopped by ${signal}. A write reported above as done stands.`);
      process.exit(1);
    });
  }
  let failed = false;
  try {
    await main();
  } catch (error) {
    console.error(/** @type {Error} */ (error).message);
    failed = true;
  }
  // Node hands over a signal it holds only from its event loop, which a run
  // of synchronous calls has not reached yet.
  await new Promise((resolve) => { setImmediate(resolve); });
  if (failed) process.exit(1);
};
