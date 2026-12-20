/**
 * The login's pause. Governor runs on one claude.ai login, and when the
 * login reaches a usage limit, work that needs the model cannot run until
 * the limit resets. Governor keeps one pause for the login in the state
 * table (`loginPause`, dispatch/state-table.mjs): the time the limit resets.
 * While it stands, pickup, a blocker's close, a periodic and a workflow's
 * triage start no session, and no review runs (dispatch/turn.mjs). Relays
 * and everything else that only calls GitHub go on. A hook, a summons and
 * a relay's fallback still start theirs: a session that then stops on the
 * limit is continued after the reset like any other governor started.
 *
 * A pause is set by a review run the limit stopped, and by the sign-off
 * sweep reading a session whose newest result is the limit. Its end is the
 * reset the CLI's text names ("resets 10:40pm (UTC)"), as the next such
 * time after the result. Where the text names none governor can read, the
 * pause ends at the next hourly fire: the bare schedule fire clears it, and
 * it never stands longer than an hour.
 */

/**
 * How long a pause with no readable reset stands at most: the bare
 * schedule fire runs hourly and clears it before then.
 */
export const NEXT_FIRE_MS = 60 * 60 * 1000;

/**
 * The longest the 5-hour limit holds: a reset the text names further on is
 * the one that has just passed, since the CLI names the time to the minute
 * or the hour. Five minutes over, for that rounding.
 */
const SESSION_LIMIT_MS = (5 * 60 + 5) * 60 * 1000;

/** A day, by which a time of day named with no date moves. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The event a pause the 5-hour limit set logs. */
export const LOGIN_PAUSED = 'dispatch-login-paused';

/** The event a pause the weekly limit set logs: its own, so an alarm can tell it apart. */
export const LOGIN_PAUSED_WEEKLY = 'dispatch-login-paused-weekly';

/** The event the hourly fire logs for each stopped session it sends `continue`, and for a pause it clears. */
export const LOGIN_CONTINUE = 'dispatch-login-continue';

/** What the hourly fire sends a session the limit stopped, as a person presses "continue" in the app. */
export const CONTINUE_TEXT = 'continue';

/**
 * @typedef {'session' | 'weekly'} Limit
 *   Which usage limit: the 5-hour one (`session`, as dispatch/cli-answer.mjs
 *   names it) or the weekly one.
 * @typedef {{ until: number, limit: Limit, next: boolean }} Pause
 *   `until`: when the pause ends, in ms. `next`: the text named no reset
 *   governor could read, so the next hourly fire ends it, and `until` is
 *   only the latest it can stand.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * "resets 10:40pm (UTC)", "resets 3am", "resets Dec 24, 10am (UTC)" or
 * "resets Jan 2 at 9:15pm (America/Los_Angeles)".
 */
const RESETS = /\bresets\s+(?:(?<month>[A-Za-z]{3,9})\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<half>am|pm)\b(?:\s*\((?<zone>[^)]{1,64})\))?/i;

/**
 * The wall clock in `zone` at `ms`.
 *
 * @param {string} zone
 * @param {number} ms
 */
const wallOf = (zone, ms) => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(ms));
  const part = (/** @type {string} */ type) => Number(parts.find((p) => p.type === type)?.value);
  return { year: part('year'), month: part('month') - 1, day: part('day'), hour: part('hour'), minute: part('minute'), second: part('second') };
};

/**
 * The instant a wall-clock time in `zone` names.
 *
 * @param {string} zone
 * @param {{ year: number, month: number, day: number, hour: number, minute: number }} wall
 */
const instantOf = (zone, { year, month, day, hour, minute }) => {
  const asUtc = Date.UTC(year, month, day, hour, minute);
  /** @param {number} ms */
  const offset = (ms) => {
    const w = wallOf(zone, ms);
    return Date.UTC(w.year, w.month, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
  };
  // Twice: the first guess may sit across a change of offset.
  const guess = asUtc - offset(asUtc);
  return asUtc - offset(guess);
};

/**
 * When a limit's text says it resets: the next such time after `at`, or
 * null where the text names none governor can read. A time of day with no
 * date is the next one after `at`; a date with no year is the next one
 * after `at`. A zone in brackets is read as that zone, UTC where there is
 * none.
 *
 * @param {string} text
 * @param {number} at When the limit was met, in ms.
 * @returns {number | null}
 */
export const resetAfter = (text, at) => {
  const found = RESETS.exec(text)?.groups;
  if (found === undefined) return null;
  const hour12 = Number(found.hour);
  const minute = found.minute === undefined ? 0 : Number(found.minute);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return null;
  const hour = (hour12 % 12) + (found.half?.toLowerCase() === 'pm' ? 12 : 0);
  const named = found.zone?.trim();
  const zone = named === undefined || /^(?:UTC|GMT)$/i.test(named) ? 'UTC' : named;
  try {
    const today = wallOf(zone, at);
    if (found.month === undefined) {
      for (let days = 0; days <= 2; days += 1) {
        const ms = instantOf(zone, { year: today.year, month: today.month, day: today.day + days, hour, minute });
        if (ms > at) return ms;
      }
      return null;
    }
    const month = MONTHS.indexOf(found.month.slice(0, 3).toLowerCase());
    const day = Number(found.day);
    if (month === -1 || day < 1 || day > 31) return null;
    for (const year of [today.year, today.year + 1]) {
      const ms = instantOf(zone, { year, month, day, hour, minute });
      if (ms > at) return ms;
    }
    return null;
  } catch {
    // A zone Intl does not know.
    return null;
  }
};

/**
 * The pause a limit sets: until its reset, or, where the text names none
 * governor can read, until the next hourly fire. A 5-hour reset more than
 * five hours after `at` is the day before's, which has passed: the pause
 * it makes stands no more.
 *
 * @param {{ limit: Limit, text: string, at: number }} met `at`: when the limit was met, in ms.
 * @returns {Pause}
 */
export const pauseFrom = ({ limit, text, at }) => {
  const reset = resetAfter(text, at);
  if (reset === null) return { until: at + NEXT_FIRE_MS, limit, next: true };
  // "resets 3pm" read a few seconds after 3pm is today's, which has passed.
  const until = limit === 'session' && reset - at > SESSION_LIMIT_MS ? reset - DAY_MS : reset;
  return { until, limit, next: false };
};

/**
 * Whether the pause holds a turn at `now`. The hourly fire (`bare`) is not
 * held by a pause with no readable reset: it ends that one.
 *
 * @param {Pause | null} pause
 * @param {number} now
 * @param {boolean} bare
 */
export const stands = (pause, now, bare) => pause !== null && now < pause.until && !(bare && pause.next);

/**
 * Why a turn the pause holds starts nothing, for its lines.
 *
 * @param {Pause} pause
 */
export const pausedReason = (pause) => {
  const limit = pause.limit === 'weekly' ? 'weekly' : '5-hour';
  const end = pause.next ? `the next hourly fire, by ${new Date(pause.until).toISOString()} at the latest` : new Date(pause.until).toISOString();
  return `the claude.ai login is paused by its ${limit} usage limit until ${end}: no ticket, periodic or triage starts and no review runs until then`;
};
