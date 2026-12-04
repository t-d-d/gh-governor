/**
 * The turn's one clock (dispatch/clock.mjs): when work of a given cost can
 * still start, and what limit a call under it gets.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEADLINE_MS, RESERVE_MS, OutOfTime, latestStart, turnClock } from '../dispatch/clock.mjs';

const NOW = Date.parse('2026-12-04T12:00:00Z');

describe('turnClock', () => {
  test('work starts while its cost still ends inside the deadline less the reserve', () => {
    let now = NOW;
    const clock = turnClock(() => now);
    const cost = 6 * 60_000;
    now = NOW + DEADLINE_MS - RESERVE_MS - cost;
    assert.equal(clock.canStart(cost), true);
    now += 1;
    assert.equal(clock.canStart(cost), false);
    assert.equal(clock.canStart(0), true, 'cheaper work still starts');
    assert.equal(clock.left(), cost - 1);
  });

  test('the latest start of work is counted from the turn\'s start, whenever it is asked', () => {
    let now = NOW;
    const clock = turnClock(() => now);
    now = NOW + 5 * 60_000;
    assert.equal(clock.latest(60_000), NOW + latestStart(60_000));
    assert.equal(latestStart(60_000), DEADLINE_MS - RESERVE_MS - 60_000);
  });

  test('a call runs under the shortest of its own limit, its until and the time left', async () => {
    let now = NOW;
    const clock = turnClock(() => now);
    now = NOW + DEADLINE_MS - RESERVE_MS - 5;
    await assert.rejects(clock.within(() => new Promise(() => {}), 'Slow', { maxMs: 60_000 }), (error: unknown) => error instanceof OutOfTime && /the launcher for Slow ran past 5 ms/.test(String(error)));
    now = NOW;
    await assert.rejects(clock.within(() => new Promise(() => {}), 'Slow', { maxMs: 3 }), /ran past 3 ms/);
    await assert.rejects(clock.within(() => new Promise(() => {}), 'Slow', { maxMs: 60_000, until: NOW + 4 }), /ran past 4 ms/);
  });

  test('a call over its limit is aborted and told, and one with no time left never starts', async () => {
    let now = NOW;
    const clock = turnClock(() => now);
    let aborted = false;
    let over = 0;
    await assert.rejects(clock.within((signal) => { signal.addEventListener('abort', () => { aborted = true; }); return new Promise(() => {}); }, 'Hung', { maxMs: 2, onOver: () => { over += 1; } }), OutOfTime);
    assert.equal(aborted, true);
    assert.equal(over, 1);
    let begun = false;
    now = NOW + DEADLINE_MS;
    await assert.rejects(clock.within(async () => { begun = true; }, 'Late', {}), (error: unknown) => error instanceof OutOfTime && /no budget left to start Late/.test(String(error)));
    assert.equal(begun, false);
  });

  test('a call that settles in time answers as it did', async () => {
    const clock = turnClock(() => NOW);
    assert.equal(await clock.within(async () => 7, 'Quick', { maxMs: 60_000 }), 7);
    await assert.rejects(clock.within(async () => { throw new Error('refused'); }, 'Quick', {}), /refused/);
  });
});
