/**
 * A `Blocked until: blockers carry <label>` line through the turn: the
 * sweep, a ready label's fire and a blocker's close hold the ticket while a
 * blocker lacks the label; the fire a label added to a closed blocker
 * queues frees it; and the hourly fire keeps the repo's wait label on it
 * (https://github.com/t-d-d/gh-governor/issues/1195).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG_PATH, readConfig } from '../dispatch/repo-config.mjs';
import { LAUNCH_TIMEOUT_MS, MESSAGE_CEILING, MESSAGE_TIMEOUT_MS, run as runTurn } from '../dispatch/turn.mjs';
import { waitOf } from '../scripts/lib/ready-work.mjs';
import { WAIT_CARRY_MARKER, WAIT_PROMPT, WAIT_UNLINKED_MARKER } from '../dispatch/waits.mjs';
import { dispatchMarker, parseFire } from '../dispatch/webhook/fire.mjs';
import { storedLogin } from '../scripts/lib/claude-login.mjs';
import { factoryFile } from './helpers/factory.ts';
import type { PathDeps } from './helpers/test-deps.ts';

const REPO = 'acme/factory';
const FILE = factoryFile(CONFIG_PATH);
const READ = readConfig(FILE);
if (!READ.ok) throw new Error(`the factory's ${CONFIG_PATH} does not read: ${READ.fault}`);
const LABELS = READ.config.labels;
const READY: string[] = LABELS.ready;
const WAIT_LABEL = 'waiting';
const NOW = Date.parse('2026-12-17T12:00:00Z');
const ISSUE = 7;
const LABEL = 'deployed: prod';
const LINE = `Blocked until: blockers carry ${LABEL}\n\nCheck the change on production.`;
const BLOCKER = { repo: REPO, number: 41, title: 'The change', reason: 'completed' };
const SESSION = 'https://claude.ai/code/session_01OWNER';
const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-a', refreshToken: 'sk-ant-ort01-r', expiresAt: NOW + 3_600_000, refreshTokenExpiresAt: NOW + 30 * 86_400_000, scopes: ['user:profile', 'user:inference', 'user:sessions:claude_code'] } });
const CONFIRMED = 'Created cloud session: https://claude.ai/code/session_01ABC\nResume with: claude --teleport session_01ABC\n';

type Blocker = { number: number; state: string; title: string; reason?: string; labels?: string[]; repo?: string };
type World = {
  labels?: string[];
  body?: string;
  blockers?: Blocker[];
  /** Every blocker the summary counts, where it is more than the rows. */
  total?: number;
  thread?: Array<{ body: string; ours?: boolean }>;
  /** The blocker rows on each read after the first, where GitHub's rows lag a label just added. */
  later?: Blocker[];
  /** What the closed issue blocks, for a freed turn. */
  blocking?: Array<{ repo: string; number: number; state: string; title: string }>;
};

const closed = (number: number, labels: string[] = [], reason = 'completed'): Blocker => ({ number, state: 'closed', title: `Blocker ${number}`, reason, labels });

/** A world's ticket as the reader returns it. */
const ticketOf = (w: World) => {
  const body = w.body ?? LINE;
  const rows = w.blockers ?? [closed(41)];
  return {
    number: ISSUE, id: 9007, title: 'Check on production', body, state: 'open', labels: w.labels ?? READY, pull: false, association: 'MEMBER', author: 'alice',
    openBlockers: rows.filter((b) => b.state === 'open').length, totalBlockers: w.total ?? rows.length, created_at: '2026-12-01T00:00:00Z', ...waitOf(body),
  };
};

/** A reader over one world, recording what the turn writes. */
const readerOf = (w: World) => {
  let reads = 0;
  const sink = { comments: [] as string[], added: [] as Array<[number, string[]]>, removed: [] as Array<[number, string]> };
  const reader = {
    readyIssues: async () => [ticketOf(w)],
    ticket: async (n: number) => {
      if (n !== ISSUE) throw Object.assign(new Error('no such issue'), { status: 404 });
      return ticketOf(w);
    },
    blockers: async () => {
      reads += 1;
      return (reads > 1 ? w.later : undefined) ?? w.blockers ?? [closed(41)];
    },
    blocking: async () => w.blocking ?? [],
    closure: async () => ({ title: BLOCKER.title, reason: 'completed', pr: null, closedAt: '2026-12-17T11:00:00Z' }),
    comments: async () => (w.thread ?? []).map((c, i) => ({ id: i + 1, created_at: '2026-12-01T00:00:00Z', ...c })),
    allComments: async () => w.thread ?? [],
    openPulls: async () => [],
    openClosing: async () => [],
    comment: async (_n: number, body: string) => { sink.comments.push(body); },
    addLabels: async (n: number, labels: string[]) => { sink.added.push([n, labels]); },
    removeLabel: async (n: number, label: string) => { sink.removed.push([n, label]); },
    ensureLabel: async () => {},
    labelAdds: async () => READY.map((label) => ({ label, actor: 'alice' })),
    labelRemovals: async () => [],
    // The bare fire reads the claimed tickets, and writes the heartbeat issue the factory names.
    openClaimed: async () => [],
    issue: async (n: number) => ({ number: n, body: '<!-- governor:heartbeat -->', pull: false }),
    updateIssue: async () => {},
    defaultBranch: async () => 'main',
    mergedSince: async () => [],
    issuesOpenedSince: async () => [],
    issuesClosedSince: async () => [],
  };
  return { reader, sink };
};

/** A turn over one world: what it launched, messaged, queued and logged at error. */
const turn = async (fire: unknown, w: World) => {
  const { reader, sink } = readerOf(w);
  const launches: string[] = [];
  const messages: string[] = [];
  const queued: Array<{ message: { fire: Record<string, unknown> }; dedupId: string | undefined }> = [];
  const errors: string[] = [];
  const deps: PathDeps = {
    github: {
      owners: ['acme'],
      installations: async () => [{ account: 'acme', repos: [REPO] }],
      repo: (repo: string) => ({ token: async () => 'ghs_t', reader: async () => reader, configFile: async () => (repo === REPO ? FILE : null) }),
    },
    anthropic: {
      archive: async () => ({ status: 200, body: '{}' }),
      sessions: { list: async () => ({ data: [] }), get: async (id: string) => ({ id, session_status: 'SESSION_STATUS_ARCHIVED' }), events: async () => ({ data: [] }) },
      routines: () => ({}),
      uuid: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    },
    parameters: {},
    cli: {
      secret: { get: async () => storedLogin(LOGIN, { accountUuid: 'acc-1', organizationUuid: 'org-1' }), put: async () => {} },
      workspace: { prepare: () => ({ home: '/tmp/home', cwd: '/tmp/repo' }), writeLogin: () => {}, readLogin: () => LOGIN, useAccount: () => {} },
      launch: async ({ prompt }: { prompt: string }) => { launches.push(prompt); return { status: 0, output: CONFIRMED }; },
      probe: async () => ({ ok: true }),
      message: async ({ session }: { session: string }) => { messages.push(session); return { status: 0, output: JSON.stringify({ ok: true, session_id: 'session_01OWNER', url: SESSION }) }; },
    },
    state: {
      table: {
        cursor: async () => null, advance: async () => true, delivered: async () => ({ told: [], failed: [] }), record: async () => {},
        recordConflict: async () => true, periodic: async () => null, recordPeriodic: async () => true,
        sweep: async () => null, recordSweep: async () => true, hookSession: async () => null, recordHookSession: async () => true,
        failedLaunches: async () => [], recordFailedLaunch: async () => {},
        recordSession: async () => {}, startedSession: async () => false, verdict: async () => null, recordVerdict: async () => true,
        loginPause: async () => null,
      },
      hooks: { publish: async () => true },
    },
    lane: {
      fires: { waiting: async () => 1 },
      enqueue: async (message: { fire: Record<string, unknown> }, dedupId?: string) => { queued.push({ message, dedupId }); return `m-${queued.length}`; },
    },
    task: {},
    time: { now: () => NOW, sleep: async () => {}, launchTimeoutMs: LAUNCH_TIMEOUT_MS, messageTimeoutMs: MESSAGE_TIMEOUT_MS },
    limits: { cap: 2, messageCeiling: MESSAGE_CEILING },
    log: (event: string, fields: Record<string, unknown> = {}) => { if (fields.level === 'error') errors.push(JSON.stringify({ event, ...fields })); },
  };
  const result = await runTurn(fire as never, deps as never);
  assert.deepEqual(errors, []);
  return { result, launches, messages, queued, ...sink };
};

const SWEEP = { kind: 'schedule', repo: REPO };
const LABELLED = { kind: 'schedule', repo: REPO, issue: ISSUE, label: 'mode: afk' };
const CLOSE = { kind: 'unblocked', repo: REPO, issue: ISSUE, blocker: BLOCKER };
const CARRIED = { ...CLOSE, carried: LABEL };

describe('a ready ticket waiting for a label on its blockers', () => {
  test('is not started by the sweep, a ready label\'s fire or the blocker\'s close while its blocker lacks the label', async () => {
    for (const fire of [SWEEP, LABELLED, CLOSE]) {
      const { launches, messages } = await turn(fire, {});
      assert.deepEqual(launches, [], JSON.stringify(fire));
      assert.deepEqual(messages, [], JSON.stringify(fire));
    }
  });

  test('is picked up by the label\'s fire once its blocker carries the label in any case, and its prompt says so', async () => {
    const { launches } = await turn(CARRIED, { blockers: [closed(41, ['Deployed: PROD'])] });
    assert.equal(launches.length, 1);
    assert.match(launches[0]!, /now carries `deployed: prod`/);
  });

  test('the label\'s fire reads the blockers again where GitHub\'s rows do not show the label yet', async () => {
    assert.equal((await turn(CARRIED, { blockers: [closed(41)], later: [closed(41, [LABEL])] })).launches.length, 1);
  });

  test('is picked up by the sweep once its blocker carries the label', async () => {
    assert.equal((await turn(SWEEP, { blockers: [closed(41, [LABEL])] })).launches.length, 1);
  });

  test('with two blockers, is held until both carry the label', async () => {
    assert.equal((await turn(CARRIED, { blockers: [closed(41, [LABEL]), closed(42)] })).launches.length, 0);
    assert.equal((await turn(SWEEP, { blockers: [closed(41, [LABEL]), closed(42)] })).launches.length, 0);
    assert.equal((await turn(CARRIED, { blockers: [closed(41, [LABEL]), closed(42, [LABEL])] })).launches.length, 1);
  });

  test('a blocker closed as not planned does not hold it for want of the label', async () => {
    assert.equal((await turn(SWEEP, { blockers: [closed(41, [LABEL]), closed(42, [], 'not_planned')] })).launches.length, 1);
  });

  test('a blocker governor cannot see holds it, and its comment says so', async () => {
    const { launches, comments } = await turn(SWEEP, { blockers: [closed(41, [LABEL])], total: 2 });
    assert.equal(launches.length, 0);
    assert.equal(comments.length, 1);
    assert.match(comments[0]!, /cannot see one blocker/);
  });

  test('held with every blocker closed, it gets one comment naming the label and the blocker, and none on a later turn', async () => {
    const first = await turn(SWEEP, {});
    assert.equal(first.comments.length, 1);
    assert.ok(first.comments[0]!.includes(WAIT_CARRY_MARKER));
    assert.match(first.comments[0]!, /`deployed: prod`/);
    assert.match(first.comments[0]!, /#41 does not carry it/);
    const later = await turn(SWEEP, { thread: [{ body: first.comments[0]!, ours: true }] });
    assert.deepEqual(later.comments, []);
  });

  test('with the line and no blocker, it is not held, and gets one comment saying so', async () => {
    const { launches, comments } = await turn(SWEEP, { blockers: [] });
    assert.equal(launches.length, 1);
    assert.equal(comments.filter((c) => c.includes(WAIT_UNLINKED_MARKER)).length, 1);
  });

  test('`blockers carry` with no label is unreadable: held, with the unreadable comment', async () => {
    const { launches, comments } = await turn(SWEEP, { body: 'Blocked until: blockers carry\n\nWork.', blockers: [closed(41, [LABEL])] });
    assert.equal(launches.length, 0);
    assert.match(comments.join('\n'), /governor:wait-unreadable/);
  });
});

describe('the label fire acts only on a ready ticket whose line names that label and no longer holds it', () => {
  test('a claimed ticket\'s session hears nothing at the label', async () => {
    const claimed = [LABELS.claim, 'mode: afk'];
    const thread = [{ body: dispatchMarker({ at: '2026-12-01T00:00:00.000Z', sessionUrl: SESSION }), ours: true }];
    const { launches, messages } = await turn(CARRIED, { labels: claimed, thread, blockers: [closed(41, [LABEL])] });
    assert.deepEqual([launches, messages], [[], []]);
  });

  test('a ticket whose line names another label, or a date, gets nothing', async () => {
    for (const body of ['Blocked until: blockers carry deployed: staging', 'Blocked until: 2026-12-01', 'No line.']) {
      const { launches, messages, comments } = await turn(CARRIED, { body, blockers: [closed(41, [LABEL])] });
      assert.deepEqual([launches, messages, comments], [[], [], []], body);
    }
  });

  test('a not-ready ticket gets nothing at its blocker\'s close, and its spec owner no notice at the label', async () => {
    const body = `${LINE}\n\n${SESSION}`;
    for (const fire of [CLOSE, CARRIED]) {
      const { launches, messages } = await turn(fire, { body, labels: ['mode: afk'], blockers: [closed(41, fire === CLOSE ? [] : [LABEL])] });
      assert.deepEqual([launches, messages], [[], []], JSON.stringify(fire));
    }
  });

  test('a claimed ticket\'s session still hears its blocker\'s close', async () => {
    const claimed = [LABELS.claim, 'mode: afk'];
    const thread = [{ body: dispatchMarker({ at: '2026-12-01T00:00:00.000Z', sessionUrl: SESSION }), ours: true }];
    assert.deepEqual((await turn(CLOSE, { labels: claimed, thread })).messages, [SESSION]);
  });
});

describe('a label added to a closed blocker queues what it blocks', () => {
  const blocking = [{ repo: REPO, number: ISSUE, state: 'open', title: 'Check on production' }];

  test('the freed turn queues an unblocked fire carrying the label, whose dedup id is not the close\'s', async () => {
    const close = await turn({ kind: 'schedule', repo: REPO, freed: 41 }, { blocking });
    const label = await turn({ kind: 'schedule', repo: REPO, freed: 41, carried: LABEL }, { blocking });
    assert.equal(close.queued.length, 1);
    assert.equal(label.queued.length, 1);
    assert.equal(label.queued[0]!.message.fire.carried, LABEL);
    assert.equal(close.queued[0]!.message.fire.carried, undefined);
    assert.notEqual(label.queued[0]!.dedupId, close.queued[0]!.dedupId);
    // The queued fire reads back as the lane would read it.
    assert.equal((parseFire(label.queued[0]!.message.fire) as { carried?: string }).carried, LABEL);
  });

  test('a closed issue that blocks nothing queues nothing', async () => {
    assert.deepEqual((await turn({ kind: 'schedule', repo: REPO, freed: 41, carried: LABEL }, { blocking: [] })).queued, []);
  });
});

describe('the wait label on a ticket the line holds', () => {
  const BARE = { source: 'aws.events' };

  test('the hourly fire adds it to a ready ticket the line holds', async () => {
    const { added } = await turn(BARE, {});
    assert.deepEqual(added, [[ISSUE, [WAIT_LABEL]]]);
  });

  test('the hourly fire takes it off once every blocker carries the line\'s label, and leaves it while one lacks it', async () => {
    const labels = [...READY, WAIT_LABEL];
    // The launch that follows takes the claim's labels off too: only the wait label's removal counts here.
    const waitRemoved = async (w: World) => (await turn(BARE, w)).removed.filter(([, label]) => label === WAIT_LABEL);
    assert.deepEqual(await waitRemoved({ labels, blockers: [closed(41, [LABEL])] }), [[ISSUE, WAIT_LABEL]]);
    assert.deepEqual(await waitRemoved({ labels }), []);
  });
});

describe('sessions are told of the new value', () => {
  test('WAIT_PROMPT says to add the blocked by link, then start the body with the line', () => {
    assert.match(WAIT_PROMPT, /Blocked until: blockers carry/);
    assert.match(WAIT_PROMPT, /blocked by/);
  });
});
