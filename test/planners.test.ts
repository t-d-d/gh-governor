/**
 * The planners for the fire kinds that start sessions, each called as
 * `(invocation, ctx)` with a `TurnContext` (dispatch/turn.mjs). A planner
 * returns the launches it wants started, with the record each moves once
 * started, or the turn's whole answer where it starts nothing. These tests
 * hand it a reader fake, a state fake and a config, not the turn harness.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MODEL, sessionName } from '../scripts/lib/dispatch-prompt.mjs';
import { readConfig, type RepoConfig } from '../dispatch/repo-config.mjs';
import { hookPrompt, planHook } from '../dispatch/hooks.mjs';
import { redRunPrompt } from '../dispatch/workflow.mjs';
import { planDispatch } from '../dispatch/dispatch-fire.mjs';
import { DEFAULT_SESSION_NAME, hookSource } from '../dispatch/deliveries.mjs';
import { planUnblocked } from '../dispatch/unblocked-fire.mjs';
import { planSweep } from '../dispatch/sweep.mjs';
import { periodicPrompt } from '../dispatch/periodics.mjs';
import { dispatchMarker } from '../dispatch/webhook/fire.mjs';
import { factoryFile } from './helpers/factory.ts';

const REPO = 'acme/factory';
const NOW = Date.parse('2026-09-25T12:00:00Z');
const FILE = JSON.parse(factoryFile('.github/governor.json'));
const CONFIG = (() => {
  const read = readConfig(JSON.stringify(FILE));
  assert.ok(read.ok);
  // The factory's prompts, its periodics' and its hook's, are text, none a file.
  return read.config as RepoConfig;
})();
/**
 * `file` with a model and an effort in the file's `runsOn`, and one or both
 * set again in some places' own `runsOn`, so a test can tell whose a launch took: `file-model`
 * at `medium` unless the place says otherwise.
 */
const tuned = (file: typeof FILE) => {
  const [retro] = Object.keys(file.periodics.sessions) as [string];
  const [hook] = Object.keys(file.hooks.sessions) as [string];
  const read = readConfig(JSON.stringify({
    ...file,
    runsOn: { ...file.runsOn, model: 'file-model', effort: 'medium' },
    pickup: { ...file.pickup, runsOn: { effort: 'high' } },
    summons: { ...file.summons, runsOn: { model: 'summons-model' } },
    redScheduledRun: { ...file.redScheduledRun, runsOn: { model: 'red-model', effort: 'low' } },
    periodics: { ...file.periodics, sessions: { ...file.periodics.sessions, [retro]: { ...file.periodics.sessions[retro], runsOn: { model: 'retro-model' } } } },
    hooks: { ...file.hooks, sessions: { ...file.hooks.sessions, [hook]: { ...file.hooks.sessions[hook], runsOn: { effort: 'max' } } } },
  }));
  assert.ok(read.ok, JSON.stringify(read));
  return read.config as RepoConfig;
};
const TUNED = tuned(FILE);
const HOOK = CONFIG.hooks[0]!;

type Logged = { event: string } & Record<string, unknown>;
type HookRecord = { session: string, at: string };

/** A `TurnContext` with fakes, each overridable, and what the planner did through it. */
const context = (over: Record<string, unknown> = {}) => {
  const logged: Logged[] = [];
  const records = new Map<string, HookRecord>();
  const writes: Array<{ repo: string, name: string, read: HookRecord | null, record: HookRecord }> = [];
  const sent: Array<{ session: string, text: string, source: unknown }> = [];
  const readers: string[] = [];
  const ctx = {
    readerFor: async (repo: string) => {
      readers.push(repo);
      return { workflowRuns: async () => [] };
    },
    configOf: (repo: string) => {
      assert.equal(repo, REPO);
      return CONFIG;
    },
    served: [],
    bare: false,
    prompts: CONFIG.prompts,
    delivery: () => ({
      deliver: async ({ session }: { session: string }, text: string, { source }: { source: unknown }) => {
        sent.push({ session, text, source });
        return { ok: true, answered: true, refused: false, sessionUrl: session, error: null, fallback: null, dropped: null, skipped: null, relinked: null };
      },
    }),
    state: {
      failedLaunches: async () => [],
      hookSession: async (repo: string, name: string) => records.get(`${repo}#${name}`) ?? null,
      recordHookSession: async (repo: string, name: string, read: HookRecord | null, record: HookRecord) => {
        writes.push({ repo, name, read, record });
        records.set(`${repo}#${name}`, record);
        return true;
      },
    },
    start: async () => { throw new Error('a planner starts nothing'); },
    open: async () => true,
    claims: new Set<string>(),
    beats: [],
    now: () => NOW,
    log: (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); },
    sleep: async () => {},
    cap: 2,
    ...over,
  };
  return { ctx: ctx as never, logged, records, writes, sent, readers };
};

describe('planHook: a hook fire\'s plan', () => {
  const AT = '2026-09-25T11:58:00.000Z';
  const fire = (over: Record<string, unknown> = {}) => ({ kind: 'hook', hook: HOOK.name, keyVersion: HOOK.keyVersion, text: 'ALARM: api 5xx', at: AT, repo: REPO, ...over }) as never;
  const URL = 'https://claude.ai/code/session_01NEW';
  const OPEN = { session: 'https://claude.ai/code/session_01OPEN', at: '2026-09-25T11:40:00.000Z' };

  test('with no record, plans one unclaimed launch named after the hook, on its prompt, that holds nothing', async () => {
    const { ctx, sent } = context();
    const plan = await planHook(fire(), ctx) as any;
    assert.ok(!('answer' in plan));
    assert.equal(plan.launches.length, 1);
    const [only] = plan.launches;
    assert.deepEqual({ ...only, started: undefined }, {
      repo: REPO,
      issue: null,
      claim: false,
      holdsRepo: false,
      asked: { prompt: hookPrompt(HOOK.prompt, fire()), sessionName: HOOK.name, model: DEFAULT_MODEL },
      started: undefined,
    });
    assert.equal(typeof only.started, 'function');
    assert.deepEqual(plan.unread, []);
    assert.deepEqual(sent, [], 'nothing is messaged');
  });

  test('started writes the record naming the session, over the record read, and only where the launch printed one', async () => {
    const { ctx, writes, logged } = context();
    const plan = await planHook(fire(), ctx) as any;
    await plan.launches[0].started({ outcome: 'unconfirmed', sessionUrl: null, status: null, output: '' }, AT);
    assert.deepEqual(writes, [], 'no session to name');
    await plan.launches[0].started({ outcome: 'dispatched', sessionUrl: URL, status: 0, output: '' }, AT);
    assert.deepEqual(writes, [{ repo: REPO, name: HOOK.name, read: null, record: { session: URL, at: AT } }]);
    assert.ok(logged.some((l) => l.event === 'dispatch-hook' && l.outcome === 'recorded' && l.sessionUrl === URL), JSON.stringify(logged));
    assert.deepEqual(plan.unread, []);
  });

  test('a record that moved since it was read, or a write that fails, lands in the plan\'s unread, so the turn fails', async () => {
    for (const recordHookSession of [async () => false, async () => { throw new Error('throttled'); }]) {
      const { ctx, logged } = context({ state: { hookSession: async () => null, recordHookSession } });
      const plan = await planHook(fire(), ctx) as any;
      await plan.launches[0].started({ outcome: 'dispatched', sessionUrl: URL, status: 0, output: '' }, AT);
      assert.equal(plan.unread.length, 1);
      assert.equal(plan.unread[0].repo, REPO);
      assert.match(plan.unread[0].error, new RegExp(`hook ${HOOK.name}`));
      assert.equal(logged.find((l) => l.event === 'dispatch-hook-unrecorded')?.level, 'error');
    }
  });

  test('done fails the turn for a hook launch the window left unstarted, and does nothing for one that ran', async () => {
    const { ctx, logged } = context();
    const plan = await planHook(fire(), ctx) as any;
    await plan.done({ dispatched: [], left: [] });
    assert.deepEqual(plan.unread, []);
    await plan.done({ dispatched: [], left: plan.launches });
    assert.deepEqual(plan.unread, [{ repo: REPO, error: `hook ${HOOK.name}: out of time, its session was not started` }]);
    const line = logged.find((l) => l.event === 'dispatch-hook-unstarted');
    assert.equal(line?.level, 'error');
    assert.equal(line?.hook, HOOK.name);
  });

  test('while the last session is open, the fire goes into it as a message, and the answer starts nothing', async () => {
    const { ctx, records, sent, logged } = context();
    records.set(`${REPO}#${HOOK.name}`, OPEN);
    const plan = await planHook(fire(), ctx) as any;
    assert.deepEqual(Object.keys(plan), ['answer']);
    assert.deepEqual(plan.answer.kind, 'hook');
    assert.deepEqual(plan.answer.dispatched, []);
    assert.equal(plan.answer.messaged.ok, true);
    assert.deepEqual(sent.map((s) => s.session), [OPEN.session]);
    assert.deepEqual(sent[0]!.source, hookSource(HOOK.name), 'the hook\'s relay line, not GitHub\'s');
    assert.ok(logged.some((l) => l.event === 'dispatch-hook' && l.outcome === 'messaged'));
  });

  test('a send the CLI refused as archived plans a new session over the record read; any other failure answers, starting nothing', async () => {
    const refused = { ok: false, answered: true, refused: true, sessionUrl: OPEN.session, error: 'archived', fallback: null, dropped: null, skipped: null, relinked: null };
    const failed = { ...refused, refused: false, answered: false, error: 'timed out' };
    for (const [told, starts] of [[refused, true], [failed, false]] as const) {
      const { ctx, records } = context({ delivery: () => ({ deliver: async () => told }) });
      records.set(`${REPO}#${HOOK.name}`, OPEN);
      const plan = await planHook(fire(), ctx) as any;
      if (starts) {
        assert.equal(plan.launches.length, 1);
        assert.equal(plan.launches[0].asked.sessionName, HOOK.name);
      } else {
        assert.equal(plan.answer.messaged, told);
      }
    }
  });

  test('an archived or gone last session plans a new one, and its record is written over the one read', async () => {
    const { ctx, records, writes } = context({ open: async () => false });
    records.set(`${REPO}#${HOOK.name}`, OPEN);
    const plan = await planHook(fire(), ctx) as any;
    await plan.launches[0].started({ outcome: 'dispatched', sessionUrl: URL, status: 0, output: '' }, AT);
    assert.deepEqual(writes.map((w) => w.read), [OPEN]);
  });

  test('a read that fails, of the record or of the session, refuses the fire', async () => {
    const unreadRecord = context({ state: { hookSession: async () => { throw new Error('throttled'); }, recordHookSession: async () => true } });
    await assert.rejects(planHook(fire(), unreadRecord.ctx), /throttled/);
    const unreadSession = context({ open: async () => { throw new Error('502'); } });
    unreadSession.records.set(`${REPO}#${HOOK.name}`, OPEN);
    await assert.rejects(planHook(fire(), unreadSession.ctx), new RegExp(`hook ${HOOK.name}: its last session ${OPEN.session} could not be read: 502`));
  });

  test('a hook the file does not list, or a stale key version, refuses the fire', async () => {
    await assert.rejects(planHook(fire({ hook: 'operator-gone' }), context().ctx), /lists no hook operator-gone/);
    await assert.rejects(planHook(fire({ keyVersion: HOOK.keyVersion + 1 }), context().ctx), /key version/);
  });

  test('a hook\'s launch takes the hook\'s own model and effort, then the file\'s', async () => {
    const { ctx } = context({ configOf: () => TUNED });
    const plan = await planHook(fire(), ctx) as any;
    assert.deepEqual(plan.launches[0].asked, { prompt: hookPrompt(HOOK.prompt, fire()), sessionName: HOOK.name, model: 'file-model', effort: 'max' });
  });

  test('a fire that names no repo is refused', async () => {
    await assert.rejects(planHook(fire({ repo: undefined }), context().ctx), /names no repo/);
  });
});

describe('planDispatch: a dispatch fire\'s plan', () => {
  const run = (id: number, conclusion: string) => ({ id, status: 'completed', conclusion, event: 'schedule', head_branch: 'main', head_sha: `sha${id}`, html_url: `https://github.com/${REPO}/actions/runs/${id}`, created_at: new Date(NOW - (500 - id) * 60_000).toISOString() });
  const RUN = { workflowId: 77, runId: 500, branch: 'main', name: 'Emulator', conclusion: 'failure', url: 'https://github.com/acme/factory/actions/runs/500', commit: 'a1b2c3d4e5f6' };
  const scheduled = { kind: 'dispatch', sessionName: 'Scheduled Emulator red', scheduled: RUN, repo: REPO } as never;
  const withRuns = (rows: unknown[]) => context({ readerFor: async () => ({ workflowRuns: async () => rows }) });

  test('a dispatch by hand plans one launch on the fire\'s own prompt, name and model, and reads nothing', async () => {
    const { ctx, readers } = context();
    const named = await planDispatch({ kind: 'dispatch', prompt: 'do the thing', sessionName: 'By hand', model: 'some-model', repo: REPO } as never, ctx) as any;
    assert.deepEqual(named, { launches: [{ repo: REPO, issue: null, claim: false, holdsRepo: false, asked: { prompt: 'do the thing', sessionName: 'By hand', model: 'some-model' } }], unread: [] });
    const bare = await planDispatch({ kind: 'dispatch', prompt: 'do the thing', repo: REPO } as never, ctx) as any;
    assert.deepEqual(bare.launches[0].asked, { prompt: 'do the thing', sessionName: DEFAULT_SESSION_NAME, model: DEFAULT_MODEL });
    assert.deepEqual(readers, []);
  });

  test('a red scheduled run after a green plans one launch on the fire\'s facts and the repo\'s instruction', async () => {
    const { ctx } = withRuns([run(500, 'failure'), run(499, 'success')]);
    const plan = await planDispatch(scheduled, ctx) as any;
    assert.equal(plan.launches.length, 1);
    assert.deepEqual(plan.launches[0].asked, { prompt: redRunPrompt(RUN, CONFIG.prompts), sessionName: 'Scheduled Emulator red', model: DEFAULT_MODEL });
  });

  test('a red scheduled run after a red plans nothing, and says why', async () => {
    const { ctx, logged } = withRuns([run(500, 'failure'), run(499, 'failure')]);
    const plan = await planDispatch(scheduled, ctx) as any;
    assert.deepEqual(plan, { launches: [], unread: [] });
    assert.ok(logged.some((l) => l.event === 'dispatch-launch' && l.outcome === 'skipped' && /499.*failure/.test(String(l.reason))), JSON.stringify(logged));
  });

  test('a runs list it cannot read plans the launch: a second session costs less than none on a red', async () => {
    const { ctx, logged } = context({ readerFor: async () => ({ workflowRuns: async () => { throw new Error('502'); } }) });
    const plan = await planDispatch(scheduled, ctx) as any;
    assert.equal(plan.launches.length, 1);
    assert.ok(logged.some((l) => l.event === 'dispatch-scheduled-unread'));
  });

  test('a dispatch takes the summons section\'s model and effort, the fire\'s own model over it, and a red scheduled run its own section\'s', async () => {
    const { ctx } = context({ configOf: () => TUNED, readerFor: async () => ({ workflowRuns: async () => [run(500, 'failure'), run(499, 'success')] }) });
    const summons = await planDispatch({ kind: 'dispatch', prompt: 'do the thing', repo: REPO } as never, ctx) as any;
    assert.deepEqual({ model: summons.launches[0].asked.model, effort: summons.launches[0].asked.effort }, { model: 'summons-model', effort: 'medium' });
    const byHand = await planDispatch({ kind: 'dispatch', prompt: 'do the thing', model: 'some-model', repo: REPO } as never, ctx) as any;
    assert.deepEqual({ model: byHand.launches[0].asked.model, effort: byHand.launches[0].asked.effort }, { model: 'some-model', effort: 'medium' });
    const red = await planDispatch(scheduled, ctx) as any;
    assert.deepEqual({ model: red.launches[0].asked.model, effort: red.launches[0].asked.effort }, { model: 'red-model', effort: 'low' });
  });

  test('a fire that names no repo is refused', async () => {
    await assert.rejects(planDispatch({ kind: 'dispatch', prompt: 'x' } as never, context().ctx), /names no repo/);
  });
});

describe('planUnblocked: an unblocked fire\'s plan', () => {
  const READY = CONFIG.labels.ready;
  const CLAIM = CONFIG.labels.claim;
  const SESSION = 'https://claude.ai/code/session_01WORK';
  const blocker = { repo: 'acme/tools', number: 41, title: 'The parser', reason: 'completed' };
  const fire = (over: Record<string, unknown> = {}) => ({ kind: 'unblocked', repo: REPO, issue: 7, blocker, pr: { number: 52, title: 'Parse it', url: 'https://github.com/acme/tools/pull/52' }, ...over }) as never;
  /** A context whose reader holds ticket 7, with `labels`, `rows` as its blockers and `comments` as its thread. */
  const ticketContext = ({ labels = [...READY] as string[], rows = [{ number: 41, state: 'closed', title: 'The parser' }], comments = [] as Array<{ body: string }>, over = {} as Record<string, unknown> } = {}) => {
    const posted: Array<{ issue: number, body: string }> = [];
    const ticket = { number: 7, title: 'Issue 7', body: '', state: 'open', labels, pull: false, association: 'MEMBER' };
    const reader = {
      ticket: async () => ticket,
      blockers: async () => rows,
      readyIssues: async () => [ticket],
      comments: async () => comments,
      allComments: async () => comments.map((c) => ({ ...c, ours: true })),
      // No open PR closes the ticket.
      openClosing: async () => [],
      comment: async (issue: number, body: string) => { posted.push({ issue, body }); },
      removeLabel: async () => {},
      labelRemovals: async () => [],
    };
    return { ...context({ readerFor: async () => reader, ...over }), posted };
  };

  test('a ready ticket plans one launch that claims it and holds its repo, on the ready prompt, and its result carries the row', async () => {
    const { ctx, sent } = ticketContext();
    const plan = await planUnblocked(fire(), ctx) as any;
    assert.ok(!('answer' in plan));
    assert.equal(plan.launches.length, 1);
    const [only] = plan.launches;
    assert.deepEqual({ repo: only.repo, issue: only.issue, claim: only.claim, holdsRepo: only.holdsRepo, model: only.asked.model }, { repo: REPO, issue: 7, claim: true, holdsRepo: true, model: DEFAULT_MODEL });
    assert.match(only.asked.prompt, /acme\/tools#41/);
    assert.equal(only.started, undefined, 'the ready launch moves no record of its own');
    assert.deepEqual(plan.result, { row: 'ready' });
    assert.deepEqual(plan.unread, []);
    assert.deepEqual(sent, []);
  });

  test('a ready ticket whose launch failed inside the hour plans nothing, and says why', async () => {
    const until = new Date(NOW + 30 * 60 * 1000).toISOString();
    const { ctx, logged } = ticketContext();
    (ctx as any).state.failedLaunches = async () => [{ issue: 7, until }];
    const plan = await planUnblocked(fire(), ctx) as any;
    assert.deepEqual(plan.launches, []);
    // The hold is said once, on the unblocked line.
    const said = logged.filter((l: any) => l.issue === 7 && l.outcome === 'skipped');
    assert.deepEqual(said.map((l: any) => l.event), ['dispatch-unblocked'], JSON.stringify(logged));
    assert.match(String(said[0]?.reason), new RegExp(until));
  });

  test('a ready ticket held by its failed-launch record is said as held on the unblocked line, not as unselectable', async () => {
    const until = new Date(NOW + 30 * 60 * 1000).toISOString();
    const { ctx, logged } = ticketContext();
    (ctx as any).state.failedLaunches = async () => [{ issue: 7, until }];
    await planUnblocked(fire(), ctx);
    const said = logged.filter((l: any) => l.event === 'dispatch-unblocked' && l.issue === 7);
    assert.equal(said.length, 1, JSON.stringify(logged));
    assert.equal(said[0]?.outcome, 'skipped');
    assert.match(String(said[0]?.reason), new RegExp(until));
  });

  test('a ticket not ready plans no launch: its spec owner gets a notice of the close, and nothing is written to its body', async () => {
    const OWNER = 'https://claude.ai/code/session_01SPECOWNER';
    const { ctx, sent, posted } = ticketContext({ labels: ['type: bug'] });
    const reader = await (ctx as any).readerFor(REPO);
    const ticket = { ...(await reader.ticket()), body: `The spec.\n\n${OWNER}` };
    reader.ticket = async () => ticket;
    let written = 0;
    reader.updateIssue = async () => { written += 1; };
    const plan = await planUnblocked(fire(), ctx) as any;
    assert.deepEqual(Object.keys(plan), ['answer']);
    const { messaged, ...rest } = plan.answer;
    assert.deepEqual(rest, { kind: 'unblocked', row: 'not-ready', dispatched: [] });
    assert.equal(messaged.ok, true);
    assert.deepEqual(sent.map((s) => s.session), [OWNER]);
    assert.match(sent[0]!.text, /This is a notice: it asks nothing of you/);
    assert.match(sent[0]!.text, /not ready, so governor started nobody/);
    assert.deepEqual(posted, []);
    assert.equal(written, 0);
  });

  test('a ticket not ready whose body names no spec owner plans nothing and tells nobody', async () => {
    const { ctx, sent, posted } = ticketContext({ labels: ['type: bug'] });
    const plan = await planUnblocked(fire(), ctx) as any;
    assert.deepEqual(plan, { answer: { kind: 'unblocked', row: 'not-ready', messaged: null, dispatched: [] } });
    assert.deepEqual(sent, []);
    assert.deepEqual(posted, []);
  });

  test('with DispatchCap 0, a ready ticket plans nothing, and the result still carries the row', async () => {
    const { ctx, logged } = ticketContext({ over: { cap: 0 } });
    const plan = await planUnblocked(fire(), ctx) as any;
    assert.deepEqual(plan, { launches: [], unread: [], result: { row: 'ready' } });
    assert.ok(logged.some((l) => l.event === 'dispatch-unblocked' && l.outcome === 'not started'));
  });

  test('a claimed ticket\'s session gets the message, and the answer starts nothing', async () => {
    const marker = dispatchMarker({ at: new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString(), sessionUrl: SESSION });
    const { ctx, sent } = ticketContext({ labels: [CLAIM, 'mode: afk'], comments: [{ body: marker }] });
    const plan = await planUnblocked(fire(), ctx) as any;
    assert.deepEqual(Object.keys(plan), ['answer']);
    const { messaged, ...rest } = plan.answer;
    assert.deepEqual(rest, { kind: 'unblocked', row: 'claimed', commented: false, dispatched: [] });
    assert.equal(messaged.ok, true);
    assert.deepEqual(sent.map((s) => s.session), [SESSION]);
  });

  test('a ticket still blocked by another open issue answers with its row, and starts nothing', async () => {
    const { ctx } = ticketContext({ rows: [{ number: 41, state: 'closed', title: 'x' }, { number: 43, state: 'open', title: 'y' }] });
    const plan = await planUnblocked(fire(), ctx) as any;
    assert.deepEqual(plan, { answer: { kind: 'unblocked', row: 'blocked', dispatched: [] } });
  });

  test('a not-planned close comments on the ticket and answers', async () => {
    const { ctx, posted } = ticketContext({ labels: ['type: bug'] });
    const plan = await planUnblocked(fire({ blocker: { ...blocker, reason: 'not_planned' } }), ctx) as any;
    assert.deepEqual(plan, { answer: { kind: 'unblocked', row: 'not-planned', commented: true, dispatched: [] } });
    assert.equal(posted.length, 1);
  });

  test('an unreadable line\'s comment tells the spec owner', async () => {
    const OWNER = 'https://claude.ai/code/session_01SPECOWNER';
    const { ctx, sent, posted } = ticketContext();
    const reader = await (ctx as any).readerFor(REPO);
    const ticket = { ...(await reader.ticket()), body: `Blocked until: soon\n\nThe spec.\n\n${OWNER}`, wait: { unreadable: 'soon' } };
    reader.ticket = async () => ticket;
    reader.readyIssues = async () => [ticket];
    const plan = await planUnblocked(fire(), ctx) as any;
    assert.ok('answer' in plan, JSON.stringify(plan));
    assert.equal(posted.length, 1);
    assert.deepEqual(sent.map((s) => s.session), [OWNER]);
  });

  test('a repo turning neither pickup nor unblocked on refuses the fire in its answer', async () => {
    const off = { ...CONFIG, features: { ...CONFIG.features, pickup: false, unblocked: false } };
    const { ctx } = ticketContext({ over: { configOf: () => off } });
    const plan = await planUnblocked(fire(), ctx) as any;
    assert.deepEqual(plan, { answer: { kind: 'unblocked', refusal: `${REPO}'s .github/governor.json turns neither pickup nor unblocked on`, dispatched: [] } });
  });

  test('a ready ticket\'s launch takes pickup\'s model and effort', async () => {
    const ready = await planUnblocked(fire(), ticketContext({ over: { configOf: () => TUNED } }).ctx) as any;
    assert.deepEqual({ model: ready.launches[0].asked.model, effort: ready.launches[0].asked.effort }, { model: 'file-model', effort: 'high' });
  });

  test('a fire that names no repo is refused', async () => {
    await assert.rejects(planUnblocked(fire({ repo: undefined }), ticketContext().ctx), /names no repo/);
  });
});

describe('planSweep: the bare schedule fire\'s plan', () => {
  const RETRO = CONFIG.periodics[0]!;
  // One periodic and a heartbeat in governor's own block, so the fakes need
  // no window or marker reads. Waits stays on, with its label.
  const SWEPT = (() => {
    const sessions = { [RETRO.name]: FILE.periodics.sessions[RETRO.name] };
    const read = readConfig(JSON.stringify({ ...FILE, periodics: { sessions }, heartbeat: { issue: 412 } }));
    assert.ok(read.ok);
    return read.config;
  })();
  const LAST_FIRE = { at: new Date(NOW - 8 * 24 * 60 * 60 * 1000).toISOString(), session: null, baseline: false };
  const URL = 'https://claude.ai/code/session_01SWEPT';
  const READY_TICKET = { number: 5, title: 'Issue 5', body: '', state: 'open', labels: [...SWEPT.labels.ready], created_at: '2026-09-20T00:00:00Z', openBlockers: 0, pull: false, association: 'MEMBER' };
  const WAIT_LABEL = SWEPT.waits?.label as string;
  /** A ticket carrying the wait label whose date has passed. */
  const WAITING = { number: 9, title: 'Issue 9', state: 'open', labels: ['type: bug', WAIT_LABEL], created_at: '2026-09-20T00:00:00Z', wait: { until: '2026-09-20' }, openBlockers: 0, association: 'MEMBER' };

  /** A bare fire's context over one served repo, its reader and its state, each overridable. */
  const sweepContext = ({ waiting = [] as unknown[], failed = async () => [] as Array<{ issue: number, until: string }>, over = {} as Record<string, unknown> } = {}) => {
    const swept: Array<{ repo: string, at: string }> = [];
    const fired: Array<{ repo: string, name: string, read: unknown, record: unknown }> = [];
    /** Every call, in order: each list read and each label taken off. */
    const calls: string[] = [];
    const tickets = new Map<number, unknown>([[5, READY_TICKET]]);
    const reader = {
      openPulls: async () => [],
      readyIssues: async (labels: readonly string[]) => {
        calls.push(`list ${labels.join(', ')}`);
        return labels.length === 1 && labels[0] === WAIT_LABEL ? waiting : [READY_TICKET];
      },
      removeLabel: async (n: number, label: string) => { calls.push(`label #${n} -${label}`); },
      ticket: async (n: number) => tickets.get(n),
      blockers: async () => [],
      comments: async () => [],
      allComments: async () => [],
      comment: async () => {},
    };
    const beats: unknown[] = [];
    const made = context({
      readerFor: async () => reader,
      configOf: () => SWEPT,
      served: [{ repo: REPO, config: SWEPT }],
      bare: true,
      prompts: {},
      beats,
      state: {
        sweep: async () => null,
        recordSweep: async (repo: string, at: string) => { swept.push({ repo, at }); return true; },
        periodic: async () => LAST_FIRE,
        recordPeriodic: async (repo: string, name: string, read: unknown, record: unknown) => { fired.push({ repo, name, read, record }); return true; },
        failedLaunches: failed,
      },
      ...over,
    });
    return { ...made, swept, fired, calls, beats };
  };
  const fire = { kind: 'schedule' } as never;
  const ran = (planned: any, outcome: string, sessionUrl: string | null = outcome === 'failed' ? null : URL) => ({ repo: planned.repo, issue: planned.issue, outcome, sessionUrl, planned });

  test('plans the due periodics first, then the ready tickets', async () => {
    const { ctx } = sweepContext();
    const plan = await planSweep(fire, ctx) as any;
    assert.ok(!('answer' in plan));
    const [periodic, ticket, ...rest] = plan.launches;
    assert.deepEqual(rest, []);
    assert.deepEqual({ ...periodic, started: undefined }, {
      repo: REPO,
      issue: null,
      claim: false,
      holdsRepo: true,
      periodic: RETRO.name,
      asked: { prompt: periodicPrompt(RETRO.prompt, LAST_FIRE), sessionName: RETRO.name, model: DEFAULT_MODEL },
      started: undefined,
    });
    assert.deepEqual({ repo: ticket.repo, issue: ticket.issue, claim: ticket.claim, holdsRepo: ticket.holdsRepo, sessionName: ticket.asked.sessionName }, { repo: REPO, issue: 5, claim: true, holdsRepo: true, sessionName: sessionName(5, 'Issue 5') });
    assert.deepEqual(plan.unread, []);
  });

  test('each launch takes its own place\'s model and effort: the periodic\'s entry and pickup\'s section', async () => {
    const config = tuned({ ...FILE, periodics: { sessions: { [RETRO.name]: FILE.periodics.sessions[RETRO.name] } }, heartbeat: { issue: 412 } });
    const { ctx } = sweepContext({ over: { configOf: () => config, served: [{ repo: REPO, config }] } });
    const plan = await planSweep(fire, ctx) as any;
    const [periodic, ticket] = plan.launches;
    const runOf = (l: any) => ({ model: l.asked.model, effort: l.asked.effort });
    assert.deepEqual(runOf(periodic), { model: 'retro-model', effort: 'medium' });
    assert.deepEqual(runOf(ticket), { model: 'file-model', effort: 'high' });
  });

  // The wait label (dispatch/waits.mjs): it comes off a ticket whose date
  // has passed before the sweep lists the ready tickets, so the sweep sees
  // the ticket freed in the same fire.
  test('the wait label comes off a ticket whose date has passed, before the sweep reads the backlog', async () => {
    const ahead = { ...WAITING, number: 10, wait: { until: '2026-10-20' } };
    const { ctx, calls } = sweepContext({ waiting: [WAITING, ahead] });
    const plan = await planSweep(fire, ctx) as any;
    const backlog = `list ${SWEPT.labels.ready.join(', ')}`;
    assert.deepEqual(calls.filter((c) => c === backlog || c.startsWith('label ') || c === `list ${WAIT_LABEL}`), [`list ${WAIT_LABEL}`, `label #9 -${WAIT_LABEL}`, backlog]);
    assert.deepEqual(plan.unread, []);
  });

  test('a wait label that cannot be listed fails the turn through unread, and the sweep still runs', async () => {
    const { ctx } = sweepContext({ over: { readerFor: async () => ({
      readyIssues: async (labels: readonly string[]) => { if (labels[0] === WAIT_LABEL) throw new Error('HTTP 502'); return [READY_TICKET]; },
      ticket: async () => READY_TICKET,
      blockers: async () => [],
      comments: async () => [],
      allComments: async () => [],
      comment: async () => {},
    }) } });
    const plan = await planSweep(fire, ctx) as any;
    assert.ok(plan.launches.some((l: any) => l.issue === 5));
    await plan.done({ dispatched: [], left: [] });
    assert.match(JSON.stringify(plan.unread), /wait label: HTTP 502/);
  });

  test('a repo whose waits section sets no label lists nothing for it', async () => {
    const { label: _label, ...waits } = FILE.waits;
    const read = readConfig(JSON.stringify({ ...FILE, waits, periodics: { sessions: { [RETRO.name]: FILE.periodics.sessions[RETRO.name] } }, heartbeat: { issue: 412 } }));
    assert.ok(read.ok);
    const { ctx, calls } = sweepContext({ waiting: [WAITING], over: { configOf: () => read.config, served: [{ repo: REPO, config: read.config }] } });
    await planSweep(fire, ctx);
    assert.ok(!calls.some((c) => c === `list ${WAIT_LABEL}` || c.startsWith('label ')), JSON.stringify(calls));
  });

  // A launch that started nothing puts the ticket's failed-launch record
  // (dispatch/launch-plan.mjs). While it stands, pickup skips the ticket
  // however its ready labels came back; a missing or lapsed one picks up.
  test('a ticket whose failed-launch record stands is not planned, and the skip names the record', async () => {
    const until = new Date(NOW + 30 * 60 * 1000).toISOString();
    const { ctx, logged } = sweepContext({ failed: async () => [{ issue: 5, until }] });
    const plan = await planSweep(fire, ctx) as any;
    assert.deepEqual(plan.launches.filter((l: any) => l.issue === 5), []);
    const said = logged.find((l: any) => l.event === 'dispatch-pickup' && l.issue === 5);
    assert.equal(said?.outcome, 'skipped', JSON.stringify(logged));
    assert.match(String(said?.reason), /started nothing/);
    assert.match(String(said?.reason), new RegExp(until));
  });

  test('a lapsed failed-launch record holds nothing: the ticket is planned', async () => {
    const { ctx } = sweepContext({ failed: async () => [{ issue: 5, until: new Date(NOW - 1).toISOString() }] });
    const plan = await planSweep(fire, ctx) as any;
    assert.deepEqual(plan.launches.filter((l: any) => l.issue === 5).map((l: any) => l.claim), [true]);
  });

  test('a label fire for a ticket whose failed-launch record stands starts nothing', async () => {
    const { ctx, logged } = sweepContext({ failed: async () => [{ issue: 5, until: new Date(NOW + 60 * 1000).toISOString() }], over: { bare: false } });
    const plan = await planSweep({ kind: 'schedule', issue: 5, label: SWEPT.labels.ready[0], repo: REPO } as never, ctx) as any;
    assert.deepEqual(plan.launches, []);
    assert.ok(logged.some((l: any) => l.event === 'dispatch-pickup' && l.issue === 5 && l.outcome === 'skipped'), JSON.stringify(logged));
  });

  test('failed-launch records that cannot be read refuse the repo\'s pickup in the bare fire, and fail the turn', async () => {
    const { ctx, logged } = sweepContext({ failed: async () => { throw new Error('AccessDeniedException'); } });
    const plan = await planSweep(fire, ctx) as any;
    assert.deepEqual(plan.launches.filter((l: any) => l.claim), []);
    const said = logged.find((l: any) => l.event === 'dispatch-pickup-unread');
    assert.equal(said?.level, 'error', JSON.stringify(logged));
    await plan.done({ dispatched: plan.launches.map((l: any) => ran(l, 'dispatched')), left: [] });
    assert.ok(plan.unread.some((u: any) => u.repo === REPO && /AccessDeniedException/.test(u.error)), JSON.stringify(plan.unread));
  });

  test('a label fire whose failed-launch records cannot be read throws', async () => {
    const { ctx } = sweepContext({ failed: async () => { throw new Error('AccessDeniedException'); }, over: { bare: false } });
    await assert.rejects(planSweep({ kind: 'schedule', issue: 5, label: SWEPT.labels.ready[0], repo: REPO } as never, ctx), /AccessDeniedException/);
  });

  test('a periodic\'s started records the fire over the record read and adds its heartbeat line, and a failed launch writes neither', async () => {
    const { ctx, fired, beats } = sweepContext();
    const plan = await planSweep(fire, ctx) as any;
    const periodic = plan.launches[0];
    await periodic.started({ outcome: 'failed', sessionUrl: null, status: 1, output: '' }, '2026-09-25T12:01:00.000Z');
    assert.deepEqual(fired, []);
    assert.deepEqual(beats, []);
    await periodic.started({ outcome: 'dispatched', sessionUrl: URL, status: 0, output: '' }, '2026-09-25T12:01:00.000Z');
    assert.deepEqual(fired, [{ repo: REPO, name: RETRO.name, read: LAST_FIRE, record: { at: '2026-09-25T12:01:00.000Z', session: URL, baseline: false } }]);
    assert.deepEqual(beats, [{ repo: REPO, beat: { periodics: [{ name: RETRO.name, at: '2026-09-25T12:01:00.000Z', by: { days: 7 }, session: URL, state: 'open' }] } }]);
  });

  test('done records the sweep and adds pickup\'s heartbeat line once a launch started', async () => {
    const { ctx, swept, beats } = sweepContext();
    const plan = await planSweep(fire, ctx) as any;
    const [, ticket] = plan.launches;
    await plan.done({ dispatched: [ran(ticket, 'dispatched')], left: [] });
    assert.deepEqual(swept, [{ repo: REPO, at: new Date(NOW).toISOString() }]);
    assert.deepEqual(beats, [{ repo: REPO, beat: { pickup: { at: new Date(NOW).toISOString(), started: 1 } } }]);
    assert.deepEqual(plan.unread, []);
    assert.equal(plan.result.heartbeat, false, 'pickup\'s line is run\'s to write');
  });

  test('done leaves the sweep unrecorded where a ticket\'s launch failed or the window left it, and writes pickup\'s line all the same', async () => {
    for (const how of ['failed', 'left']) {
      const { ctx, swept, beats, logged } = sweepContext();
      const plan = await planSweep(fire, ctx) as any;
      const [periodic, ticket] = plan.launches;
      if (how === 'failed') await ticket.started({ outcome: 'failed', sessionUrl: null, status: 1, output: '' }, '2026-09-25T12:01:00.000Z');
      const dispatched = how === 'failed' ? [ran(periodic, 'dispatched'), ran(ticket, 'failed')] : [ran(periodic, 'dispatched')];
      await plan.done({ dispatched, left: how === 'left' ? [ticket] : [] });
      assert.deepEqual(swept, [], how);
      assert.ok(logged.some((l) => l.event === 'dispatch-pickup' && l.outcome === 'swept, with tickets left for the next fire, so not recorded'), how);
      assert.equal(beats.filter((b: any) => b.beat.pickup !== undefined).length, 1, how);
    }
  });

  test('done records nothing, and writes no pickup line, where every claim or launch failed', async () => {
    const { ctx, swept, beats } = sweepContext();
    const plan = await planSweep(fire, ctx) as any;
    const [periodic, ticket] = plan.launches;
    await plan.done({ dispatched: [ran(periodic, 'failed'), ran(ticket, 'failed')], left: [] });
    assert.deepEqual(swept, []);
    assert.deepEqual(beats, []);
  });

  test('a repo whose last sweep is too recent is not swept, and its periodics still plan', async () => {
    const { ctx, logged } = sweepContext();
    (ctx as any).state.sweep = async () => new Date(NOW - 60 * 60 * 1000).toISOString();
    const plan = await planSweep(fire, ctx) as any;
    assert.deepEqual(plan.launches.map((l: any) => l.issue), [null]);
    assert.ok(logged.some((l) => l.event === 'dispatch-pickup' && l.outcome === 'not due'));
  });

  test('with DispatchCap 0, plans nothing', async () => {
    const { ctx } = sweepContext({ over: { cap: 0 } });
    const plan = await planSweep(fire, ctx) as any;
    assert.deepEqual(plan.launches, []);
  });
});
