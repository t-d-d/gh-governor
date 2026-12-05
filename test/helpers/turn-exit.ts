/**
 * The exit code a turn's result reads to, for a test that holds a planner's
 * answer or a handler's result rather than a whole turn's: the kind's own
 * faults (its entry in FIRE_KINDS, dispatch/turn.mjs), as the turn adds
 * them, then the entrypoint's count of them (dispatch/cli.mjs). A whole
 * turn's result already carries its faults, and reads the same.
 */

import { FIRE_KINDS } from '../../dispatch/turn.mjs';
import { exitCodeFor } from '../../dispatch/cli.mjs';

export const turnExitCode = (result: { kind: string; [field: string]: unknown }): 0 | 1 => {
  const kind = (FIRE_KINDS as Record<string, { faults: (r: unknown) => unknown[] } | undefined>)[result.kind];
  const faults = kind === undefined ? [] : kind.faults(result);
  return exitCodeFor({ ...result, ...(faults.length === 0 ? {} : { faults: faults as never }) });
};
