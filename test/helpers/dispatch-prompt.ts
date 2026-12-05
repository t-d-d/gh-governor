/**
 * A receiver's `dispatch` fire read as the fresh session it starts reads
 * it: the task writes the prompt from the fire's facts
 * (`dispatchPrompt`, dispatch/dispatch-fire.mjs), with the repo's prompts
 * where a test names them. A fire sent by hand reads its own prompt.
 */

import { dispatchPrompt } from '../../dispatch/dispatch-fire.mjs';
import type { DispatchFire } from '../../dispatch/webhook/fire.mjs';

/** The prompt the fresh session opens with. */
export const promptOf = (fire: unknown, prompts: Record<string, string | undefined> = {}): string => dispatchPrompt(fire as DispatchFire, prompts);

/** The fire with the prompt the task writes for it, as the fresh session reads it. */
export const prompted = <T>(fire: T, prompts: Record<string, string | undefined> = {}): T & { prompt: string } => ({ ...fire, prompt: promptOf(fire, prompts) }) as never;
