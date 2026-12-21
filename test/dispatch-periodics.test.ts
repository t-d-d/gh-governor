/**
 * Periodics: recurring sessions a repo lists in its config file, each with a
 * name, a prompt and a day limit. The schema and the prompt files are
 * dispatch/repo-config.mjs's; when one is due, its record and the line
 * governor writes under its prompt are dispatch/periodics.mjs's. The turn
 * that starts them is in test/dispatch-turn.test.ts.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG_PATH, GENERIC_SWITCHES, readConfig, resolveFiles } from '../dispatch/repo-config.mjs';
import { DAY_MS, HOUR_MS, LISTED_MAX, SWEEP_GRACE_MS, duePeriodics, logNotStarted, periodicPrompt, windowOf } from '../dispatch/periodics.mjs';
import { factoryFile } from './helpers/factory.ts';
import { githubReader } from '../scripts/lib/github-app.mjs';

const BASE = { runsOn: { environment: 'env_01ASK' } };
const RETRO = { name: 'Weekly retro', prompt: 'Run a retro over the week.', days: 7 };
/**
 * Periodics as the file holds them: each keyed by its name, which the entry
 * no longer sets, with its time limit and counts in `when`.
 */
const keyed = (list: Array<Record<string, unknown>>) => Object.fromEntries(list.map(({ name, days, hours, counts, ...entry }) => {
  const when = { ...(days === undefined ? {} : { days }), ...(hours === undefined ? {} : { hours }), ...(counts as object | undefined) };
  return [name, { ...entry, ...(Object.keys(when).length === 0 ? {} : { when }) }];
}));
/** A file turning periodics on: `periodics` a list of periodics, each with its name, or the section itself. */
const file = ({ periodics = [RETRO], ...over }: Record<string, unknown>) => JSON.stringify({ ...BASE, periodics: Array.isArray(periodics) ? { sessions: keyed(periodics) } : periodics, ...over });
const NOW = Date.parse('2026-10-27T12:00:00Z');
const REPO = 'acme/factory';

describe('the config file\'s periodics', () => {
  test('periodics is a switch', () => {
    assert.ok(GENERIC_SWITCHES.includes('periodics'));
  });

  test('a periodic has a name, its key in periodics.sessions, a prompt and a day limit', () => {
    const read = readConfig(file({}));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.config.periodics, [RETRO]);
  });

  test('with the section on, the file lists at least one periodic', () => {
    for (const periodics of [{}, { sessions: {} }]) {
      const read = readConfig(file({ periodics }));
      assert.ok(!read.ok, JSON.stringify(periodics));
      assert.match(read.fault, /periodics\.sessions: periodics is on/);
    }
  });

  test('with the section off or missing, the file needs none', () => {
    for (const over of [{}, { periodics: { enabled: false } }]) {
      const read = readConfig(JSON.stringify({ ...BASE, ...over }));
      assert.ok(read.ok, JSON.stringify(read));
      assert.equal(read.config.features.periodics, false);
      assert.deepEqual(read.config.periodics, []);
    }
  });

  test('periodics are keyed by name, in the order of their keys, and an entry that sets name is refused', () => {
    const daily = { name: 'Daily', prompt: 'x', days: 1 };
    const read = readConfig(file({ periodics: [RETRO, daily] }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.config.periodics, [RETRO, daily]);
    const named = readConfig(file({ periodics: { sessions: { 'Weekly retro': { name: RETRO.name, prompt: RETRO.prompt, when: { days: 7 } } } } }));
    assert.ok(!named.ok);
    assert.match(named.fault, /periodics\.sessions\.Weekly retro: Unrecognized key: "name"/);
  });

  test('a periodic may still be named Code review, as the kind of name keeps its rules', () => {
    const read = readConfig(file({ periodics: [{ ...RETRO, name: 'Code review' }] }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.equal(read.config.periodics[0]?.name, 'Code review');
  });

  test('a time limit is days or hours in when, each a whole number of at least one', () => {
    for (const key of ['days', 'hours']) {
      for (const n of [0, -1, 1.5, '7', null]) {
        const read = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { [key]: n } } } } }));
        assert.ok(!read.ok, `${key}: ${String(n)}`);
        assert.match(read.fault, new RegExp(`when\\.${key}`), `${key}: ${String(n)}`);
      }
      const text = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { [key]: '7' } } } } }));
      assert.ok(!text.ok);
      assert.match(text.fault, new RegExp(`when\\.${key}: .*whole number of at least one, or \\{ "count": <number> \\}`), 'a value of the wrong type is told both forms');
      const read = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { [key]: 1 } } } } }));
      assert.ok(read.ok, JSON.stringify(read));
      assert.deepEqual(read.config.periodics, [{ name: 'R', prompt: 'p', [key]: 1 }]);
    }
  });

  test('when names at most one of days and hours: both is refused, naming when.hours', () => {
    const both = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { days: 1, hours: 6 } } } } }));
    assert.ok(!both.ok);
    assert.match(both.fault, /periodics\.sessions\.R\.when\.hours: .*days and hours/);
  });

  test('when may hold counts alone, with no time limit', () => {
    const read = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { merges: 3 } } } } }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.config.periodics, [{ name: 'R', prompt: 'p', counts: { merges: 3 } }]);
  });

  test('when holds at least one limit: an empty when, or none, is refused, naming when', () => {
    const empty = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: {} } } } }));
    assert.ok(!empty.ok);
    assert.match(empty.fault, /periodics\.sessions\.R\.when: .*at least one limit/);
    const missing = readConfig(file({ periodics: { sessions: { R: { prompt: 'p' } } } }));
    assert.ok(!missing.ok);
    assert.match(missing.fault, /periodics\.sessions\.R\.when/);
  });

  test('the number form and the count form of every limit read the same', () => {
    for (const key of ['days', 'hours', 'merges', 'issuesOpened', 'issuesClosed']) {
      const time = key === 'days' || key === 'hours' ? {} : { days: 7 };
      const bare = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { ...time, [key]: 5 } } } } }));
      const counted = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { ...time, [key]: { count: 5 } } } } } }));
      assert.ok(bare.ok && counted.ok, `${key}: ${JSON.stringify([bare, counted])}`);
      assert.deepEqual(counted.config.periodics, bare.config.periodics, key);
      // Only merges takes paths (test/periodics-paths.test.ts).
      for (const bad of [{ count: 0 }, { count: 1.5 }, { count: '5' }, {}, ...(key === 'merges' ? [] : [{ count: 5, paths: ['x/**'] }])]) {
        const read = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { ...time, [key]: bad } } } } }));
        assert.ok(!read.ok, `${key}: ${JSON.stringify(bad)}`);
        assert.match(read.fault, new RegExp(`when\\.${key}`), `${key}: ${JSON.stringify(bad)}`);
      }
    }
  });

  test('days or counts beside prompt are retired keys, and refused by name', () => {
    for (const [key, value] of [['days', 7], ['counts', { merges: 3 }]] as const) {
      const read = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { days: 7 }, [key]: value } } } }));
      assert.ok(!read.ok, key);
      assert.match(read.fault, new RegExp(`periodics\\.sessions\\.R: Unrecognized key: "${key}"`), key);
    }
  });

  test('a file whose periodic sets days and merges in when reads them as a day limit and a count', () => {
    const read = readConfig(file({ periodics: { sessions: { R: { prompt: 'p', when: { days: 7, merges: 10 } } } } }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.config.periodics, [{ name: 'R', prompt: 'p', days: 7, counts: { merges: 10 } }]);
  });

  test('a periodic may name the claude.ai connectors its session needs: one or more distinct names', () => {
    const read = readConfig(file({ periodics: [{ ...RETRO, runsOn: { connectors: ['feed_prod', 'gmail-2'] } }] }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.config.periodics, [{ ...RETRO, connectors: ['feed_prod', 'gmail-2'] }]);
    for (const connectors of [[], ['feed_prod', 'feed_prod'], ['feed prod'], ['feed.prod'], [''], 'feed_prod', [7], {}]) {
      const bad = readConfig(file({ periodics: [{ ...RETRO, runsOn: { connectors } }] }));
      assert.ok(!bad.ok, JSON.stringify(connectors));
      assert.match(bad.fault, /connectors/, JSON.stringify(connectors));
    }
  });

  test('a name is one line, with no space at either end, and the prompt is text or a file', () => {
    for (const periodic of [{ ...RETRO, name: '' }, { ...RETRO, name: 'Weekly\nretro' }, { ...RETRO, name: ' Weekly retro' }, { ...RETRO, name: 'x'.repeat(101) }, { ...RETRO, prompt: '' }, { ...RETRO, prompt: { path: 'x.md' } }, { ...RETRO, prompt: { file: '../x.md' } }, { ...RETRO, extra: true }]) {
      assert.ok(!readConfig(file({ periodics: [periodic] })).ok, JSON.stringify(periodic));
    }
    assert.ok(readConfig(file({ periodics: [{ ...RETRO, prompt: { file: '.claude/retro.md' } }] })).ok);
  });

  test('a prompt file is read from the default branch, and a missing or empty one is a fault naming the periodic and path', async () => {
    const read = readConfig(file({ periodics: [{ ...RETRO, prompt: { file: '.claude/retro.md' } }] }));
    assert.ok(read.ok);
    const files: Record<string, string | null> = { '.claude/retro.md': '---\nname: retro\n---\n\nRun the retro.\n' };
    const resolved = await resolveFiles(read.config, async (path) => files[path] ?? null);
    assert.ok(resolved.ok, JSON.stringify(resolved));
    assert.deepEqual(resolved.config.periodics, [{ ...RETRO, prompt: 'Run the retro.' }]);
    for (const text of [null, '   \n']) {
      files['.claude/retro.md'] = text;
      const bad = await resolveFiles(read.config, async (path) => files[path] ?? null);
      assert.ok(!bad.ok);
      assert.match(bad.fault, /periodics\.sessions\.Weekly retro\.prompt: \.claude\/retro\.md is (not on the default branch|empty)/);
    }
  });

  test('a read that fails is no missing file: it throws', async () => {
    const read = readConfig(file({ periodics: [{ ...RETRO, prompt: { file: '.claude/retro.md' } }] }));
    assert.ok(read.ok);
    await assert.rejects(resolveFiles(read.config, async () => { throw new Error('502'); }), /502/);
  });

  test('a periodic may add a limit for merges, issues opened and issues closed, each a whole number of at least one, and a minimum gap in hours', () => {
    const counted = { ...RETRO, counts: { merges: 20, issuesOpened: 5, issuesClosed: 1 }, gapHours: 4 };
    const read = readConfig(file({ periodics: [counted] }));
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.config.periodics, [counted]);
    for (const periodic of [
      { ...RETRO, counts: { merges: 0 } },
      { ...RETRO, counts: { merges: 1.5 } },
      { ...RETRO, counts: { merges: '20' } },
      { ...RETRO, counts: { pushes: 3 } },
      { ...RETRO, gapHours: 0 },
      { ...RETRO, gapHours: 2.5 },
    ]) {
      assert.ok(!readConfig(file({ periodics: [periodic] })).ok, JSON.stringify(periodic));
    }
  });

  test('the factory turns periodics on', () => {
    const read = readConfig(factoryFile(CONFIG_PATH));
    assert.ok(read.ok);
    assert.equal(read.config.features.periodics, true);
    assert.ok(read.config.periodics.length > 0);
  });
});

describe('periodicPrompt', () => {
  test('the periodic\'s prompt, then a line giving the last fire\'s time', () => {
    const text = periodicPrompt('Run a retro.', { at: '2026-10-20T12:00:00.000Z', session: 'https://claude.ai/code/session_01OLD', baseline: false });
    assert.equal(text, 'Run a retro.\n\nThis periodic last fired at 2026-10-20T12:00:00.000Z.');
  });

  test('a record from before the deploy that carries nothing reads as a last fire at its time', () => {
    const old = { at: '2026-10-20T12:00:00.000Z', session: null, baseline: false, nothing: true, lastRun: '2026-10-13T12:00:00.000Z' };
    const text = periodicPrompt('Review.', old);
    assert.equal(text, 'Review.\n\nThis periodic last fired at 2026-10-20T12:00:00.000Z.');
  });

  test('then what was counted since the last fire\'s time, each item by number and title', () => {
    const text = periodicPrompt('Review.', { at: '2026-10-20T12:00:00.000Z', session: 's', baseline: false }, {
      merges: [{ number: 12, title: 'Grant the role', at: '2026-10-21T00:00:00Z' }, { number: 15, title: 'Two\nlines', at: '2026-10-22T00:00:00Z' }],
      issuesOpened: [],
    });
    assert.equal(text, [
      'Review.',
      '',
      'This periodic last fired at 2026-10-20T12:00:00.000Z.',
      '',
      'Pull requests merged into the default branch since 2026-10-20T12:00:00.000Z: 2',
      '- #12 Grant the role',
      '- #15 Two lines',
      '',
      'Issues opened since 2026-10-20T12:00:00.000Z: none',
    ].join('\n'));
  });

  test('a long list stops at its limit and says how many more', () => {
    const merges = Array.from({ length: LISTED_MAX + 3 }, (_, i) => ({ number: i + 1, title: `PR ${i + 1}`, at: '2026-10-21T00:00:00Z' }));
    const text = periodicPrompt('Review.', { at: '2026-10-20T12:00:00.000Z', session: 's', baseline: false }, { merges });
    assert.match(text, new RegExp(`: ${LISTED_MAX + 3}\n`));
    assert.ok(text.includes(`- #${LISTED_MAX} PR ${LISTED_MAX}\n- and 3 more`));
    assert.ok(!text.includes(`#${LISTED_MAX + 1} `));
  });

  test('or saying this is the first run and when the record starts, where the record is the baseline', () => {
    const text = periodicPrompt('Run a retro.', { at: '2026-10-20T12:00:00.000Z', session: null, baseline: true });
    assert.equal(text, 'Run a retro.\n\nThis is the first run of this periodic that governor has a record of. The record starts at 2026-10-20T12:00:00.000Z.');
  });
});

type Record_ = { at: string; session: string | null; baseline: boolean };
/** A record written before a time limit always started a session, by a day limit that came due on empty windows. */
type OldRecord = Record_ & { nothing: true; lastRun?: string };

/** No last run's session is in the middle of a turn. */
const finished = async () => false;

/** The state table's periodic records, with the table's conditional write. */
const store = (initial: Record<string, Record_ | OldRecord | Error> = {}) => {
  const records = new Map<string, Record_ | Error>(Object.entries(initial));
  const writes: Array<{ name: string; record: Record_ }> = [];
  return {
    records,
    writes,
    periodic: async (_repo: string, name: string) => {
      const held = records.get(name);
      if (held instanceof Error) throw held;
      return held ?? null;
    },
    recordPeriodic: async (_repo: string, name: string, read: Record_ | null, record: Record_) => {
      const held = records.get(name) ?? null;
      if (JSON.stringify(held) !== JSON.stringify(read)) return false;
      records.set(name, record);
      writes.push({ name, record });
      return true;
    },
  };
};

describe('duePeriodics', () => {
  const ago = (days: number) => new Date(NOW - days * DAY_MS).toISOString();
  const logged: Array<Record<string, unknown>> = [];
  const log = (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); };

  test('one past its day limit since its last fire is due; one inside it is not', async () => {
    const state = store({ 'Weekly retro': { at: ago(7), session: 's', baseline: false }, Daily: { at: ago(0.5), session: 's', baseline: false } });
    const { due, unread } = await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO, { name: 'Daily', prompt: 'x', days: 1 }], state, now: NOW, log });
    assert.deepEqual(due.map((d) => d.periodic.name), ['Weekly retro']);
    assert.equal(due[0]?.due, NOW);
    assert.deepEqual(unread, []);
    assert.deepEqual(state.writes, []);
  });

  // The record holds the launch's time, minutes after the sweep read it.
  // The sweep a day limit later reads it a little short of the limit, and
  // must still fire it, or each run slips a sweep and the slips add up.
  test('the sweep nearest the day limit fires it: within half the hourly interval, never earlier', async () => {
    const minutes = (n: number) => n * 60 * 1000;
    const recordedAgo = (short: number) => store({ 'Weekly retro': { at: new Date(NOW - 7 * DAY_MS + minutes(short)).toISOString(), session: 's', baseline: false } });
    const dueAt = async (short: number) => (await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO], state: recordedAgo(short), now: NOW, log })).due.length;
    assert.equal(await dueAt(5), 1, 'the launch landed minutes after its sweep read it');
    assert.equal(await dueAt(30), 1);
    assert.equal(await dueAt(31), 0, 'the sweep after is nearer');
    assert.equal(await dueAt(60), 0, 'the sweep an hour before the limit does not fire it');
    assert.equal(SWEEP_GRACE_MS, minutes(30));
  });

  test('an hours limit is due on the sweep nearest that many hours after its last fire, by the same grace, and names itself as what brought it due', async () => {
    const minutes = (n: number) => n * 60 * 1000;
    const SIX = { name: 'Six hourly', prompt: 'Look around.', hours: 6 };
    const recordedAgo = (short: number) => store({ 'Six hourly': { at: new Date(NOW - 6 * HOUR_MS + minutes(short)).toISOString(), session: 's', baseline: false } });
    const dueAt = async (short: number) => (await duePeriodics({ repo: REPO, busy: finished, periodics: [SIX], state: recordedAgo(short), now: NOW, log })).due;
    const due = await dueAt(5);
    assert.equal(due.length, 1, 'the launch landed minutes after its sweep read it');
    assert.deepEqual(due[0]?.by, { hours: 6 });
    assert.equal(due[0]?.due, NOW + minutes(5), 'due at its limit, which the sweep reads a little early');
    assert.equal((await dueAt(30)).length, 1);
    assert.equal((await dueAt(31)).length, 0, 'the sweep after is nearer');
    assert.equal((await dueAt(60)).length, 0, 'the sweep an hour before the limit does not fire it');
  });

  test('with no record, the baseline is now, and nothing is due', async () => {
    const state = store();
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO], state, now: NOW, log });
    assert.deepEqual(due, []);
    assert.deepEqual(state.writes, [{ name: 'Weekly retro', record: { at: new Date(NOW).toISOString(), session: null, baseline: true } }]);
  });

  test('a baseline written comes back as a first-read heartbeat line, with no session; one another turn wrote first does not', async () => {
    const { beats } = await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO], state: store(), now: NOW, log });
    assert.deepEqual(beats, [{ name: 'Weekly retro', at: new Date(NOW).toISOString(), session: null, state: 'not fired' }]);
    const raced = { ...store(), recordPeriodic: async () => false };
    assert.deepEqual((await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO], state: raced, now: NOW, log })).beats, []);
  });

  test('on the sweep, a baseline not yet due comes back as its first-read line again, at the baseline\'s time; an event\'s turn does not resend it', async () => {
    const baseline = { at: ago(2), session: null, baseline: true };
    const { due, beats } = await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO], state: store({ 'Weekly retro': baseline }), now: NOW, log });
    assert.deepEqual(due, []);
    assert.deepEqual(beats, [{ name: 'Weekly retro', at: baseline.at, session: null, state: 'not fired' }]);
    const counted = { ...RETRO, counts: { merges: 3 } };
    const event = await duePeriodics({ repo: REPO, busy: finished, periodics: [counted], state: store({ 'Weekly retro': baseline }), now: NOW, log, window: async () => [], event: 'merges' });
    assert.deepEqual(event.beats, []);
  });

  test('a read that fails refuses that periodic, and is never a missing record', async () => {
    const state = store({ 'Weekly retro': new Error('AccessDeniedException'), Daily: { at: ago(2), session: 's', baseline: false } });
    const { due, unread } = await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO, { name: 'Daily', prompt: 'x', days: 1 }], state, now: NOW, log });
    assert.deepEqual(due.map((d) => d.periodic.name), ['Daily']);
    assert.deepEqual(state.writes, []);
    assert.equal(unread.length, 1);
    assert.match(unread[0]!.error, /Weekly retro.*AccessDeniedException/);
  });

  test('a baseline write that fails is logged, and nothing starts', async () => {
    const state = { ...store(), recordPeriodic: async () => { throw new Error('ProvisionedThroughputExceeded'); } };
    logged.length = 0;
    const { due, unread } = await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO], state, now: NOW, log });
    assert.deepEqual(due, []);
    assert.equal(unread.length, 1);
    assert.ok(logged.some((l) => l.level === 'error' && /ProvisionedThroughputExceeded/.test(String(l.error))));
  });
});

describe('duePeriodics — counts and the minimum gap', () => {
  const ago = (days: number) => new Date(NOW - days * DAY_MS).toISOString();
  const hoursAgo = (hours: number) => new Date(NOW - hours * HOUR_MS).toISOString();
  const logged: Array<Record<string, unknown>> = [];
  const log = (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); };
  const REVIEW = { name: 'Code review', prompt: 'Review the merges.', days: 7, counts: { merges: 3 }, gapHours: 4 };
  const item = (number: number) => ({ number, title: `Item ${number}`, at: hoursAgo(1) });
  /** A window over fixed lists, recording each read. */
  const windows = (lists: Partial<Record<string, ReturnType<typeof item>[]>>) => {
    const reads: Array<{ kind: string; since: string }> = [];
    return { reads, window: async (kind: string, since: string) => { reads.push({ kind, since }); return lists[kind] ?? []; } };
  };

  test('an event fires a periodic once its count since the last fire reaches its number', async () => {
    const state = store({ 'Code review': { at: ago(1), session: 's', baseline: false } });
    const short = windows({ merges: [item(1), item(2)] });
    assert.deepEqual((await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state, now: NOW, log, window: short.window, event: 'merges' })).due, []);
    assert.deepEqual(short.reads, [{ kind: 'merges', since: ago(1) }], 'read afresh, since the last fire');
    const reached = windows({ merges: [item(1), item(2), item(3)] });
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state, now: NOW, log, window: reached.window, event: 'merges' });
    assert.deepEqual(due.map((d) => [d.periodic.name, d.windows]), [['Code review', { merges: [item(1), item(2), item(3)] }]]);
    assert.deepEqual(state.writes, []);
  });

  test('an event reads only the periodics that count its kind, and no day limit', async () => {
    const state = store({ 'Weekly retro': { at: ago(9), session: 's', baseline: false }, 'Code review': { at: ago(9), session: 's', baseline: false } });
    const read = windows({});
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO, REVIEW], state, now: NOW, log, window: read.window, event: 'issuesOpened' });
    assert.deepEqual(due, []);
    assert.deepEqual(read.reads, []);
    assert.deepEqual(state.writes, []);
  });

  test('once one count fires it, the prompt reads every count it keeps', async () => {
    const both = { ...REVIEW, counts: { merges: 3, issuesClosed: 10 } };
    const state = store({ 'Code review': { at: ago(1), session: 's', baseline: false } });
    const read = windows({ merges: [item(1), item(2), item(3)], issuesClosed: [item(4)] });
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [both], state, now: NOW, log, window: read.window, event: 'merges' });
    assert.deepEqual(due[0]?.windows, { merges: [item(1), item(2), item(3)], issuesClosed: [item(4)] });
  });

  test('a periodic never fires inside its minimum gap, and a count reached there fires on the first event or sweep after it', async () => {
    const reached = windows({ merges: [item(1), item(2), item(3)] });
    const inside = store({ 'Code review': { at: hoursAgo(3), session: 's', baseline: false } });
    assert.deepEqual((await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state: inside, now: NOW, log, window: reached.window, event: 'merges' })).due, []);
    assert.deepEqual((await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state: inside, now: NOW, log, window: reached.window })).due, []);
    assert.deepEqual(reached.reads, [], 'nothing read inside the gap');
    const after = store({ 'Code review': { at: hoursAgo(4), session: 's', baseline: false } });
    assert.equal((await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state: after, now: NOW, log, window: reached.window })).due.length, 1, 'the sweep after the gap');
    assert.equal((await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state: after, now: NOW, log, window: reached.window, event: 'merges' })).due.length, 1, 'the event after the gap');
  });

  test('a record from before the deploy that carries nothing is a last fire at its time: the gap runs from it, not from its lastRun', async () => {
    const reached = windows({ merges: [item(1), item(2), item(3)] });
    const inside = store({ 'Code review': { at: hoursAgo(1), session: null, baseline: false, nothing: true, lastRun: hoursAgo(25) } });
    assert.deepEqual((await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state: inside, now: NOW, log, window: reached.window, event: 'merges' })).due, [], 'inside the gap since its at');
    const long = { ...REVIEW, days: 1, gapHours: 48 };
    const after = store({ 'Code review': { at: hoursAgo(5), session: null, baseline: false, nothing: true, lastRun: hoursAgo(25) } });
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [{ ...long, gapHours: 4 }], state: after, now: NOW, log, window: reached.window, event: 'merges' });
    assert.deepEqual(due.map((d) => d.read.at), [hoursAgo(5)], 'counted from its at');
  });

  test('a due periodic with counts is stamped as of the windows\' read, so nothing that lands before its launch is lost', async () => {
    const state = store({ 'Code review': { at: ago(1), session: 's', baseline: false } });
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state, now: NOW, log, window: windows({ merges: [item(1), item(2), item(3)] }).window });
    assert.equal(due[0]?.asOf, new Date(NOW).toISOString());
    const plain = store({ 'Weekly retro': { at: ago(7), session: 's', baseline: false } });
    assert.equal((await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO], state: plain, now: NOW, log })).due[0]?.asOf, undefined, 'a day limit alone records its launch');
  });

  test('the gap holds a day limit too', async () => {
    const daily = { ...RETRO, days: 1, gapHours: 30 };
    const state = store({ 'Weekly retro': { at: hoursAgo(26), session: 's', baseline: false } });
    assert.deepEqual((await duePeriodics({ repo: REPO, busy: finished, periodics: [daily], state, now: NOW, log })).due, []);
  });

  test('the gap runs from the last fire: a baseline, which fired nothing, opens none', async () => {
    const reached = windows({ merges: [item(1), item(2), item(3)] });
    const state = store({ 'Code review': { at: hoursAgo(1), session: null, baseline: true } });
    assert.equal((await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state, now: NOW, log, window: reached.window, event: 'merges' })).due.length, 1);
  });

  test('the gap holds a count reached inside it, counted from the last fire, and the first check after it fires on the whole window', async () => {
    const reached = windows({ merges: [item(1), item(2), item(3), item(4)] });
    const inside = store({ 'Code review': { at: hoursAgo(2), session: 's', baseline: false } });
    assert.deepEqual((await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state: inside, now: NOW, log, window: reached.window, event: 'merges' })).due, []);
    const later = store({ 'Code review': { at: hoursAgo(2), session: 's', baseline: false } });
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state: later, now: NOW + 2 * HOUR_MS, log, window: reached.window, event: 'merges' });
    assert.deepEqual(due.map((d) => [d.read.at, d.windows?.merges?.length]), [[hoursAgo(2), 4]]);
    assert.deepEqual(reached.reads.map((r) => r.since), [hoursAgo(2)], 'read only after the gap, from the last fire');
  });

  test('the sweep fires a count reached before the day limit', async () => {
    const state = store({ 'Code review': { at: ago(1), session: 's', baseline: false } });
    const read = windows({ merges: [item(1), item(2), item(3)] });
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state, now: NOW, log, window: read.window });
    assert.deepEqual(due.map((d) => d.windows), [{ merges: [item(1), item(2), item(3)] }]);
  });

  test('at its day limit, a periodic with counts fires on whatever was counted, short of its number', async () => {
    const state = store({ 'Code review': { at: ago(7), session: 's', baseline: false } });
    const read = windows({ merges: [item(1)] });
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state, now: NOW, log, window: read.window });
    assert.deepEqual(due.map((d) => d.windows), [{ merges: [item(1)] }]);
    assert.deepEqual(state.writes, []);
  });

  test('at its day limit, a periodic with counts whose windows are empty is due all the same, by its day limit, and its prompt says none', async () => {
    const both = { ...REVIEW, counts: { merges: 3, issuesClosed: 2 } };
    const state = store({ 'Code review': { at: ago(7), session: 's', baseline: false } });
    const read = windows({});
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [both], state, now: NOW, log, window: read.window });
    assert.equal(due.length, 1);
    assert.deepEqual(due[0]?.by, { days: 7 });
    assert.deepEqual(due[0]?.windows, { merges: [], issuesClosed: [] });
    assert.deepEqual(state.writes, [], 'the record moves only with the launch');
    const prompt = periodicPrompt(both.prompt, due[0]!.read, due[0]!.windows);
    assert.match(prompt, new RegExp(`Pull requests merged into the default branch since ${ago(7)}: none`));
    assert.match(prompt, new RegExp(`Issues closed since ${ago(7)}: none`));
  });

  test('a periodic whose when holds counts alone is never due by time on the sweep, and fires when its count is reached', async () => {
    const counted = { name: 'Infra change', prompt: 'Look at infra.', counts: { merges: 2 } };
    const old = store({ 'Infra change': { at: ago(400), session: 's', baseline: false } });
    const short = windows({ merges: [item(1)] });
    assert.deepEqual((await duePeriodics({ repo: REPO, busy: finished, periodics: [counted], state: old, now: NOW, log, window: short.window })).due, [], 'a year on, one merge short');
    const none = windows({});
    assert.deepEqual((await duePeriodics({ repo: REPO, busy: finished, periodics: [counted], state: old, now: NOW, log, window: none.window })).due, []);
    assert.deepEqual(old.writes, [], 'and writes nothing');
    const reached = windows({ merges: [item(1), item(2)] });
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [counted], state: old, now: NOW, log, window: reached.window, event: 'merges' });
    assert.deepEqual(due.map((d) => [d.periodic.name, d.by, d.due]), [['Infra change', { count: 'merges', number: 2 }, NOW]]);
  });

  test('a periodic with only a day limit always starts, and reads no window', async () => {
    const state = store({ 'Weekly retro': { at: ago(7), session: 's', baseline: false } });
    const read = windows({});
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [RETRO], state, now: NOW, log, window: read.window });
    assert.equal(due.length, 1);
    assert.equal(due[0]?.windows, undefined);
    assert.deepEqual(read.reads, []);
  });

  test('a periodic with no limit at all, which the schema refuses, is an error, never one that is silently never due', async () => {
    const state = store({ Bare: { at: ago(400), session: 's', baseline: false } });
    await assert.rejects(duePeriodics({ repo: REPO, busy: finished, periodics: [{ name: 'Bare', prompt: 'p' }], state, now: NOW, log, window: windows({}).window }), /names no limit/);
  });

  test('with no record, an event writes the baseline and starts nothing', async () => {
    const state = store();
    const read = windows({ merges: [item(1), item(2), item(3)] });
    const { due } = await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state, now: NOW, log, window: read.window, event: 'merges' });
    assert.deepEqual(due, []);
    assert.deepEqual(state.writes, [{ name: 'Code review', record: { at: new Date(NOW).toISOString(), session: null, baseline: true } }]);
  });

  test('an event\'s baseline comes back as a first-read heartbeat line too', async () => {
    const read = windows({});
    const { beats } = await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state: store(), now: NOW, log, window: read.window, event: 'merges' });
    assert.deepEqual(beats, [{ name: 'Code review', at: new Date(NOW).toISOString(), session: null, state: 'not fired' }]);
  });

  test('a window that cannot be read refuses that periodic for the turn, and is never an empty window', async () => {
    const state = store({ 'Code review': { at: ago(7), session: 's', baseline: false } });
    logged.length = 0;
    const { due, unread } = await duePeriodics({ repo: REPO, busy: finished, periodics: [REVIEW], state, now: NOW, log, window: async () => { throw new Error('502 Bad Gateway'); } });
    assert.deepEqual(due, []);
    assert.deepEqual(state.writes, [], 'nothing written over a window it could not read');
    assert.match(unread[0]?.error ?? '', /Code review.*502/);
    assert.ok(logged.some((l) => l.event === 'dispatch-periodic-unread' && l.level === 'error'));
  });
});

describe('duePeriodics: the hold while the last run is in the middle of a turn', () => {
  const ago = (days: number) => new Date(NOW - days * DAY_MS).toISOString();
  const hoursAgo = (hours: number) => new Date(NOW - hours * HOUR_MS).toISOString();
  const logged: Array<Record<string, unknown>> = [];
  const log = (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); };
  const OLD = 'https://claude.ai/code/session_01OLD';
  const REVIEW = { name: 'Code review', prompt: 'Review the merges.', days: 7, counts: { merges: 3 } };
  const item = (number: number) => ({ number, title: `Item ${number}`, at: hoursAgo(1) });
  const merges = (n: number) => async () => Array.from({ length: n }, (_, i) => item(i + 1));
  /** Whether each session reads in the middle of a turn, recording each read. */
  const sessions = (busyOnes: string[]) => {
    const reads: string[] = [];
    return { reads, busy: async (session: string) => { reads.push(session); return busyOnes.includes(session); } };
  };

  test('a periodic due by its day limit, its last run\'s session in the middle of a turn, starts nothing and logs the fire held, naming that session', async () => {
    const state = store({ 'Weekly retro': { at: ago(7), session: OLD, baseline: false } });
    const read = sessions([OLD]);
    logged.length = 0;
    const { due, unread } = await duePeriodics({ repo: REPO, periodics: [RETRO], state, now: NOW, log, busy: read.busy });
    assert.deepEqual(due, []);
    assert.deepEqual(unread, []);
    assert.deepEqual(read.reads, [OLD]);
    assert.deepEqual(state.writes, [], 'a held fire leaves the last fire\'s time where it was');
    assert.ok(logged.some((l) => l.event === 'dispatch-periodic' && l.outcome === 'held' && l.periodic === 'Weekly retro' && l.session === OLD), JSON.stringify(logged));
  });

  test('a periodic due by its count is held too, and its count keeps growing until the first check after that turn ends fires it', async () => {
    const state = store({ 'Code review': { at: ago(1), session: OLD, baseline: false } });
    const held = sessions([OLD]);
    assert.deepEqual((await duePeriodics({ repo: REPO, periodics: [REVIEW], state, now: NOW, log, busy: held.busy, window: merges(3), event: 'merges' })).due, []);
    assert.deepEqual((await duePeriodics({ repo: REPO, periodics: [REVIEW], state, now: NOW, log, busy: held.busy, window: merges(5), event: 'merges' })).due, []);
    assert.deepEqual(state.writes, []);
    const ended = sessions([]);
    const { due } = await duePeriodics({ repo: REPO, periodics: [REVIEW], state, now: NOW, log, busy: ended.busy, window: merges(6), event: 'merges' });
    assert.deepEqual(due.map((d) => [d.periodic.name, d.windows?.merges?.length, d.read.at]), [['Code review', 6, ago(1)]], 'counted since the fire before the hold');
  });

  test('a day limit on empty windows, its last run\'s session in the middle of a turn, is held too, and writes nothing', async () => {
    const state = store({ 'Code review': { at: ago(7), session: OLD, baseline: false } });
    const read = sessions([OLD]);
    logged.length = 0;
    const { due, unread } = await duePeriodics({ repo: REPO, periodics: [REVIEW], state, now: NOW, log, busy: read.busy, window: merges(0) });
    assert.deepEqual(due, []);
    assert.deepEqual(unread, []);
    assert.deepEqual(state.writes, []);
    assert.ok(logged.some((l) => l.event === 'dispatch-periodic' && l.outcome === 'held' && l.session === OLD), JSON.stringify(logged));
  });

  test('a periodic not yet due reads no session', async () => {
    const state = store({ 'Weekly retro': { at: ago(2), session: OLD, baseline: false }, 'Code review': { at: ago(1), session: OLD, baseline: false } });
    const read = sessions([OLD]);
    await duePeriodics({ repo: REPO, periodics: [RETRO, REVIEW], state, now: NOW, log, busy: read.busy, window: merges(1) });
    assert.deepEqual(read.reads, []);
  });

  test('a run whose record has no session, from an unconfirmed launch, counts as finished', async () => {
    const state = store({ 'Weekly retro': { at: ago(7), session: null, baseline: false } });
    const read = sessions([]);
    const { due } = await duePeriodics({ repo: REPO, periodics: [RETRO], state, now: NOW, log, busy: read.busy });
    assert.equal(due.length, 1);
    assert.deepEqual(read.reads, [], 'no session to read');
  });

  test('a failed read of the session refuses that periodic for the turn, and is never taken for a finished run', async () => {
    const state = store({ 'Weekly retro': { at: ago(7), session: OLD, baseline: false }, Daily: { at: ago(2), session: null, baseline: false } });
    logged.length = 0;
    const { due, unread } = await duePeriodics({ repo: REPO, periodics: [RETRO, { name: 'Daily', prompt: 'x', days: 1 }], state, now: NOW, log, busy: async () => { throw new Error('GET /v1/code/sessions/cse_01OLD: 503'); } });
    assert.deepEqual(due.map((d) => d.periodic.name), ['Daily']);
    assert.deepEqual(state.writes, []);
    assert.match(unread[0]?.error ?? '', /Weekly retro.*503/);
    assert.ok(logged.some((l) => l.event === 'dispatch-periodic-unread' && l.level === 'error' && l.periodic === 'Weekly retro'), JSON.stringify(logged));
  });
});

describe('windowOf', () => {
  const reader = () => {
    const calls: string[] = [];
    return {
      calls,
      reader: {
        defaultBranch: async () => { calls.push('defaultBranch'); return 'trunk'; },
        mergedSince: async (base: string, since: string) => { calls.push(`merged ${base} ${since}`); return []; },
        issuesOpenedSince: async (since: string) => { calls.push(`opened ${since}`); return []; },
        issuesClosedSince: async (since: string) => { calls.push(`closed ${since}`); return []; },
        pullsOpenedSince: async (since: string) => { calls.push(`pulls ${since}`); return []; },
      },
    };
  };

  test('reads each kind through the repo\'s reader, merges into the default branch, read once', async () => {
    const { calls, reader: r } = reader();
    const window = windowOf(r);
    await window('merges', 'T1');
    await window('merges', 'T2');
    await window('issuesOpened', 'T1');
    await window('issuesClosed', 'T1');
    await window('pullsOpened', 'T1');
    assert.deepEqual(calls, ['defaultBranch', 'merged trunk T1', 'merged trunk T2', 'opened T1', 'closed T1', 'pulls T1']);
  });

  test('given trust.auto, the issue and opened pull request reads keep only what its authors opened; merges are not judged', async () => {
    const asked: string[] = [];
    const r = {
      defaultBranch: async () => 'trunk',
      mergedSince: async (_base: string, _since: string, ...rest: unknown[]) => { asked.push(`merged ${JSON.stringify(rest)}`); return []; },
      issuesOpenedSince: async (_since: string, by?: readonly string[]) => { asked.push(`opened ${JSON.stringify(by)}`); return []; },
      issuesClosedSince: async (_since: string, by?: readonly string[]) => { asked.push(`closed ${JSON.stringify(by)}`); return []; },
      pullsOpenedSince: async (_since: string, by?: readonly string[]) => { asked.push(`pulls ${JSON.stringify(by)}`); return []; },
    };
    const window = windowOf(r, 'main', ['OWNER']);
    await window('merges', 'T1');
    await window('issuesOpened', 'T1');
    await window('issuesClosed', 'T1');
    await window('pullsOpened', 'T1');
    assert.deepEqual(asked, ['merged []', 'opened ["OWNER"]', 'closed ["OWNER"]', 'pulls ["OWNER"]']);
  });

  test('an issue a NONE author opened neither brings a periodic due nor appears in its prompt; merges count as before', async () => {
    const SINCE = new Date(NOW - DAY_MS).toISOString();
    const at = new Date(NOW - HOUR_MS).toISOString();
    const issues = [
      { number: 31, title: 'A stranger\'s', created_at: at, author_association: 'NONE', user: { login: 'passer-by', type: 'User' } },
      { number: 30, title: 'A member\'s', created_at: at, author_association: 'MEMBER', user: { login: 'colleague', type: 'User' } },
    ];
    const pulls = [{ number: 40, title: 'A stranger\'s merged PR', merged_at: at, updated_at: at, author_association: 'NONE' }];
    const fetch = (async (url: string) => {
      const path = new URL(url).pathname;
      const body = path.endsWith('/issues') ? issues : path.endsWith('/pulls') ? pulls : null;
      return body === null ? new Response('not found', { status: 404 }) : new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof globalThis.fetch;
    const reader = githubReader({ token: 't', repo: REPO, fetch });
    const TRIAGE = { name: 'Ticket review', prompt: 'Review the new tickets.', days: 7, counts: { issuesOpened: 2, merges: 1 } };
    const state = store({ 'Ticket review': { at: SINCE, session: null, baseline: false } });
    const opened = await duePeriodics({ repo: REPO, busy: finished, periodics: [TRIAGE], state, now: NOW, log: () => {}, window: windowOf(reader, 'main', ['OWNER', 'MEMBER', 'COLLABORATOR']), event: 'issuesOpened' });
    assert.deepEqual(opened.due, [], 'one issue counted, of two needed');
    const merged = await duePeriodics({ repo: REPO, busy: finished, periodics: [TRIAGE], state, now: NOW, log: () => {}, window: windowOf(reader, 'main', ['OWNER', 'MEMBER', 'COLLABORATOR']), event: 'merges' });
    assert.equal(merged.due.length, 1, 'a stranger\'s merge still counts');
    const prompt = periodicPrompt(TRIAGE.prompt, merged.due[0]!.read, merged.due[0]!.windows);
    assert.match(prompt, /#30 A member's/);
    assert.doesNotMatch(prompt, /#31/);
    assert.match(prompt, /#40 A stranger's merged PR/);
  });

  test('a fire that names the default branch saves the read', async () => {
    const { calls, reader: r } = reader();
    await windowOf(r, 'main')('merges', 'T1');
    assert.deepEqual(calls, ['merged main T1']);
  });
});

describe('the line for due periodics a fire leaves unstarted', () => {
  const due = (name: string, at: number) => ({ periodic: { name, prompt: 'p', days: 7 }, read: null, due: at, by: { days: 7 } });

  test('one dispatch-periodic line for the repo, its periodics oldest due first, with the reason given', () => {
    const logged: Array<Record<string, unknown>> = [];
    const list = [due('Late', 30), due('Early', 10), due('Middle', 20)];
    logNotStarted((event: string, fields?: Record<string, unknown>) => { logged.push({ event, ...fields }); }, 'acme/factory', list as never, 'some reason');
    assert.deepEqual(logged, [{ event: 'dispatch-periodic', repo: 'acme/factory', periodics: ['Early', 'Middle', 'Late'], outcome: 'not started', reason: 'some reason' }]);
    assert.deepEqual(list.map((d) => d.periodic.name), ['Late', 'Early', 'Middle'], 'the caller\'s list keeps its order');
  });
});
