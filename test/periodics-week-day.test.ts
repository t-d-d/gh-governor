/**
 * A periodic's `weekDay` limit: a day of the week in UTC, 0 for Sunday to 6
 * for Saturday, as cron counts them. Alone it is reached once a week at
 * 00:00 on that day, and beside `dayHour` once a week on that day at that
 * hour. The periodic is due when the latest such time that has passed is
 * later than its last fire, the rule `monthDay` follows. The schema is
 * dispatch/repo-config.mjs's, the rule dispatch/periodics.mjs's, the
 * heartbeat line dispatch/heartbeat.mjs's and the lateness the checker's.
 *
 * 20 December 2026 is a Sunday, so 21 December is a Monday and 23 December
 * a Wednesday.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../dispatch/repo-config.mjs';
import { duePeriodics, latestCalendarTime } from '../dispatch/periodics.mjs';
import { HEARTBEAT_MARKER, readHeartbeat, stampHeartbeat } from '../dispatch/heartbeat.mjs';
import * as checker from '../checker/heartbeat-check.mjs';

const REPO = 'acme/factory';
const BASE = { runsOn: { environment: 'env_01ASK' } };
const file = (when: Record<string, unknown>) => JSON.stringify({ ...BASE, periodics: { sessions: { Sync: { prompt: 'Sync the skills.', when } } } });
const log = () => {};
const finished = async () => false;
const t = (iso: string) => Date.parse(iso);

type Record_ = { at: string; session: string | null; baseline: boolean };
const store = (initial: Record<string, Record_> = {}) => {
  const records = new Map<string, Record_>(Object.entries(initial));
  return {
    periodic: async (_repo: string, name: string) => records.get(name) ?? null,
    recordPeriodic: async (_repo: string, name: string, read: Record_ | null, record: Record_) => {
      if (JSON.stringify(records.get(name) ?? null) !== JSON.stringify(read)) return false;
      records.set(name, record);
      return true;
    },
  };
};
const fired = (at: string) => ({ Sync: { at, session: 's', baseline: false } });

/** What a sweep at `now` finds due, after a last fire at `at`. */
const dueAt = async (limits: Record<string, unknown>, at: string, now: string, extra: Record<string, unknown> = {}) => {
  const periodic = { name: 'Sync', prompt: 'Sync the skills.', ...limits, ...extra };
  const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [periodic], state: store(fired(at)), now: t(now), log });
  return due;
};

describe('the schema: weekDay', () => {
  test('weekDay is a whole number from 0 to 6, read onto the periodic', () => {
    for (const n of [0, 1, 6]) {
      const read = readConfig(file({ weekDay: n }));
      assert.ok(read.ok, JSON.stringify(read));
      assert.deepEqual(read.config.periodics, [{ name: 'Sync', prompt: 'Sync the skills.', weekDay: n }]);
    }
    for (const n of [-1, 7, 1.5, '1', { count: 1 }]) {
      const read = readConfig(file({ weekDay: n }));
      assert.ok(!read.ok, `weekDay ${JSON.stringify(n)}`);
      assert.match(read.fault, /when\.weekDay/);
    }
  });

  test('beside dayHour and a count it is taken', () => {
    const read = readConfig(file({ weekDay: 1, dayHour: 6, merges: 3 }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.config.periodics, [{ name: 'Sync', prompt: 'Sync the skills.', weekDay: 1, dayHour: 6, counts: { merges: 3 } }]);
  });

  test('it never sits beside monthDay, days or hours', () => {
    for (const when of [{ weekDay: 1, monthDay: 5 }, { weekDay: 1, monthDay: 5, dayHour: 6 }, { weekDay: 1, days: 7 }, { weekDay: 1, hours: 6 }, { weekDay: 1, dayHour: 6, days: 7 }]) {
      const read = readConfig(file(when));
      assert.ok(!read.ok, JSON.stringify(when));
      assert.match(read.fault, /when\.(weekDay|monthDay|dayHour): /, JSON.stringify(when));
    }
    assert.match((readConfig(file({ weekDay: 1, monthDay: 5 })) as { fault: string }).fault, /weekDay.*monthDay|monthDay.*weekDay/);
  });
});

describe('latestCalendarTime: weekDay', () => {
  test('the latest such time that has passed, in UTC', () => {
    const now = t('2026-12-23T09:00:00Z');
    assert.equal(latestCalendarTime({ weekDay: 3 }, now), t('2026-12-23T00:00:00Z'));
    assert.equal(latestCalendarTime({ weekDay: 3, dayHour: 9 }, now), t('2026-12-23T09:00:00Z'), 'a time that has just come is passed');
    assert.equal(latestCalendarTime({ weekDay: 3, dayHour: 10 }, now), t('2026-12-16T10:00:00Z'));
    assert.equal(latestCalendarTime({ weekDay: 1 }, now), t('2026-12-21T00:00:00Z'));
    assert.equal(latestCalendarTime({ weekDay: 4 }, now), t('2026-12-17T00:00:00Z'));
    assert.equal(latestCalendarTime({ weekDay: 0 }, now), t('2026-12-20T00:00:00Z'));
    assert.equal(latestCalendarTime({ weekDay: 5 }, t('2027-01-02T00:00:00Z')), t('2027-01-01T00:00:00Z'), 'across a year');
    assert.equal(latestCalendarTime({ weekDay: 6 }, t('2027-01-01T12:00:00Z')), t('2026-12-26T00:00:00Z'), 'back across a year');
  });
});

describe('duePeriodics: a weekDay limit', () => {
  test('weekDay 1 after a fire on a Sunday fires on the first sweep on or after the next Monday 00:00 UTC, not before it', async () => {
    const at = '2026-12-20T13:05:00Z';
    assert.equal((await dueAt({ weekDay: 1 }, at, '2026-12-20T23:00:00Z')).length, 0);
    assert.equal((await dueAt({ weekDay: 1 }, at, '2026-12-20T23:45:00Z')).length, 0, 'no grace before the day');
    const due = await dueAt({ weekDay: 1 }, at, '2026-12-21T00:00:00Z');
    assert.equal(due.length, 1);
    assert.deepEqual(due[0]?.by, { weekDay: 1 });
    assert.equal(due[0]?.due, t('2026-12-21T00:00:00Z'));
  });

  test('weekDay fires once a week', async () => {
    const at = '2026-12-21T00:05:00Z';
    for (const now of ['2026-12-21T01:00:00Z', '2026-12-21T23:00:00Z', '2026-12-23T12:00:00Z', '2026-12-27T23:00:00Z']) {
      assert.equal((await dueAt({ weekDay: 1 }, at, now)).length, 0, now);
    }
    assert.equal((await dueAt({ weekDay: 1 }, at, '2026-12-28T00:00:00Z')).length, 1);
  });

  test('weekDay 3 with dayHour 9 fires on the first sweep at or after 09:00 UTC on Wednesday, once a week', async () => {
    const at = '2026-12-16T09:01:00Z';
    for (const now of ['2026-12-23T00:00:00Z', '2026-12-23T08:00:00Z', '2026-12-23T08:50:00Z']) {
      assert.equal((await dueAt({ weekDay: 3, dayHour: 9 }, at, now)).length, 0, now);
    }
    const due = await dueAt({ weekDay: 3, dayHour: 9 }, at, '2026-12-23T09:00:00Z');
    assert.equal(due.length, 1);
    assert.deepEqual(due[0]?.by, { weekDay: 3, dayHour: 9 });
    for (const now of ['2026-12-23T10:00:00Z', '2026-12-24T09:00:00Z', '2026-12-30T08:00:00Z']) {
      assert.equal((await dueAt({ weekDay: 3, dayHour: 9 }, '2026-12-23T09:02:00Z', now)).length, 0, now);
    }
    assert.equal((await dueAt({ weekDay: 3, dayHour: 9 }, '2026-12-23T09:02:00Z', '2026-12-30T09:00:00Z')).length, 1);
  });

  test('with no sweep at the time, it fires on the first sweep after it', async () => {
    assert.equal((await dueAt({ weekDay: 1 }, '2026-12-14T00:10:00Z', '2026-12-22T15:00:00Z')).length, 1);
    assert.equal((await dueAt({ weekDay: 3, dayHour: 9 }, '2026-12-16T09:01:00Z', '2026-12-25T01:00:00Z')).length, 1);
  });

  test('one first read after its time in a week waits for that time to come round again', async () => {
    const baseline = (at: string) => ({ Sync: { at, session: null, baseline: true } });
    const read = async (limits: Record<string, unknown>, at: string, now: string) =>
      (await duePeriodics({ repo: REPO, busy: finished, periodics: [{ name: 'Sync', prompt: 'p', ...limits }], state: store(baseline(at)), now: t(now), log })).due.length;
    assert.equal(await read({ weekDay: 1 }, '2026-12-21T12:00:00Z', '2026-12-25T12:00:00Z'), 0);
    assert.equal(await read({ weekDay: 1 }, '2026-12-21T12:00:00Z', '2026-12-27T23:00:00Z'), 0);
    assert.equal(await read({ weekDay: 1 }, '2026-12-21T12:00:00Z', '2026-12-28T00:00:00Z'), 1);
  });

  test('a periodic moved from days 7 keeps its record, and first fires on the next such day after its last fire', async () => {
    // Its last fire, by `"days": 7`, was on Sunday 20 December.
    assert.equal((await dueAt({ weekDay: 3, dayHour: 6 }, '2026-12-20T13:05:00Z', '2026-12-23T05:00:00Z')).length, 0);
    assert.equal((await dueAt({ weekDay: 3, dayHour: 6 }, '2026-12-20T13:05:00Z', '2026-12-23T06:00:00Z')).length, 1);
  });

  test('a count beside it fires when reached, and that fire does not stop the fire at the limit\'s own time', async () => {
    const counted = { counts: { merges: 2 } };
    const item = (n: number) => ({ number: n, title: `PR ${n}`, at: '2026-12-22T00:00:00Z' });
    const window = async () => [item(1), item(2)];
    const byCount = await duePeriodics({ repo: REPO, busy: finished, periodics: [{ name: 'Sync', prompt: 'p', weekDay: 1, ...counted }], state: store(fired('2026-12-21T00:10:00Z')), now: t('2026-12-22T00:00:00Z'), log, window, event: 'merges' });
    assert.equal(byCount.due.length, 1);
    assert.deepEqual(byCount.due[0]?.by, { count: 'merges', number: 2 });
    const none = async () => [];
    const onTheDay = await duePeriodics({ repo: REPO, busy: finished, periodics: [{ name: 'Sync', prompt: 'p', weekDay: 1, ...counted }], state: store(fired('2026-12-22T00:05:00Z')), now: t('2026-12-28T00:00:00Z'), log, window: none });
    assert.equal(onTheDay.due.length, 1);
    assert.deepEqual(onTheDay.due[0]?.by, { weekDay: 1 });
    const before = await duePeriodics({ repo: REPO, busy: finished, periodics: [{ name: 'Sync', prompt: 'p', weekDay: 1, ...counted }], state: store(fired('2026-12-22T00:05:00Z')), now: t('2026-12-27T23:00:00Z'), log, window: none });
    assert.equal(before.due.length, 0);
  });

  test('gapHours holds a fire at the weekday\'s time until the gap ends', async () => {
    const gap = { gapHours: 6 };
    assert.equal((await dueAt({ weekDay: 1 }, '2026-12-20T22:00:00Z', '2026-12-21T01:00:00Z', gap)).length, 0);
    assert.equal((await dueAt({ weekDay: 1 }, '2026-12-20T22:00:00Z', '2026-12-21T04:00:00Z', gap)).length, 1);
  });
});

describe('the heartbeat line for a weekDay limit', () => {
  test('names the day, and reads back as written', () => {
    const body = `${HEARTBEAT_MARKER}\n`;
    for (const by of [{ weekDay: 0 }, { weekDay: 1 }, { weekDay: 6 }, { weekDay: 3, dayHour: 9 }] as const) {
      const stamped = stampHeartbeat(body, { periodics: [{ name: 'Sync', at: '2026-12-21T00:03:00.000Z', by, session: 'session_x', state: 'open' }] });
      assert.deepEqual(readHeartbeat(stamped).periodics[0]?.by, by, stamped);
    }
    assert.match(stampHeartbeat(body, { periodics: [{ name: 'Sync', at: '2026-12-21T00:03:00.000Z', by: { weekDay: 1 }, session: 'session_x', state: 'open' }] }), /by its week day limit of Monday,/);
    assert.match(stampHeartbeat(body, { periodics: [{ name: 'Sync', at: '2026-12-23T09:03:00.000Z', by: { weekDay: 3, dayHour: 9 }, session: 'session_x', state: 'open' }] }), /by its week day limit of Wednesday at 09:00 UTC,/);
  });
});

describe('the heartbeat check for a weekDay limit', () => {
  const config = (when: Record<string, unknown>) => JSON.stringify({ ...BASE, heartbeat: { issue: 412 }, periodics: { sessions: { Sync: { prompt: 'p', when } } } });

  test('the check config keeps a periodic with a weekDay limit', () => {
    for (const [when, kept] of [[{ weekDay: 1 }, { weekDay: 1 }], [{ weekDay: 3, dayHour: 9 }, { weekDay: 3, dayHour: 9 }]] as const) {
      const read = checker.checkConfigOf(config(when));
      assert.ok(read.ok, JSON.stringify(read));
      assert.deepEqual(read.config.periodics, [{ name: 'Sync', ...kept }]);
    }
  });

  const judged = async (limit: Record<string, unknown>, at: string, now: string) => {
    const beat = { periodics: [{ name: 'Sync', at, session: 'session_x', state: 'open' as const }] };
    const out = await checker.judge({ config: { issue: 412, pickupHours: null, periodics: [{ name: 'Sync', ...limit } as never] }, beat, now: t(now), toleranceHours: 3, configChanged: async () => 0 });
    return out[0] as { fresh?: string, body?: string };
  };

  test('weekDay is a limit of one week', async () => {
    assert.ok((await judged({ weekDay: 1 }, '2026-12-21T00:10:00Z', '2026-12-28T03:00:00Z')).fresh);
    const late = await judged({ weekDay: 1 }, '2026-12-21T00:10:00Z', '2026-12-28T04:00:00Z');
    assert.equal(late.fresh, undefined);
    assert.match(String(late.body), /its week day limit of Monday/);
    assert.ok((await judged({ weekDay: 3, dayHour: 9 }, '2026-12-23T09:10:00Z', '2026-12-30T12:00:00Z')).fresh);
    const lateAtHour = await judged({ weekDay: 3, dayHour: 9 }, '2026-12-23T09:10:00Z', '2026-12-30T13:00:00Z');
    assert.equal(lateAtHour.fresh, undefined);
    assert.match(String(lateAtHour.body), /its week day limit of Wednesday at 09:00 UTC/);
  });
});
