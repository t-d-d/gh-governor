/**
 * The helper the receiver and the task both use to fold text onto one
 * line. It lives under dispatch/webhook/ because the receiver is packaged
 * from that folder alone. The sentences a session reads live with the task
 * (dispatch/session-lines.mjs), and the receiver loads none of them.
 */

/** @param {unknown} text */
export const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
