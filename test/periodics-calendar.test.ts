/**
 * A periodic's calendar limits: `monthDay`, a day of the month, and
 * `dayHour`, an hour of the day, both in UTC. A calendar limit is reached
 * once a month on that day, or once a day at that hour, or once a month on
 * that day at that hour, and the periodic is due when the latest such time
 * that has passed is later than its last fire. The schema is
 * dispatch/repo-config.mjs's, the rule dispatch/periodics.mjs's, the
 * heartbeat line dispatch/heartbeat.mjs's and the lateness the checker's.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../dispatch/repo-config.mjs';
import { duePeriodics, latestCalendarTime } from '../dispatch/periodics.mjs';
import { HEARTBEAT_MARKER, readHeartbeat, stampHeartbeat } from '../dispatch/heartbeat.mjs';
import * as checker from '../checker/heartbeat-check.mjs';

const REPO = 'acme/factory';
const BASE = { runsOn: { environment: 'env_01ASK' } };
const file = (when: Record<string, unknown>) => JSON.stringify({ ...BASE, periodics: { sessions: { Costs: { prompt: 'Review the bill.', when } } } });
const log = () => {};
const finished = async () => false;
const t = (iso: string) => Date.parse(iso);

type Record_ = { at: string; session: string | null; baseline: boolean };
const store = (initial: Record<string, Record_> = {}) => {
  const records = new Map<string, Record_>(Object.entries(initial));
  const writes: Array<{ name: string; record: Record_ }> = [];
  return {
    writes,
    periodic: async (_repo: string, name: string) => records.get(name) ?? null,
    recordPeriodic: async (_repo: string, name: string, read: Record_ | null, record: Record_) => {
      if (JSON.stringify(records.get(name) ?? null) !== JSON.stringify(read)) return false;
      records.set(name, record);
      writes.push({ name, record });
      return true;
    },
  };
};
const fired = (at: string) => ({ Costs: { at, session: 's', baseline: false } });

/** Whether a sweep at `now` finds the periodic due, after a last fire at `at`. */
const dueAt = async (limits: Record<string, unknown>, at: string, now: string, extra: Record<string, unknown> = {}) => {
  const periodic = { name: 'Costs', prompt: 'Review the bill.', ...limits, ...extra };
  const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [periodic], state: store(fired(at)), now: t(now), log });
  return due;
};

describe('the schema: monthDay and dayHour', () => {
  test('monthDay is a whole number from 1 to 28, read onto the periodic', () => {
    for (const n of [1, 5, 28]) {
      const read = readConfig(file({ monthDay: n }));
      assert.ok(read.ok, JSON.stringify(read));
      assert.deepEqual(read.config.periodics, [{ name: 'Costs', prompt: 'Review the bill.', monthDay: n }]);
    }
    for (const n of [0, 29, 31, -1, 1.5, '5', { count: 5 }]) {
      const read = readConfig(file({ monthDay: n }));
      assert.ok(!read.ok, `monthDay ${JSON.stringify(n)}`);
      assert.match(read.fault, /when\.monthDay/);
    }
  });

  test('dayHour is a whole number from 0 to 23, read onto the periodic', () => {
    for (const n of [0, 4, 23]) {
      const read = readConfig(file({ dayHour: n }));
      assert.ok(read.ok, JSON.stringify(read));
      assert.deepEqual(read.config.periodics, [{ name: 'Costs', prompt: 'Review the bill.', dayHour: n }]);
    }
    for (const n of [-1, 24, 4.5, '4', { count: 4 }]) {
      const read = readConfig(file({ dayHour: n }));
      assert.ok(!read.ok, `dayHour ${JSON.stringify(n)}`);
      assert.match(read.fault, /when\.dayHour/);
    }
  });

  test('both together, and with counts and gapHours, are taken', () => {
    const read = readConfig(file({ monthDay: 5, dayHour: 9, merges: 3 }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.config.periodics, [{ name: 'Costs', prompt: 'Review the bill.', monthDay: 5, dayHour: 9, counts: { merges: 3 } }]);
  });

  test('neither sits beside days or hours', () => {
    for (const when of [{ monthDay: 5, days: 30 }, { monthDay: 5, hours: 6 }, { dayHour: 4, days: 1 }, { dayHour: 4, hours: 24 }, { monthDay: 5, dayHour: 4, days: 30 }]) {
      const read = readConfig(file(when));
      assert.ok(!read.ok, JSON.stringify(when));
      assert.match(read.fault, /when\.(monthDay|dayHour): .*days or hours/, JSON.stringify(when));
    }
  });
});

describe('latestCalendarTime', () => {
  test('the latest such time that has passed, in UTC', () => {
    const now = t('2026-12-05T03:00:00Z');
    assert.equal(latestCalendarTime({ monthDay: 5 }, now), t('2026-12-05T00:00:00Z'));
    assert.equal(latestCalendarTime({ monthDay: 6 }, now), t('2026-11-06T00:00:00Z'));
    assert.equal(latestCalendarTime({ dayHour: 3 }, now), t('2026-12-05T03:00:00Z'), 'a time that has just come is passed');
    assert.equal(latestCalendarTime({ dayHour: 4 }, now), t('2026-12-04T04:00:00Z'));
    assert.equal(latestCalendarTime({ monthDay: 5, dayHour: 9 }, now), t('2026-11-05T09:00:00Z'));
    assert.equal(latestCalendarTime({ monthDay: 20 }, t('2026-01-10T00:00:00Z')), t('2025-12-20T00:00:00Z'), 'back across a year');
  });
});

describe('duePeriodics: a calendar limit', () => {
  test('monthDay 5 after a fire on 5 November fires on the first sweep at or after 5 December 00:00 UTC, not before it', async () => {
    const at = '2026-11-05T00:10:00Z';
    assert.equal((await dueAt({ monthDay: 5 }, at, '2026-12-04T23:00:00Z')).length, 0);
    assert.equal((await dueAt({ monthDay: 5 }, at, '2026-12-04T23:45:00Z')).length, 0, 'no grace before the day');
    const due = await dueAt({ monthDay: 5 }, at, '2026-12-05T00:00:00Z');
    assert.equal(due.length, 1);
    assert.deepEqual(due[0]?.by, { monthDay: 5 });
    assert.equal(due[0]?.due, t('2026-12-05T00:00:00Z'));
  });

  test('monthDay fires once in a calendar month', async () => {
    const at = '2026-12-05T00:05:00Z';
    for (const now of ['2026-12-05T01:00:00Z', '2026-12-05T23:00:00Z', '2026-12-20T12:00:00Z', '2027-01-04T23:00:00Z']) {
      assert.equal((await dueAt({ monthDay: 5 }, at, now)).length, 0, now);
    }
    assert.equal((await dueAt({ monthDay: 5 }, at, '2027-01-05T00:00:00Z')).length, 1);
  });

  test('dayHour 4 fires on the first sweep at or after 04:00 UTC each day, once a day', async () => {
    const at = '2026-12-03T04:02:00Z';
    assert.equal((await dueAt({ dayHour: 4 }, at, '2026-12-04T03:00:00Z')).length, 0);
    assert.equal((await dueAt({ dayHour: 4 }, at, '2026-12-04T03:50:00Z')).length, 0, 'no grace before the hour');
    const due = await dueAt({ dayHour: 4 }, at, '2026-12-04T04:00:00Z');
    assert.equal(due.length, 1);
    assert.deepEqual(due[0]?.by, { dayHour: 4 });
    for (const now of ['2026-12-04T05:00:00Z', '2026-12-04T23:00:00Z', '2026-12-05T03:00:00Z']) {
      assert.equal((await dueAt({ dayHour: 4 }, '2026-12-04T04:03:00Z', now)).length, 0, now);
    }
  });

  test('monthDay 5 with dayHour 9 fires on the first sweep at or after 09:00 UTC on the 5th, once a month', async () => {
    const at = '2026-11-05T09:01:00Z';
    for (const now of ['2026-12-05T00:00:00Z', '2026-12-05T08:00:00Z']) {
      assert.equal((await dueAt({ monthDay: 5, dayHour: 9 }, at, now)).length, 0, now);
    }
    const due = await dueAt({ monthDay: 5, dayHour: 9 }, at, '2026-12-05T09:00:00Z');
    assert.deepEqual(due[0]?.by, { monthDay: 5, dayHour: 9 });
    for (const now of ['2026-12-05T10:00:00Z', '2026-12-06T09:00:00Z', '2027-01-05T08:00:00Z']) {
      assert.equal((await dueAt({ monthDay: 5, dayHour: 9 }, '2026-12-05T09:02:00Z', now)).length, 0, now);
    }
  });

  test('with no sweep at the time, each form fires on the first sweep after it', async () => {
    assert.equal((await dueAt({ monthDay: 5 }, '2026-11-05T00:10:00Z', '2026-12-07T15:00:00Z')).length, 1);
    assert.equal((await dueAt({ dayHour: 4 }, '2026-12-03T04:02:00Z', '2026-12-04T11:00:00Z')).length, 1);
    assert.equal((await dueAt({ monthDay: 5, dayHour: 9 }, '2026-11-05T09:01:00Z', '2026-12-06T01:00:00Z')).length, 1);
  });

  test('one first read after its time waits for that time to come round again', async () => {
    const baseline = (at: string) => ({ Costs: { at, session: null, baseline: true } });
    const read = async (limits: Record<string, unknown>, at: string, now: string) =>
      (await duePeriodics({ repo: REPO, busy: finished, periodics: [{ name: 'Costs', prompt: 'p', ...limits }], state: store(baseline(at)), now: t(now), log })).due.length;
    assert.equal(await read({ monthDay: 5 }, '2026-11-10T12:00:00Z', '2026-11-30T12:00:00Z'), 0);
    assert.equal(await read({ monthDay: 5 }, '2026-11-10T12:00:00Z', '2026-12-04T23:00:00Z'), 0);
    assert.equal(await read({ monthDay: 5 }, '2026-11-10T12:00:00Z', '2026-12-05T00:00:00Z'), 1);
    assert.equal(await read({ dayHour: 4 }, '2026-12-03T10:00:00Z', '2026-12-03T23:00:00Z'), 0);
    assert.equal(await read({ dayHour: 4 }, '2026-12-03T10:00:00Z', '2026-12-04T04:00:00Z'), 1);
  });

  test('a count beside it fires when reached, and that fire does not stop the fire at the limit\'s own time', async () => {
    const counted = { counts: { merges: 2 } };
    const item = (n: number) => ({ number: n, title: `PR ${n}`, at: '2026-11-20T00:00:00Z' });
    const window = async () => [item(1), item(2)];
    const byCount = await duePeriodics({ repo: REPO, busy: finished, periodics: [{ name: 'Costs', prompt: 'p', monthDay: 5, ...counted }], state: store(fired('2026-11-05T00:10:00Z')), now: t('2026-11-20T00:00:00Z'), log, window, event: 'merges' });
    assert.equal(byCount.due.length, 1);
    assert.deepEqual(byCount.due[0]?.by, { count: 'merges', number: 2 });
    const none = async () => [];
    const onTheDay = await duePeriodics({ repo: REPO, busy: finished, periodics: [{ name: 'Costs', prompt: 'p', monthDay: 5, ...counted }], state: store(fired('2026-11-20T00:05:00Z')), now: t('2026-12-05T00:00:00Z'), log, window: none });
    assert.equal(onTheDay.due.length, 1);
    assert.deepEqual(onTheDay.due[0]?.by, { monthDay: 5 });
    const before = await duePeriodics({ repo: REPO, busy: finished, periodics: [{ name: 'Costs', prompt: 'p', monthDay: 5, ...counted }], state: store(fired('2026-11-20T00:05:00Z')), now: t('2026-12-04T12:00:00Z'), log, window: none });
    assert.equal(before.due.length, 0);
  });

  test('gapHours holds a fire at the calendar time until the gap ends', async () => {
    const gap = { gapHours: 6 };
    assert.equal((await dueAt({ dayHour: 4 }, '2026-12-04T01:00:00Z', '2026-12-04T05:00:00Z', gap)).length, 0);
    assert.equal((await dueAt({ dayHour: 4 }, '2026-12-04T01:00:00Z', '2026-12-04T07:00:00Z', gap)).length, 1);
  });
});

describe('the heartbeat line for a calendar limit', () => {
  test('names the limit, and reads back as written', () => {
    const body = `${HEARTBEAT_MARKER}\n`;
    for (const by of [{ monthDay: 5 }, { dayHour: 4 }, { monthDay: 5, dayHour: 9 }] as const) {
      const stamped = stampHeartbeat(body, { periodics: [{ name: 'Costs', at: '2026-12-05T00:03:00.000Z', by, session: 'session_x', state: 'open' }] });
      assert.deepEqual(readHeartbeat(stamped).periodics[0]?.by, by, stamped);
    }
    assert.match(stampHeartbeat(body, { periodics: [{ name: 'Costs', at: '2026-12-05T00:03:00.000Z', by: { monthDay: 5 }, session: 'session_x', state: 'open' }] }), /by its month day limit of day 5,/);
    assert.match(stampHeartbeat(body, { periodics: [{ name: 'Costs', at: '2026-12-05T04:03:00.000Z', by: { dayHour: 4 }, session: 'session_x', state: 'open' }] }), /by its day hour limit of 04:00 UTC,/);
    assert.match(stampHeartbeat(body, { periodics: [{ name: 'Costs', at: '2026-12-05T09:03:00.000Z', by: { monthDay: 5, dayHour: 9 }, session: 'session_x', state: 'open' }] }), /by its month day limit of day 5 at 09:00 UTC,/);
  });
});

describe('the heartbeat check for a calendar limit', () => {
  const config = (when: Record<string, unknown>) => JSON.stringify({ ...BASE, heartbeat: { issue: 412 }, periodics: { sessions: { Costs: { prompt: 'p', when } } } });

  test('the check config keeps a periodic with a calendar limit', () => {
    const read = checker.checkConfigOf(config({ monthDay: 5, dayHour: 9 }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.config.periodics, [{ name: 'Costs', monthDay: 5, dayHour: 9 }]);
  });

  const judged = async (limit: Record<string, unknown>, at: string, now: string) => {
    const beat = { periodics: [{ name: 'Costs', at, session: 'session_x', state: 'open' as const }] };
    const out = await checker.judge({ config: { issue: 412, pickupHours: null, periodics: [{ name: 'Costs', ...limit } as never] }, beat, now: t(now), toleranceHours: 3, configChanged: async () => 0 });
    return out[0] as { fresh?: string, body?: string };
  };

  test('monthDay is a limit of one calendar month', async () => {
    assert.ok((await judged({ monthDay: 5 }, '2026-11-05T00:10:00Z', '2026-12-05T03:00:00Z')).fresh);
    const late = await judged({ monthDay: 5 }, '2026-11-05T00:10:00Z', '2026-12-05T04:00:00Z');
    assert.equal(late.fresh, undefined);
    assert.match(String(late.body), /its month day limit of day 5/);
    assert.ok((await judged({ monthDay: 5, dayHour: 9 }, '2026-01-31T09:10:00Z', '2026-02-28T12:00:00Z')).fresh, 'one calendar month from the 31st ends with February');
  });

  test('a limit naming monthDay is never late before its next time comes, where February cuts a month short', async () => {
    // Read on 30 January at 06:00: day 28 at 23:00 comes next on 28 February,
    // later in the day than one calendar month, cut to the 28th, ends.
    assert.ok((await judged({ monthDay: 28, dayHour: 23 }, '2026-01-30T06:00:00Z', '2026-03-01T01:00:00Z')).fresh);
    assert.equal((await judged({ monthDay: 28, dayHour: 23 }, '2026-01-30T06:00:00Z', '2026-03-01T03:00:00Z')).fresh, undefined);
  });

  test('dayHour alone is a limit of one day', async () => {
    assert.ok((await judged({ dayHour: 4 }, '2026-12-03T04:10:00Z', '2026-12-04T07:00:00Z')).fresh);
    const late = await judged({ dayHour: 4 }, '2026-12-03T04:10:00Z', '2026-12-04T08:00:00Z');
    assert.equal(late.fresh, undefined);
    assert.match(String(late.body), /its day hour limit of 04:00 UTC/);
  });
});
