/**
 * The login's pause (dispatch/login-pause.mjs): when a usage limit the CLI
 * printed resets, and whether the pause stands for a turn.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { NEXT_FIRE_MS, pauseFrom, pausedReason, resetAfter, stands } from '../dispatch/login-pause.mjs';

/** When the limit was hit on 2026-12-19. */
const HIT = Date.parse('2026-12-19T22:23:00Z');

describe('resetAfter: when a limit\'s text says it resets', () => {
  test('a time of day is the next such time after the result', () => {
    assert.equal(resetAfter('You\'ve hit your 5-hour limit · resets 10:40pm (UTC)', HIT), Date.parse('2026-12-19T22:40:00Z'));
    // Past that time of day, it is tomorrow's.
    assert.equal(resetAfter('You\'ve hit your 5-hour limit · resets 10:40pm (UTC)', Date.parse('2026-12-19T22:45:00Z')), Date.parse('2026-12-20T22:40:00Z'));
    assert.equal(resetAfter('resets 3am (UTC)', HIT), Date.parse('2026-12-20T03:00:00Z'));
    assert.equal(resetAfter('resets 12am (UTC)', HIT), Date.parse('2026-12-20T00:00:00Z'));
    assert.equal(resetAfter('resets 12:30pm', HIT), Date.parse('2026-12-20T12:30:00Z'), 'no zone reads as UTC');
  });

  test('a zone the text names is read as that zone', () => {
    assert.equal(resetAfter('resets 4pm (America/Los_Angeles)', HIT), Date.parse('2026-12-20T00:00:00Z'));
    assert.equal(resetAfter('resets 10:40pm (GMT)', HIT), Date.parse('2026-12-19T22:40:00Z'));
  });

  test('a date the text names is that date, this year or the next', () => {
    assert.equal(resetAfter('You\'ve hit your weekly limit · resets Dec 24, 10am (UTC)', HIT), Date.parse('2026-12-24T10:00:00Z'));
    assert.equal(resetAfter('You\'ve hit your weekly limit · resets Jan 2 at 9:15pm (UTC)', HIT), Date.parse('2027-01-02T21:15:00Z'));
  });

  test('text with no time it can read is null', () => {
    assert.equal(resetAfter('You\'ve hit your 5-hour limit', HIT), null);
    assert.equal(resetAfter('resets soon', HIT), null);
    assert.equal(resetAfter('resets 10:40pm (Mars/Olympus)', HIT), null);
    assert.equal(resetAfter('resets 13pm (UTC)', HIT), null);
    assert.equal(resetAfter('resets Foo 3, 10am (UTC)', HIT), null);
  });
});

describe('pauseFrom: the pause a limit sets', () => {
  test('a readable reset is the pause\'s end', () => {
    assert.deepEqual(pauseFrom({ limit: 'session', text: 'resets 10:40pm (UTC)', at: HIT }), { until: Date.parse('2026-12-19T22:40:00Z'), limit: 'session', next: false });
    assert.deepEqual(pauseFrom({ limit: 'weekly', text: 'resets Dec 24, 10am (UTC)', at: HIT }), { until: Date.parse('2026-12-24T10:00:00Z'), limit: 'weekly', next: false });
  });

  test('a 5-hour reset more than five hours on is the one that just passed: the CLI rounds the time it names', () => {
    const at = Date.parse('2026-12-19T15:00:20Z');
    assert.deepEqual(pauseFrom({ limit: 'session', text: 'resets 3pm (UTC)', at }), { until: Date.parse('2026-12-19T15:00:00Z'), limit: 'session', next: false });
    assert.equal(stands(pauseFrom({ limit: 'session', text: 'resets 3pm (UTC)', at }), at, false), false);
  });

  test('an unreadable one ends at the next hourly fire, and stands no longer than an hour', () => {
    assert.deepEqual(pauseFrom({ limit: 'session', text: 'You\'ve hit your 5-hour limit', at: HIT }), { until: HIT + NEXT_FIRE_MS, limit: 'session', next: true });
  });
});

describe('stands: whether the pause holds a turn', () => {
  const timed = { until: HIT + 17 * 60_000, limit: 'session' as const, next: false };
  const hourly = { until: HIT + NEXT_FIRE_MS, limit: 'session' as const, next: true };

  test('no pause, or one that has ended, holds nothing', () => {
    assert.equal(stands(null, HIT, false), false);
    assert.equal(stands(timed, timed.until, false), false);
    assert.equal(stands(timed, timed.until, true), false);
  });

  test('a timed pause holds every turn until its end, the hourly fire included', () => {
    assert.equal(stands(timed, HIT, false), true);
    assert.equal(stands(timed, HIT, true), true);
  });

  test('a pause with no readable reset holds every turn but the hourly fire, which ends it', () => {
    assert.equal(stands(hourly, HIT + 1, false), true);
    assert.equal(stands(hourly, HIT + 1, true), false);
  });

  test('the reason names the limit and the end', () => {
    assert.match(pausedReason(timed), /5-hour usage limit/);
    assert.match(pausedReason(timed), /2026-12-19T22:40:00\.000Z/);
    assert.match(pausedReason({ ...timed, limit: 'weekly' }), /weekly usage limit/);
    assert.match(pausedReason(hourly), /next hourly fire/);
  });
});
