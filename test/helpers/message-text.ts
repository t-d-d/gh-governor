/**
 * A receiver's `message` fire read as its session reads it: the task writes
 * the text from the fire's facts (dispatch/message-text.mjs), with no deploys
 * read and no editor searched, and the takeover's prompt from the same
 * facts. A fire that carries its own text reads as it is.
 */

import { messageText, takeoverPrompt } from '../../dispatch/message-text.mjs';
import type { About } from '../../dispatch/webhook/fire.mjs';

type Fire = { about?: About, text?: string, takeover?: { sessionName?: string }, fallback?: { prompt: string, sessionName?: string, issue?: number }, on?: number };

/** The text the session reads. */
export const said = (fire: unknown) => {
  const f = fire as Fire;
  return f.about === undefined ? String(f.text) : messageText(f.about);
};

/**
 * The fire with the text and the fallback the task writes for it, as the
 * session and a takeover read them. A fire with nothing to write, of
 * another kind or carrying its own text, comes back as it is.
 */
export const written = <T>(fire: T): T & { text: string, fallback?: { prompt: string, sessionName?: string, issue?: number } } => {
  const f = fire as Fire;
  if (f.about === undefined) return fire as never;
  const fallback = f.about === undefined || f.takeover === undefined ? f.fallback
    : { prompt: takeoverPrompt(f.about), ...f.takeover, ...(f.on === undefined ? {} : { issue: f.on }) };
  return { ...fire, text: said(fire), ...(fallback === undefined ? {} : { fallback }) } as never;
};
