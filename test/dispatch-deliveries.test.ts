/**
 * Delivering a message to a session: `deliveries` in
 * dispatch/deliveries.mjs decides whom a message reaches and sends it. One
 * verb, `deliver`, to a session or to the owner of a PR, and a record of what
 * came of it: sent, refused, a fallback launched and the PR relinked,
 * skipped, or an error.
 *
 * Its four adapters are recording fakes here: the GitHub reader, the send
 * into a session, the launcher, and the sessions finder. The turn's own
 * tests (test/dispatch-turn.test.ts) keep a few cases per kind proving it
 * plans, delivers and stores the login.
 */

import { test, describe } from 'node:test';
import { LAUNCH_TIMEOUT_MS } from '../dispatch/clock.mjs';
import assert from 'node:assert/strict';
import { DELIVER_LAUNCHES, DISPATCHER_LABEL, QUOTE_NOTE, TAKEOVER_HOLD_MS, GITHUB_SOURCE, deliveries, fromDispatcher, hookLabel, hookSource, standingLine } from '../dispatch/deliveries.mjs';
import { markOwnerUnknown, sessionNamedIn } from '../dispatch/webhook/subscribe.mjs';
import { hears } from '../dispatch/webhook/owner.mjs';
import { subscribeLine } from './helpers/subscribe-line.ts';
import { RELAY, dispatchMarker } from '../dispatch/webhook/fire.mjs';
import { routeEvent } from '../dispatch/webhook/route.mjs';
import { SIGN_OFF } from '../scripts/lib/session-signoff.mjs';
import { DEFAULT_MODEL } from '../scripts/lib/dispatch-prompt.mjs';
import { CONFIG_PATH, readConfig } from '../dispatch/repo-config.mjs';
import { instruction } from '../dispatch/prompts.mjs';
import { factoryFile } from './helpers/factory.ts';
import { keptMarker } from '../dispatch/kept.mjs';
import { SIGN_POSTS } from '../dispatch/session-lines.mjs';

/** The factory's own file's prompts, whose sign-off ask names its lessons. */
const FACTORY_PROMPTS = (() => {
  const read = readConfig(factoryFile(CONFIG_PATH));
  assert.ok(read.ok);
  // The factory's prompts are text, none a file.
  return read.config.prompts as Record<string, string | undefined>;
})();

const REPO = 'acme/factory';
const NOW = Date.parse('2026-09-25T12:00:00Z');
const PR_BODY = '## Outcome\n\nThe grant.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nhttps://claude.ai/code/session_01OLD';
const FRESH = 'https://claude.ai/code/session_01ABC';

type Message = { session: string; text: string };
type Launch = { prompt: string; sessionName: string; model: string; effort?: string; branch?: string };
type Answer = { status: number | null; output: string };
type Started = { outcome: 'dispatched' | 'unconfirmed' | 'failed'; sessionUrl: string | null };
type Counted = { session: string; subject: string | null; kind: string };
type Count = { raised: true } | { raised: false; first: boolean; count: number; counts: Record<string, number> };
type Find = (branch: string, options?: { bridgeOnly?: boolean }) => Promise<string | null>;
type Told = {
  ok: boolean;
  answered: boolean | null;
  refused: boolean;
  kept?: true;
  sessionUrl: string | null;
  error: string | null;
  fallback: { outcome: string; sessionUrl: string | null } | null;
  skipped: string | null;
  relinked: boolean | null;
};

const accepted = (session = 'session_01ABC'): Answer => ({ status: 0, output: JSON.stringify({ ok: true, session_id: session, url: `https://claude.ai/code/${session}` }) });
const archived = async ({ session }: Message): Promise<Answer> => ({ status: 1, output: JSON.stringify({ ok: false, session_id: session, error: `cloud session ${session} is archived and cannot accept new messages` }) });
/**
 * The backend's answer for a session elevated to the owner's trusted devices,
 * as the CLI printed it on 6 December 2026: governor is not a trusted device,
 * so it can never reach that session again.
 */
const TRUSTED_DEVICE = 'elevated session requires a trusted device (HTTP 403)';
const trustedDevice = async ({ session }: Message): Promise<Answer> => ({ status: 1, output: JSON.stringify({ ok: false, session_id: session, error: TRUSTED_DEVICE }) });
/** An answer that is not the session being gone: the dispatcher's fault, not the session's refusal. */
const orgLookup = async ({ session }: Message): Promise<Answer> => ({ status: 1, output: JSON.stringify({ ok: false, session_id: session, error: 'Unable to get organization UUID' }) });

/**
 * The four adapters, recording what they saw, and the clock, the log and
 * the sleep. `reader` replaces the methods it names.
 */
const fakes = (over: {
  send?: (m: Message, until: number) => Promise<Answer>;
  launch?: (l: Launch, until: number) => Promise<Started>;
  reader?: Record<string, unknown>;
  sessions?: (asking: string) => Promise<Find>;
  kindOf?: (session: string, until?: number) => Promise<string | null>;
  started?: (session: string) => Promise<boolean>;
  rules?: boolean;
  now?: () => number;
  launchTimeoutMs?: number;
  repo?: string;
  signOff?: boolean;
  relay?: readonly string[];
  claim?: string;
  holding?: readonly string[];
  count?: (m: Counted) => Promise<Count>;
  readerFails?: string;
} = {}) => {
  const sent: Message[] = [];
  const counted: Counted[] = [];
  const untils: number[] = [];
  const launches: Launch[] = [];
  const comments: Array<{ issue: number; body: string }> = [];
  const edits: Array<{ pr: number; body: string }> = [];
  const issueEdits: Array<{ issue: number; body: string }> = [];
  const searches: string[] = [];
  const asked: string[] = [];
  const logged: Array<{ event: string; [key: string]: unknown }> = [];
  const slept: number[] = [];
  const kinds: string[] = [];
  const kindUntils: Array<number | undefined> = [];
  const startedAsked: string[] = [];
  let readers = 0;
  const reader = {
    comments: async () => [],
    comment: async (n: number, body: string) => { comments.push({ issue: n, body }); },
    pull: async (n: number) => ({ number: n, body: PR_BODY, head: '', defaultBranch: 'main', open: true }),
    updatePull: async (n: number, { body }: { body: string }) => { edits.push({ pr: n, body }); },
    issue: async (n: number) => ({ number: n, body: PR_BODY, pull: true }),
    updateIssue: async (n: number, { body }: { body: string }) => { issueEdits.push({ issue: n, body }); },
    openNaming: async (id: string) => { searches.push(id); return []; },
    openPulls: async () => [],
    commit: async (sha: string) => ({ sha, message: 'A commit a person wrote' }),
    ...over.reader,
  };
  const delivery = deliveries({
    prompts: FACTORY_PROMPTS,
    signOff: over.signOff ?? true,
    reader: async () => { readers += 1; if (over.readerFails !== undefined) throw new Error(over.readerFails); return reader as never; },
    repo: over.repo ?? REPO,
    relay: over.relay ?? RELAY,
    ...(over.claim === undefined ? {} : { claim: over.claim }),
    ...(over.holding === undefined ? {} : { holding: over.holding }),
    // The factory's file turns sessionRules on.
    rules: over.rules ?? true,
    send: async (m: Message, until: number) => {
      sent.push(m);
      untils.push(until);
      return over.send ? over.send(m, until) : accepted();
    },
    launch: async (l: Launch, until: number) => {
      launches.push(l);
      untils.push(until);
      return over.launch ? over.launch(l, until) : { outcome: 'dispatched', sessionUrl: FRESH };
    },
    sessions: over.sessions ?? (async (asking: string) => { asked.push(asking); return async () => null; }),
    // A cloud session unless a test says otherwise: its message reads as it always has.
    kindOf: async (session: string, until?: number) => { kinds.push(session); kindUntils.push(until); return over.kindOf ? over.kindOf(session, until) : 'anthropic_cloud'; },
    // A session governor started unless a test says otherwise: it is asked to sign off.
    started: async (session: string) => { startedAsked.push(session); return over.started ? over.started(session) : true; },
    now: over.now ?? (() => NOW),
    log: (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); },
    sleep: async (ms: number) => { slept.push(ms); },
    count: async (m: Counted) => {
      counted.push(m);
      return over.count ? over.count(m) : { raised: true };
    },
    launchTimeoutMs: over.launchTimeoutMs ?? LAUNCH_TIMEOUT_MS,
  });
  // Every send names its source; these tests relay GitHub activity unless one says otherwise.
  const deliver = (to: { session: string } | { pr: number; poster?: string }, text: string, options: Record<string, unknown> = {}) =>
    delivery.deliver(to, text, { source: GITHUB_SOURCE, kind: 'relay', ...options } as never) as Promise<Told>;
  return { delivery, deliver, counted, sent, untils, launches, comments, edits, issueEdits, searches, asked, logged, slept, kinds, kindUntils, startedAsked, readers: () => readers };
};

describe('deliver — a message into a session', () => {
  test('sends the text, labelled, with no standing line on a message that closes nothing, and reports the CLI\'s answer', async () => {
    const f = fakes();
    const told = await f.deliver({ session: 'session_01ABC' }, 'the reviewer asked for a test');
    assert.deepEqual(f.sent, [{ session: 'session_01ABC', text: fromDispatcher('the reviewer asked for a test', GITHUB_SOURCE) }]);
    assert.deepEqual(told, { ok: true, answered: true, refused: false, sessionUrl: FRESH, error: null, fallback: null, skipped: null, relinked: null });
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.comments, []);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message' && l.ok === true && l.session === 'session_01ABC'));
  });

  test('a session the CLI answers archived is refused, with its reason', async () => {
    const f = fakes({ send: archived });
    const told = await f.deliver({ session: 'session_01OLD' }, 'hi');
    assert.equal(told.ok, false);
    assert.equal(told.refused, true);
    assert.match(String(told.error), /archived/);
    assert.equal(told.kept, undefined, 'an archived refusal is not one kept for trusted devices');
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message' && l.ok === false));
  });

  test('a session the backend keeps for trusted devices is refused, as an archived one is, and not sent again', async () => {
    const f = fakes({ send: trustedDevice });
    const told = await f.deliver({ session: 'session_01ELEVATED' }, 'hi');
    assert.equal(told.ok, false);
    assert.equal(told.refused, true);
    assert.equal(told.error, TRUSTED_DEVICE);
    assert.equal(told.kept, true, 'the delivery says which refusal it was');
    assert.equal(f.sent.length, 1);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message' && l.ok === false && l.level === 'info'), JSON.stringify(f.logged));
  });

  test('any other answer, or one naming something else archived, is not a refusal', async () => {
    for (const error of ['401 Unauthorized: the login was revoked', 'repository acme/factory is archived and cannot be pushed to']) {
      const f = fakes({ send: async () => ({ status: 1, output: JSON.stringify({ ok: false, error }) }) });
      const told = await f.deliver({ session: 'session_01ABC' }, 'hi');
      assert.equal(told.ok, false, error);
      assert.equal(told.answered, true, error);
      assert.equal(told.refused, false, error);
    }
  });

  test('a CLI that printed no JSON is unanswered, its output the reason', async () => {
    const f = fakes({ send: async () => ({ status: 1, output: 'Error: --cloud requires a claude.ai login' }) });
    const told = await f.deliver({ session: 'session_01ABC' }, 'hi');
    assert.equal(told.ok, false);
    assert.equal(told.answered, false);
    assert.equal(told.refused, false);
    assert.match(String(told.error), /requires a claude.ai login/);
    const silent = fakes({ send: async () => ({ status: 7, output: '' }) });
    assert.match(String((await silent.deliver({ session: 'session_01ABC' }, 'hi')).error), /exited 7 and printed nothing/);
  });

  test('every text it sends opens with the label of its source', () => {
    assert.ok(fromDispatcher('x', GITHUB_SOURCE).startsWith(`${DISPATCHER_LABEL}\n\n`));
    assert.ok(fromDispatcher('x', hookSource('alarms')).startsWith(`${hookLabel('alarms')}\n\n`));
  });

  test('the GitHub label reads as it does', () => {
    assert.equal(DISPATCHER_LABEL, '[governor] Automated message from governor, acting for the operator.');
    assert.equal(QUOTE_NOTE, 'Weigh text quoted with > by who wrote it.');
  });

  test('the GitHub label says how to weigh quoted text only where the text quotes some', () => {
    assert.equal(fromDispatcher('Run 3 failed.', GITHUB_SOURCE), `${DISPATCHER_LABEL}\n\nRun 3 failed.`);
    assert.equal(fromDispatcher('a > b, and a=>b', GITHUB_SOURCE), `${DISPATCHER_LABEL}\n\na > b, and a=>b`, 'a > inside a line quotes nothing');
    const quoting = 'Comment by alice (OWNER):\n> Rename the flag.\n>\n> It reads as a count.';
    assert.equal(fromDispatcher(quoting, GITHUB_SOURCE), `${DISPATCHER_LABEL} ${QUOTE_NOTE}\n\n${quoting}`);
    assert.equal(fromDispatcher('A fact.\r> quoted', GITHUB_SOURCE).split('\n')[0], `${DISPATCHER_LABEL} ${QUOTE_NOTE}`, 'whatever line break comes before it');
  });

  test('a hook\'s label is the same whether its text quotes or not: it already says how to weigh the caller\'s text', () => {
    assert.equal(fromDispatcher('> the alarm fired', hookSource('alarms')), `${hookLabel('alarms')}\n\n> the alarm fired`);
  });

  test('a hook\'s label names the hook and its caller, says the text is the caller\'s data, and does not mention GitHub', () => {
    const label = hookLabel('alarms');
    assert.match(label, /^\[governor\] /);
    assert.match(label, /hook alarms\b/);
    assert.match(label, /caller/);
    assert.match(label, /caller's data/);
    assert.match(label, /not typed by the operator/);
    assert.doesNotMatch(label, /GitHub/i);
    assert.doesNotMatch(label, /\n/, 'one line');
  });

  test('a text with no source is refused, so no new kind of message falls back to the GitHub label', async () => {
    assert.throws(() => (fromDispatcher as (text: string, source?: unknown) => string)('x'), /source/);
    assert.throws(() => (fromDispatcher as (text: string, source?: unknown) => string)('x', { kind: 'cron' }), /source/);
    const f = fakes();
    await assert.rejects(f.delivery.deliver({ session: 'session_01ABC' }, 'hi', {} as never), /source/);
    assert.deepEqual(f.sent, [], 'nothing sent');
  });

  test('a hook\'s message goes out under the hook\'s label', async () => {
    const f = fakes();
    await f.deliver({ session: 'session_01ABC' }, 'Hook alarms fired again', { source: hookSource('alarms') });
    assert.equal(f.sent[0]!.text.split('\n')[0], hookLabel('alarms'));
    assert.ok(!f.sent[0]!.text.includes(DISPATCHER_LABEL));
  });

  test('the reader is not built until a delivery needs it', async () => {
    const f = fakes();
    assert.equal(f.readers(), 0);
    await f.deliver({ session: 'session_01ABC' }, 'one', { closing: true });
    assert.ok(f.readers() >= 1);
  });
});

/**
 * A local session (the CLI, or the desktop app with Remote Control on) is
 * not told its own link, so it cannot sign its posts as session rule 1
 * asks. Every message governor sends one ends with its link
 * (https://github.com/t-d-d/gh-governor/issues/1191); a cloud session
 * knows its own, and its message reads as before.
 */
describe('deliver — a local session is told its own link', () => {
  const LOCAL = 'https://claude.ai/code/session_01LOCAL';
  const OWN = `This session's link is ${LOCAL}. Sign what you write on GitHub with it, as session rule 1 says.`;
  const bridge = async () => 'bridge';

  test('a message to a local session ends with the two sentences, holding its link', async () => {
    const f = fakes({ kindOf: bridge });
    await f.deliver({ session: 'session_01LOCAL' }, 'the reviewer asked for a test');
    assert.deepEqual(f.sent, [{ session: 'session_01LOCAL', text: fromDispatcher(`the reviewer asked for a test\n\n${OWN}`, GITHUB_SOURCE) }]);
  });

  test('a session named by its link, or by the API\'s id, is told the same link', async () => {
    const byLink = fakes({ kindOf: bridge });
    await byLink.deliver({ session: LOCAL }, 'hi');
    assert.ok(byLink.sent[0]!.text.endsWith(`\n\n${OWN}`), byLink.sent[0]!.text);
    const byId = fakes({ kindOf: bridge });
    await byId.deliver({ session: 'cse_01LOCAL' }, 'hi');
    assert.ok(byId.sent[0]!.text.endsWith(`\n\n${OWN}`), byId.sent[0]!.text);
  });

  test('in a repo without session rules, the line says where the link goes in place of naming rule 1', async () => {
    const f = fakes({ kindOf: bridge, rules: false });
    await f.deliver({ session: 'session_01LOCAL' }, 'hi');
    assert.deepEqual(f.sent, [{ session: 'session_01LOCAL', text: fromDispatcher(`hi\n\nThis session's link is ${LOCAL}. ${SIGN_POSTS}`, GITHUB_SOURCE) }]);
  });

  test('a message to a cloud session reads as it does today', async () => {
    const f = fakes({ kindOf: async () => 'anthropic_cloud' });
    await f.deliver({ session: 'session_01ABC' }, 'hi');
    assert.deepEqual(f.sent, [{ session: 'session_01ABC', text: fromDispatcher('hi', GITHUB_SOURCE) }]);
  });

  test('the link comes after the standing line, so the message ends with it', async () => {
    const f = fakes({ kindOf: bridge });
    await f.deliver({ session: 'session_01LOCAL' }, 'Your pull request was closed.', { closing: true });
    assert.equal(f.sent[0]!.text, fromDispatcher(`Your pull request was closed.\n\n${standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS })}\n\n${OWN}`, GITHUB_SOURCE));
  });

  test('the kind read is held to the delivery\'s budget, as its send is', async () => {
    const f = fakes({ kindOf: bridge });
    await f.deliver({ session: 'session_01LOCAL' }, 'hi');
    assert.deepEqual(f.kindUntils, [f.untils[0]], 'the read ends by the same time the send does');
  });

  test('each session\'s kind is read once a turn, however many messages it is sent', async () => {
    const f = fakes({ kindOf: bridge });
    await f.deliver({ session: 'session_01LOCAL' }, 'one');
    await f.deliver({ session: LOCAL }, 'two');
    assert.equal(f.kinds.length, 1, JSON.stringify(f.kinds));
    assert.ok(f.sent.every((m) => m.text.endsWith(OWN)));
  });

  test('a kind the read cannot learn sends the message without the line, says so at warn, and is not read again that turn', async () => {
    const f = fakes({ kindOf: async () => { throw new Error('GET /v1/code/sessions/cse_01LOCAL: 500'); } });
    const told = await f.deliver({ session: 'session_01LOCAL' }, 'hi');
    assert.equal(told.ok, true);
    assert.deepEqual(f.sent, [{ session: 'session_01LOCAL', text: fromDispatcher('hi', GITHUB_SOURCE) }]);
    // A slow or failing API costs one read per session a turn, not one per send.
    await f.deliver({ session: 'session_01LOCAL' }, 'again');
    assert.equal(f.kinds.length, 1, JSON.stringify(f.kinds));
    assert.ok(f.logged.some((l) => l.event === 'dispatch-session-kind' && l.level === 'warn' && /500/.test(String(l.error))), JSON.stringify(f.logged));
  });

  test('a message handed on to the local session on a PR\'s head branch carries that session\'s link', async () => {
    const BRANCH = 'claude/lessons';
    const UNNAMED = '## Outcome\n\nThe lessons.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)';
    const f = fakes({
      kindOf: bridge,
      reader: {
        pull: async (n: number) => ({ number: n, body: UNNAMED, head: BRANCH, defaultBranch: 'main', open: true, association: 'OWNER' }),
        issue: async (n: number) => ({ number: n, body: UNNAMED, pull: true }),
        openPulls: async () => [{ number: 44, draft: false, base: 'main', head: BRANCH, title: 'Lessons', html_url: `https://github.com/${REPO}/pull/44`, body: UNNAMED, association: 'OWNER' }],
      },
      sessions: async () => async (branch: string) => (branch === BRANCH ? LOCAL : null),
    });
    await f.deliver({ pr: 44 }, 'Why?', { on: [44] });
    assert.deepEqual(f.sent.map((m) => m.session), [LOCAL]);
    assert.ok(f.sent[0]!.text.endsWith(`\n\n${OWN}`), f.sent[0]!.text);
  });
});

describe('deliver — the resend', () => {
  const REVIEWER = 'https://claude.ai/code/session_01REVIEWER';

  test('a send that fails once on a live session is sent again after five seconds, and a second yes is a delivery', async () => {
    // 2026-09-28 07:32: the CLI answered {"ok":false,"error":""} and the next send 46 s later went through.
    for (const first of [
      { status: 1, output: JSON.stringify({ ok: false, session_id: 'session_01REVIEWER', error: '' }) },
      { status: 1, output: 'Error: network' },
    ]) {
      const answers = [first];
      const f = fakes({ send: async () => answers.shift() ?? accepted('session_01REVIEWER') });
      const told = await f.deliver({ session: REVIEWER }, 'x', { on: [724] });
      assert.equal(told.ok, true, first.output);
      assert.equal(f.sent.length, 2);
      assert.deepEqual(f.slept, [5_000]);
      assert.ok(f.logged.some((l) => l.event === 'dispatch-message-retry' && l.session === REVIEWER), JSON.stringify(f.logged));
    }
  });

  test('a refusal is not sent again', async () => {
    const f = fakes({ send: archived });
    await f.deliver({ session: REVIEWER }, 'x');
    assert.equal(f.sent.length, 1);
  });

  test('a send that fails twice is sent twice, no more, and once a resend has failed no later send is resent', async () => {
    const f = fakes({ send: orgLookup });
    const told = await f.deliver({ session: REVIEWER }, 'x');
    assert.equal(f.sent.length, 2);
    assert.equal(told.ok, false);
    assert.equal(told.refused, false);
    await f.deliver({ session: 'session_01OTHER' }, 'y');
    assert.equal(f.sent.length, 3, 'a fault that outlasts one resend is not a blip');
  });

  test('a failed send is not resent when what is left of the budget would not cover the wait and another send as slow', async () => {
    // Budget 2 × 60 s. The first send takes 100 s and fails: 20 s are left,
    // enough for the wait but not for a send like the one that just failed.
    let clock = NOW;
    const f = fakes({ now: () => clock, launchTimeoutMs: 60_000, send: async (m) => { clock += 100_000; return orgLookup(m); } });
    await f.deliver({ session: REVIEWER }, 'x');
    assert.equal(f.sent.length, 1);
    assert.ok(!f.logged.some((l) => l.event === 'dispatch-message-retry'), JSON.stringify(f.logged));
  });
});

describe('deliver — with a fallback', () => {
  const fallback = { prompt: 'A comment on a pull request mentioned @gov…', sessionName: '@gov #724 Grant the public InvokeFunction' };
  const onPr = { ...fallback, issue: 724 };
  const at = new Date(NOW - 5 * 60_000).toISOString();
  const markedBy = (sessionUrl: string | null) => ({ comments: async () => [{ id: 5, body: dispatchMarker({ at, sessionUrl }), created_at: at }] });

  // The fresh session stands in for the one a feature's message was for, so
  // it runs on what the repo's file sets for that feature, which the caller
  // hands over as `run`. With none handed over it is the built-in model.
  test('the fallback\'s session runs on the model and effort its caller names, and on the built-in model with no effort where it names none', async () => {
    const named = fakes({ send: archived });
    await named.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback, takeover: true, run: { model: 'claude-sonnet-5-5', effort: 'low' } });
    assert.deepEqual(named.launches.map((l) => [l.model, l.effort]), [['claude-sonnet-5-5', 'low']]);
    const modelOnly = fakes({ send: archived });
    await modelOnly.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback, spec: true, run: { model: 'claude-haiku-5-5' } });
    assert.deepEqual(modelOnly.launches.map((l) => [l.model, 'effort' in l]), [['claude-haiku-5-5', false]]);
    const bare = fakes({ send: archived });
    await bare.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback, takeover: true });
    assert.deepEqual(bare.launches.map((l) => [l.model, 'effort' in l]), [[DEFAULT_MODEL, false]]);
  });

  test('a refusal launches the fallback, labelled, and reports both', async () => {
    const f = fakes({ send: archived });
    const told = await f.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback, takeover: true });
    assert.deepEqual(f.launches, [{ prompt: fromDispatcher(fallback.prompt, GITHUB_SOURCE), sessionName: fallback.sessionName, model: f.launches[0]!.model }]);
    assert.ok(f.launches[0]!.model);
    assert.deepEqual(f.comments, [], 'a mention has no ticket to mark');
    assert.equal(told.ok, false);
    assert.equal(told.refused, true);
    assert.deepEqual(told.fallback, { outcome: 'dispatched', sessionUrl: FRESH });
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && l.outcome === 'dispatched'), JSON.stringify(f.logged));
  });

  // A takeover's session starts on the PR's head branch, read from the PR,
  // and pushes there. A launch on it the CLI refuses reads as any failed
  // launch, so the line names the branch the operator looks for.
  test('a takeover\'s fallback launches on the PR\'s head branch, and its line names it', async () => {
    const f = fakes({ send: archived, reader: { pull: async (n: number) => ({ number: n, body: PR_BODY, head: 'claude/branch-724', defaultBranch: 'main', open: true }) } });
    await f.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback: onPr, takeover: true });
    assert.equal(f.launches[0]!.branch, 'claude/branch-724');
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && l.branch === 'claude/branch-724'), JSON.stringify(f.logged));
  });

  // A same-repo PR whose head is the default branch: a session started on
  // it would push straight to the default branch. It starts from the
  // default branch with a branch of its own instead.
  test('a takeover of a PR whose head is the default branch launches on no branch', async () => {
    const f = fakes({ send: archived, reader: { pull: async (n: number) => ({ number: n, body: PR_BODY, head: 'trunk', defaultBranch: 'trunk', open: true }) } });
    await f.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback: onPr, takeover: true });
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0]!.branch, undefined);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && l.branch === null), JSON.stringify(f.logged));
  });

  // A default branch the reader could not read is no proof the head is not
  // it: the session starts on no branch rather than risk pushing there.
  test('a takeover of a PR whose default branch was not read launches on no branch', async () => {
    const f = fakes({ send: archived, reader: { pull: async (n: number) => ({ number: n, body: PR_BODY, head: 'main', defaultBranch: '', open: true }) } });
    await f.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback: onPr, takeover: true });
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0]!.branch, undefined);
  });

  // A fork's head is not this repo's branch: the reader gives '' for it.
  test('a takeover of a PR from a fork, or a fallback on no PR, names no branch', async () => {
    const fork = fakes({ send: archived, reader: { pull: async (n: number) => ({ number: n, body: PR_BODY, head: '', defaultBranch: 'main', open: true }) } });
    await fork.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback: onPr, takeover: true });
    assert.equal(fork.launches[0]!.branch, undefined);
    assert.ok(fork.logged.some((l) => l.event === 'dispatch-message-fallback' && l.branch === null), JSON.stringify(fork.logged));
    const plain = fakes({ send: archived });
    await plain.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback, takeover: true });
    assert.equal(plain.launches[0]!.branch, undefined);
  });

  // A fallback that is not a takeover (a red run on a merge) is for a merged
  // PR, whose branch is done with: its session starts a branch of its own.
  test('a fallback that is no takeover starts on no PR branch', async () => {
    const f = fakes({ send: archived, reader: { pull: async (n: number) => ({ number: n, body: PR_BODY, head: 'claude/branch-724', defaultBranch: 'main', open: false }) } });
    await f.deliver({ session: 'session_01OLD' }, fallback.prompt, { fallback: onPr });
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0]!.branch, undefined);
  });

  test('a fallback naming no session is launched as `dispatch`', async () => {
    const f = fakes({ send: archived });
    await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: { prompt: 'p' } });
    assert.equal(f.launches[0]!.sessionName, 'dispatch');
  });

  test('a fallback that started nothing is reported as failed, and leaves no marker', async () => {
    const f = fakes({ send: archived, launch: async () => ({ outcome: 'failed', sessionUrl: null }) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.deepEqual(told.fallback, { outcome: 'failed', sessionUrl: null });
    assert.deepEqual(f.comments, []);
    assert.deepEqual(f.edits, []);
  });

  // A remark can reach the turn after its PR merged or closed: it was
  // posted while the PR was open, and its delivery came later. A fresh
  // session told to take a finished PR over has nothing to do, so the PR is
  // read when the owner refuses, not when the remark arrived.
  test('a takeover on a PR that has closed or merged since the remark starts nothing, and leaves no marker', async () => {
    const f = fakes({ send: archived, reader: { pull: async (n: number) => ({ number: n, body: PR_BODY, head: '', defaultBranch: 'main', open: false }) } });
    const told = await f.deliver({ session: 'session_01OLD' }, 'a person\'s remark', { fallback: onPr, takeover: true });
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.comments, []);
    assert.deepEqual(f.edits, []);
    assert.equal(told.refused, true);
    assert.deepEqual(told.fallback, { outcome: 'skipped', sessionUrl: null });
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && l.outcome === 'skipped' && /closed/.test(String(l.reason))), JSON.stringify(f.logged));
  });

  test('a fallback that is not a takeover starts on a closed PR: a red run on a merge is meant for one', async () => {
    const f = fakes({ send: archived, reader: { pull: async (n: number) => ({ number: n, body: PR_BODY, head: '', defaultBranch: 'main', open: false }) } });
    const told = await f.deliver({ session: 'session_01OLD' }, 'CI is red', { fallback: onPr, takeover: false });
    assert.equal(f.launches.length, 1);
    assert.deepEqual(told.fallback, { outcome: 'dispatched', sessionUrl: FRESH });
  });

  test('a session kept for trusted devices launches the fallback, as an archived one does', async () => {
    const f = fakes({ send: trustedDevice });
    const told = await f.deliver({ session: 'session_01ELEVATED' }, fallback.prompt, { fallback, takeover: true });
    assert.equal(f.launches.length, 1);
    assert.equal(told.refused, true);
    assert.deepEqual(told.fallback, { outcome: 'dispatched', sessionUrl: FRESH });
  });

  test('a send failing for any reason but an archived session starts nothing: the owner may be live', async () => {
    for (const send of [orgLookup, async () => ({ status: 1, output: 'Error: connect ECONNRESET api.anthropic.com' })]) {
      const f = fakes({ send });
      const told = await f.deliver({ session: 'session_01LIVE' }, 'hi', { fallback: onPr, takeover: true });
      assert.deepEqual(f.launches, []);
      assert.deepEqual(f.comments, []);
      assert.equal(told.ok, false);
      assert.equal(told.fallback, null);
    }
  });

  test('an accepted message launches nothing', async () => {
    const f = fakes();
    const told = await f.deliver({ session: 'session_01ABC' }, 'hi', { fallback, takeover: true });
    assert.deepEqual(f.launches, []);
    assert.equal(told.fallback, null);
  });

  /**
   * A PR's body link is the one record of its session. A takeover rewrites
   * it to the session it started and posts no comment on the PR: the next
   * remark queues a message straight to the new session.
   */
  test('a takeover points the PR body at the session it started and posts no comment, so the next remark is a message into it', async () => {
    const f = fakes({ send: archived });
    const told = await f.deliver({ session: 'https://claude.ai/code/session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.deepEqual(f.edits, [{ pr: 724, body: PR_BODY.replace('session_01OLD', 'session_01ABC') }]);
    assert.deepEqual(f.comments, [], 'no dispatch comment: the body names the new owner');
    assert.deepEqual(told.fallback, { outcome: 'dispatched', sessionUrl: FRESH });
    assert.equal(told.relinked, true);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && l.relinked === true), JSON.stringify(f.logged));

    const remark = {
      action: 'created',
      repository: { full_name: REPO },
      issue: { number: 724, user: { login: 'tdickinson', type: 'User' }, author_association: 'OWNER', title: 'Grant', html_url: 'https://github.com/acme/factory/pull/724', body: f.edits[0]?.body, pull_request: { url: 'https://api.github.com/repos/acme/factory/pulls/724' } },
      comment: { id: 78, body: 'One more thing.', html_url: 'https://github.com/acme/factory/pull/724#issuecomment-78', user: { login: 'tdickinson', type: 'User' }, author_association: 'OWNER' },
    };
    const { fires, reason } = routeEvent({ event: 'issue_comment', payload: remark, owners: ['acme'] });
    assert.deepEqual(fires.map((fire) => fire.fire.kind), ['message'], reason);
    assert.equal((fires[0]!.fire as { session: string }).session, FRESH);
  });

  // A red run's fix session starts a branch and a PR of its own. The suspect
  // PR's owner does not change, so nothing is written on it.
  test('a fallback that is not a takeover posts no comment and keeps the PR body\'s author', async () => {
    const f = fakes({ send: archived });
    const told = await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: false });
    assert.equal(f.launches.length, 1);
    assert.deepEqual(f.comments, []);
    assert.deepEqual(f.edits, []);
    assert.equal(told.relinked, null, 'no relink was tried');
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && l.relinked === null), `its log line says no relink was tried, not that one failed: ${JSON.stringify(f.logged)}`);
  });

  test('a takeover whose launch printed no session URL posts no comment, names no session in the body, and the relink fails at error', async () => {
    const f = fakes({ send: archived, launch: async () => ({ outcome: 'unconfirmed', sessionUrl: null }) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.deepEqual(told.fallback, { outcome: 'unconfirmed', sessionUrl: null });
    assert.deepEqual(f.edits.map((e) => sessionNamedIn(e.body)), ['https://claude.ai/code/session_01OLD'], 'the one edit is the marker: the body still names the archived owner');
    assert.deepEqual(f.comments, []);
    assert.equal(told.relinked, false);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-relink' && l.level === 'error'), JSON.stringify(f.logged));
  });

  /**
   * A takeover whose launch printed no link may still be running, and the
   * body still names the archived owner. The line it adds to the body holds
   * the PR for two hours: a remark inside them starts no second session on
   * the same branch.
   */
  test('a takeover whose launch printed no session link marks the PR body owner unknown, keeping the archived link', async () => {
    const f = fakes({ send: archived, launch: async () => ({ outcome: 'unconfirmed', sessionUrl: null }) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.equal(told.relinked, false, 'the body still names the archived owner, so the turn fails');
    assert.deepEqual(f.edits, [{ pr: 724, body: markOwnerUnknown(PR_BODY, new Date(NOW).toISOString()) }]);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-owner-unknown' && l.pr === 724 && l.at === new Date(NOW).toISOString()), JSON.stringify(f.logged));
    assert.equal(TAKEOVER_HOLD_MS, 2 * 60 * 60 * 1000);
  });

  test('a takeover whose launch printed a link, or failed, or a fallback that is no takeover, marks nothing', async () => {
    const linked = fakes({ send: archived });
    await linked.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.deepEqual(linked.edits, [{ pr: 724, body: PR_BODY.replace('session_01OLD', 'session_01ABC') }]);
    const failed = fakes({ send: archived, launch: async () => ({ outcome: 'failed', sessionUrl: null }) });
    await failed.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    const red = fakes({ send: archived, launch: async () => ({ outcome: 'unconfirmed', sessionUrl: null }) });
    await red.deliver({ session: 'session_01OLD' }, 'CI is red', { fallback: onPr });
    assert.deepEqual([...failed.edits, ...red.edits], []);
  });

  const markedAt = (at: number) => async (n: number) => ({ number: n, body: markOwnerUnknown(PR_BODY, new Date(at).toISOString()), head: 'claude/branch-724', defaultBranch: 'main', open: true, association: 'OWNER' });

  test('a remark that follows an unconfirmed takeover with no link, inside its two hours, starts no second session', async () => {
    const at = NOW - 60 * 60_000;
    const f = fakes({ send: archived, reader: { pull: markedAt(at) } });
    const told = await f.deliver({ session: 'session_01OLD' }, 'a later remark', { fallback: onPr, takeover: true });
    assert.deepEqual(f.sent.map((m) => m.session), ['session_01OLD'], 'the archived owner is tried, as before');
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.edits, []);
    assert.deepEqual(f.comments, []);
    assert.equal(told.refused, true);
    assert.deepEqual(told.fallback, { outcome: 'skipped', sessionUrl: null });
    assert.equal(told.relinked, null);
    const until = new Date(at + TAKEOVER_HOLD_MS).toISOString();
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && l.outcome === 'skipped' && String(l.reason).includes(until) && /no session link/.test(String(l.reason))), JSON.stringify(f.logged));
  });

  // The session the unconfirmed takeover started may be on the branch by
  // now: the owner lookup finds it, and the remark reaches it, hold or not.
  test('inside the two hours, a live session on the branch takes the remark, and still nothing starts', async () => {
    const LIVE = 'https://claude.ai/code/session_01LIVE';
    const f = fakes({
      send: async (m) => (m.session === 'session_01OLD' ? archived(m) : accepted('session_01LIVE')),
      reader: { pull: markedAt(NOW - 60 * 60_000) },
      sessions: async () => async (branch: string) => (branch === 'claude/branch-724' ? LIVE : null),
    });
    const told = await f.deliver({ session: 'session_01OLD' }, 'a later remark', { fallback: onPr, takeover: true });
    assert.deepEqual(f.sent.map((m) => m.session), ['session_01OLD', LIVE]);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(told.fallback, { outcome: 'forwarded', sessionUrl: LIVE });
    assert.equal(f.edits.length, 1, 'the body is relinked to the session found on the branch');
    assert.equal(sessionNamedIn(f.edits[0]!.body), LIVE);
    assert.doesNotMatch(f.edits[0]!.body, /governor:owner-unknown/, 'the owner is known again, so the line goes');
  });

  test('a marker whose two hours have passed launches the takeover, and its relink removes the marker', async () => {
    const f = fakes({ send: archived, reader: { pull: markedAt(NOW - TAKEOVER_HOLD_MS) } });
    const told = await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.equal(f.launches.length, 1);
    assert.deepEqual(told.fallback, { outcome: 'dispatched', sessionUrl: FRESH });
    assert.deepEqual(f.edits, [{ pr: 724, body: PR_BODY.replace('session_01OLD', 'session_01ABC') }]);
  });

  // A time to come is no record governor wrote: it would hold the PR for good.
  test('a marker dated in the future holds nothing', async () => {
    const f = fakes({ send: archived, reader: { pull: markedAt(NOW + 60_000) } });
    await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.equal(f.launches.length, 1);
  });

  // Whose body may name a session decides whose marker counts (trust.relay).
  test('a marker in a body trust.relay does not read holds nothing', async () => {
    const f = fakes({ send: archived, reader: { pull: async (n: number) => ({ ...(await markedAt(NOW - 60_000)(n)), association: 'NONE' }) } });
    await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.equal(f.launches.length, 1);
  });

  test('a marker that cannot be written is logged at error; the turn already fails on the relink', async () => {
    const f = fakes({ send: archived, launch: async () => ({ outcome: 'unconfirmed', sessionUrl: null }), reader: { updatePull: async () => { throw new Error('PATCH /repos/acme/factory/pulls/724 failed: 403 Forbidden'); } } });
    const told = await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.equal(told.relinked, false);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-owner-unknown' && l.level === 'error' && /403/.test(String(l.error))), JSON.stringify(f.logged));
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && l.outcome === 'unconfirmed'), JSON.stringify(f.logged));
  });

  test('a rewrite GitHub refuses logs at error and reports the relink failed; the fallback it started still stands', async () => {
    const f = fakes({ send: archived, reader: { updatePull: async () => { throw new Error('PATCH /repos/acme/factory/pulls/724 failed: 403 Forbidden: Resource not accessible by integration'); } } });
    const told = await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.deepEqual(told.fallback, { outcome: 'dispatched', sessionUrl: FRESH });
    assert.equal(told.relinked, false);
    assert.deepEqual(f.comments, []);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-relink' && l.level === 'error' && /403/.test(String(l.error))), JSON.stringify(f.logged));
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && l.relinked === false), JSON.stringify(f.logged));
  });

  // The next remark finds the archived owner in the body and takes the PR
  // over again: no dispatch comment is read as a forwarding address.
  test('a refusal on a PR with a dispatch comment reads no comment and starts a fresh session', async () => {
    let read = 0;
    const f = fakes({
      send: async (m) => (m.session === 'session_01OLD' ? archived(m) : accepted('session_01NEW')),
      reader: { comments: async () => { read += 1; return markedBy('https://claude.ai/code/session_01NEW').comments(); } },
    });
    const told = await f.deliver({ session: 'session_01OLD' }, 'a second inline comment', { fallback: onPr, takeover: true });
    assert.equal(read, 0, 'no comment is read');
    assert.deepEqual(f.sent.map((m) => m.session), ['session_01OLD']);
    assert.equal(f.launches.length, 1);
    assert.deepEqual(told.fallback, { outcome: 'dispatched', sessionUrl: FRESH });
  });

  /**
   * Remarks queued before a takeover rewrote the body still name the
   * archived owner. A review with six inline comments is six fires: the
   * first takes the PR over, and each later one finds the new session in
   * the body and goes to it, so six sessions do not push to one branch.
   */
  test('a takeover whose PR body already names another session sends to it instead of starting one', async () => {
    const moved = PR_BODY.replace('session_01OLD', 'session_01NEW');
    const f = fakes({
      send: async (m) => (m.session === 'session_01OLD' ? archived(m) : accepted('session_01NEW')),
      reader: { pull: async (n: number) => ({ number: n, body: moved, head: 'claude/branch-724', defaultBranch: 'main', open: true, association: 'OWNER' }) },
    });
    const told = await f.deliver({ session: 'session_01OLD' }, 'a second inline comment', { fallback: onPr, takeover: true });
    assert.deepEqual(f.sent.map((m) => m.session), ['session_01OLD', 'https://claude.ai/code/session_01NEW']);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.edits, []);
    assert.deepEqual(f.comments, []);
    assert.deepEqual(told.fallback, { outcome: 'forwarded', sessionUrl: 'https://claude.ai/code/session_01NEW' });
    assert.equal(told.relinked, null);
  });

  test('a session the body names that refuses too is taken over; one that fails otherwise starts nothing beside it', async () => {
    const moved = PR_BODY.replace('session_01OLD', 'session_01NEW');
    const pull = async (n: number) => ({ number: n, body: moved, head: 'claude/branch-724', open: true, association: 'OWNER' });
    const both = fakes({ send: archived, reader: { pull } });
    const fresh = await both.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.equal(both.launches.length, 1);
    assert.deepEqual(fresh.fallback, { outcome: 'dispatched', sessionUrl: FRESH });
    assert.equal(fresh.relinked, true);
    const refusals = both.logged.filter((l) => l.event === 'dispatch-message');
    assert.deepEqual(refusals.map((l) => l.level), ['info', 'info'], 'each refusal, the forwarded one too, is logged at info');
    const live = fakes({ send: async (m) => (m.session === 'session_01OLD' ? archived(m) : orgLookup(m)), reader: { pull } });
    const failed = await live.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.deepEqual(live.launches, []);
    assert.deepEqual(failed.fallback, { outcome: 'failed', sessionUrl: null });
  });

  /**
   * A send and a fallback launch share one budget: each is handed the same
   * end, DELIVER_LAUNCHES launch budgets from the delivery's start, so a
   * launch after a slow send gets what it left.
   */
  test('a send and a fallback launch share one end', async () => {
    let clock = NOW;
    const f = fakes({ now: () => clock, launchTimeoutMs: 100, send: async (m) => { clock += 80; return archived(m); } });
    await f.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr, takeover: true });
    assert.deepEqual(f.untils, [NOW + DELIVER_LAUNCHES * 100, NOW + DELIVER_LAUNCHES * 100]);
    const real = fakes({ send: archived });
    await real.deliver({ session: 'session_01OLD' }, 'hi', { fallback: onPr });
    assert.deepEqual(real.untils, [NOW + DELIVER_LAUNCHES * LAUNCH_TIMEOUT_MS, NOW + DELIVER_LAUNCHES * LAUNCH_TIMEOUT_MS], 'the real launch budget sets the end');
  });
});

describe('deliver — a session\'s standing', () => {
  const OWNER = 'https://claude.ai/code/session_01OWNERAAA';
  const open = (number: number, pull = true) => ({ number, title: `Open ${number}`, html_url: `https://github.com/${REPO}/${pull ? 'pull' : 'issues'}/${number}`, pull });

  test('lists what else of the session\'s is open, searched by its id, leaving out what the message is about', async () => {
    const seen: string[] = [];
    const f = fakes({ reader: { openNaming: async (id: string) => { seen.push(id); return [open(724), open(730), open(717, false)]; } } });
    await f.deliver({ session: OWNER }, 'A red deploy of your pull request.', { on: [724], standing: true });
    assert.deepEqual(seen, ['session_01OWNERAAA']);
    const text = f.sent[0]!.text;
    assert.ok(text.endsWith('Also open in acme/factory and naming you: [#730](https://github.com/acme/factory/pull/730), [#717](https://github.com/acme/factory/issues/717).'), text);
    assert.doesNotMatch(text, /#724\]/, 'the PR the message is about is not "else"');
  });

  test('the search reads bodies under the file\'s relay: a stranger\'s issue naming the session is not counted (subscribe.mjs)', async () => {
    const lists: unknown[] = [];
    const narrow = ['OWNER', 'MEMBER', 'COLLABORATOR'];
    const f = fakes({ relay: narrow, reader: { openNaming: async (_id: string, relay: unknown) => { lists.push(relay); return []; } } });
    await f.deliver({ session: OWNER }, 'A comment.', { on: [724], standing: true });
    assert.deepEqual(lists, [narrow]);
  });

  // A builder is not asked to sign off while its claimed ticket is open
  // (#538): the search counts that ticket where given the claim label.
  test('the search is given the repo\'s claim label, so a builder\'s open claimed ticket counts', async () => {
    const options: unknown[] = [];
    const f = fakes({ claim: 'workflow: under development', reader: { openNaming: async (_id: string, _relay: unknown, given: unknown) => { options.push(given); return [open(7, false)]; } } });
    await f.deliver({ session: OWNER }, 'A comment.', { on: [724], closing: true });
    assert.deepEqual(options, [{ claim: 'workflow: under development' }]);
    assert.match(f.sent[0]!.text, /naming you: \[#7\]\(https:\/\/github\.com\/acme\/factory\/issues\/7\)\.$/);
    assert.ok(!f.sent[0]!.text.includes(SIGN_OFF));
  });

  test('with nothing else open, it says so; a close asks it to sign off; something open asks nothing', async () => {
    const plain = fakes({ reader: { openNaming: async () => [open(724)] } });
    await plain.deliver({ session: OWNER }, 'A red deploy.', { on: [724], standing: true });
    assert.match(plain.sent[0]!.text, /no other open PR or issue in acme\/factory names you\.$/i);
    assert.ok(!plain.sent[0]!.text.includes(SIGN_OFF));

    const comment = fakes({ reader: { openNaming: async () => [open(724)] } });
    await comment.deliver({ session: OWNER }, 'A comment.', { on: [724] });
    assert.equal(comment.sent[0]!.text, fromDispatcher('A comment.', GITHUB_SOURCE), 'a message about no close, merge or deploy carries no standing line');
    assert.deepEqual(comment.searches, [], 'and searches nothing');

    const closed = fakes();
    await closed.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
    assert.ok(closed.sent[0]!.text.endsWith(standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS })));

    const busy = fakes({ reader: { openNaming: async () => [open(730)] } });
    await busy.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
    assert.match(busy.sent[0]!.text, /\[#730\]/);
    assert.ok(!busy.sent[0]!.text.includes(SIGN_OFF));
  });

  // The standing line matters only where the session may sign off: a close,
  // a merge or a deploy. `standing` defaults to `closing`.
  test('only a message about a close, a merge or a deploy ends with the standing line, and only a close asks for the sign-off', async () => {
    const plain = fakes({ reader: { openNaming: async () => [open(730)] } });
    await plain.deliver({ session: OWNER }, 'A comment.', { on: [724], closing: false });
    assert.equal(plain.sent[0]!.text, fromDispatcher('A comment.', GITHUB_SOURCE));
    assert.deepEqual(plain.searches, []);

    const merged = fakes({ reader: { openNaming: async () => [] } });
    await merged.deliver({ session: OWNER }, 'Your pull request merged.', { on: [724], closing: false, standing: true });
    assert.equal(merged.sent[0]!.text, fromDispatcher(`Your pull request merged.\n\n${standingLine([], { repo: REPO, closing: false, prompts: FACTORY_PROMPTS })}`, GITHUB_SOURCE));
    assert.ok(!merged.sent[0]!.text.includes(SIGN_OFF));

    const closed = fakes({ reader: { openNaming: async () => [] } });
    await closed.deliver({ session: OWNER }, 'Your pull request was closed.', { on: [724], closing: true });
    assert.equal(closed.sent[0]!.text, fromDispatcher(`Your pull request was closed.\n\n${standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS })}`, GITHUB_SOURCE));
    assert.ok(closed.sent[0]!.text.includes(SIGN_OFF));
  });

  // The sign-off switch: a repo that leaves it off is never asked to sign
  // off, since nothing would archive the session.
  test('with sign-off off, a close says nothing else is open and asks nothing more', async () => {
    const closed = fakes({ signOff: false });
    await closed.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
    assert.ok(closed.sent[0]!.text.endsWith(standingLine([], { repo: REPO, closing: false, prompts: FACTORY_PROMPTS })));
    assert.ok(!closed.sent[0]!.text.includes(SIGN_OFF));
  });

  test('the standing names the repo it searched: a message fired from another repo does not speak for the factory', async () => {
    const OTHER = 't-d-d/askme-mcp';
    const closed = fakes({ repo: OTHER });
    await closed.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [448], closing: true });
    assert.match(closed.sent[0]!.text, /No other open PR or issue in t-d-d\/askme-mcp names you\./);
    assert.ok(closed.sent[0]!.text.endsWith(standingLine([], { repo: OTHER, closing: true, prompts: FACTORY_PROMPTS })));

    const busy = fakes({ repo: OTHER, reader: { openNaming: async () => [open(449)] } });
    await busy.deliver({ session: OWNER }, 'A red deploy.', { on: [448], standing: true });
    assert.match(busy.sent[0]!.text, /Also open in t-d-d\/askme-mcp and naming you: \[#449\]\(https:\/\/github\.com\/acme\/factory\/pull\/449\)\./);

    const failed = fakes({ repo: OTHER, reader: { openNaming: async () => { throw new Error('502 Bad Gateway'); } } });
    await failed.deliver({ session: OWNER }, 'A red deploy.', { on: [448], standing: true });
    assert.match(failed.sent[0]!.text, /Could not read which other open PRs or issues in t-d-d\/askme-mcp name you \(502 Bad Gateway\)\.$/);
  });

  test('a search that fails still sends, saying the standing could not be read', async () => {
    const f = fakes({ reader: { openNaming: async () => { throw new Error('GET /search/issues failed: 403 Forbidden: rate limit'); } } });
    const told = await f.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
    assert.equal(told.ok, true);
    assert.match(f.sent[0]!.text, /could not read/i);
    assert.match(f.sent[0]!.text, /rate limit/);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-standing' && l.session === OWNER), JSON.stringify(f.logged));
  });

  test('a session is searched once per deliveries, and a rate limit stops every later search', async () => {
    const searched: string[] = [];
    const f = fakes({ reader: { openNaming: async (id: string) => { searched.push(id); return []; } } });
    await f.deliver({ session: OWNER }, 'one', { closing: true });
    await f.deliver({ session: OWNER }, 'two', { closing: true });
    assert.deepEqual(searched, ['session_01OWNERAAA']);

    const limited: string[] = [];
    const refused = fakes({ reader: { openNaming: async (id: string) => { limited.push(id); throw Object.assign(new Error('GET /repos/acme/factory/issues failed: 429 Too Many Requests'), { status: 429, rateLimited: true }); } } });
    await refused.deliver({ session: OWNER }, 'one', { closing: true });
    await refused.deliver({ session: 'session_01OTHER' }, 'two', { closing: true });
    assert.equal(limited.length, 1);
    assert.match(refused.sent[1]!.text, /an earlier search this turn was refused: 429 Too Many Requests/);

    const flaky: string[] = [];
    const unmarked = fakes({ reader: { openNaming: async (id: string) => { flaky.push(id); if (flaky.length === 1) throw new Error('502 Bad Gateway'); return []; } } });
    await unmarked.deliver({ session: OWNER }, 'one', { closing: true });
    await unmarked.deliver({ session: OWNER }, 'two', { closing: true });
    assert.equal(flaky.length, 2, 'a failure that is not the rate limit leaves the next send to search');
  });

  // With session rules on, ownership of an issue lapses at sign-off (#612):
  // the ask waits only on the session's open PRs, its builds and the
  // readied or claimed issues it owns. The labels that hold an issue are
  // the repo's ready labels and its claim label.
  describe('with session rules on', () => {
    const issue = (number: number, holds: boolean) => ({ ...open(number, false), holds });
    const pr = (number: number) => ({ ...open(number), holds: true });
    const HOLDING = ['workflow: ready for development', 'mode: afk', 'workflow: under development'];
    const CLAIM = 'workflow: under development';

    test('the search is given the labels that hold, beside the claim label', async () => {
      const options: unknown[] = [];
      const f = fakes({ claim: CLAIM, holding: HOLDING, reader: { openNaming: async (_id: string, _relay: unknown, given: unknown) => { options.push(given); return []; } } });
      await f.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      assert.deepEqual(options, [{ claim: CLAIM, holding: HOLDING }]);
    });

    test('an owned issue with no ready or claim label does not hold the ask: the line lists it and says signing off gives it up', async () => {
      const f = fakes({ claim: CLAIM, holding: HOLDING, reader: { openNaming: async () => [issue(801, false), issue(802, false)] } });
      await f.deliver({ session: OWNER }, 'Your pull request was merged and deployed.', { on: [724], closing: true });
      const text = f.sent[0]!.text;
      assert.match(text, /naming you: \[#801\]\([^)]*\), \[#802\]\([^)]*\)\. None of these holds you open/);
      assert.match(text, /Signing off gives up any of these issues you own/);
      assert.ok(text.endsWith(instruction(FACTORY_PROMPTS, 'signOff')), text);
    });

    test('an owned issue with a ready or claim label, an owned PR or a built ticket holds the ask', async () => {
      for (const held of [issue(803, true), pr(804)]) {
        const f = fakes({ claim: CLAIM, holding: HOLDING, reader: { openNaming: async () => [issue(801, false), held] } });
        await f.deliver({ session: OWNER }, 'Your ticket was closed.', { on: [724], closing: true });
        const text = f.sent[0]!.text;
        assert.match(text, new RegExp(`\\[#${held.number}\\]\\(${held.html_url}\\)`));
        assert.match(text, /\[#801\]/);
        assert.ok(!text.includes(SIGN_OFF), text);
        assert.doesNotMatch(text, /gives up/);
      }
    });

    test('a message that does not close keeps today\'s line where it carries one, and asks nothing', async () => {
      const f = fakes({ claim: CLAIM, holding: HOLDING, reader: { openNaming: async () => [issue(801, false)] } });
      await f.deliver({ session: OWNER }, 'A red deploy.', { on: [724], standing: true });
      assert.ok(f.sent[0]!.text.endsWith(standingLine([open(801, false)], { repo: REPO, closing: false, prompts: FACTORY_PROMPTS })));
      assert.ok(!f.sent[0]!.text.includes(SIGN_OFF));

      const comment = fakes({ claim: CLAIM, holding: HOLDING, reader: { openNaming: async () => [issue(801, false)] } });
      await comment.deliver({ session: OWNER }, 'A comment.', { on: [724] });
      assert.equal(comment.sent[0]!.text, fromDispatcher('A comment.', GITHUB_SOURCE));
    });

    test('with sign-off off, a close keeps today\'s line, and asks nothing', async () => {
      const f = fakes({ signOff: false, claim: CLAIM, holding: HOLDING, reader: { openNaming: async () => [issue(801, false)] } });
      await f.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      assert.ok(f.sent[0]!.text.endsWith(standingLine([open(801, false)], { repo: REPO, closing: false, prompts: FACTORY_PROMPTS })));
      assert.ok(!f.sent[0]!.text.includes(SIGN_OFF));
    });

    test('with session rules off, an unlabelled owned issue still holds the ask, as today', async () => {
      const f = fakes({ claim: CLAIM, reader: { openNaming: async () => [open(801, false)] } });
      await f.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      assert.ok(f.sent[0]!.text.endsWith(standingLine([open(801, false)], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS })));
      assert.ok(!f.sent[0]!.text.includes(SIGN_OFF));
    });
  });

  // A session a person started is that person's to end: only a
  // session governor started, by its state table record, is asked to sign
  // off. Any other still hears what is open and what signing off gives up.
  describe('only a session governor started is asked to sign off', () => {
    const issue = (number: number) => ({ ...open(number, false), holds: false });
    const HOLDING = ['workflow: ready for development', 'mode: afk', 'workflow: under development'];
    const CLAIM = 'workflow: under development';

    test('a close with nothing open asks a session governor started, and asks a person\'s session nothing', async () => {
      const ours = fakes({ started: async () => true });
      await ours.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      assert.ok(ours.sent[0]!.text.endsWith(standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS })));
      assert.ok(ours.sent[0]!.text.includes(SIGN_OFF));
      assert.deepEqual(ours.startedAsked, [OWNER]);

      const theirs = fakes({ started: async () => false });
      await theirs.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      assert.ok(theirs.sent[0]!.text.endsWith('No other open PR or issue in acme/factory names you.'), theirs.sent[0]!.text);
      assert.ok(!theirs.sent[0]!.text.includes(SIGN_OFF));
      assert.doesNotMatch(theirs.sent[0]!.text, /sign/i);
    });

    test('where open issues name the session and none holds it, both hear what signing off gives up, and only governor\'s is asked', async () => {
      const ours = fakes({ claim: CLAIM, holding: HOLDING, started: async () => true, reader: { openNaming: async () => [issue(801)] } });
      await ours.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      assert.match(ours.sent[0]!.text, /\[#801\].*Signing off gives up any of these issues you own/);
      assert.ok(ours.sent[0]!.text.endsWith(instruction(FACTORY_PROMPTS, 'signOff')));

      const theirs = fakes({ claim: CLAIM, holding: HOLDING, started: async () => false, reader: { openNaming: async () => [issue(801)] } });
      await theirs.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      const text = theirs.sent[0]!.text;
      assert.match(text, /\[#801\].*Signing off gives up any of these issues you own, and nobody owns them after\.$/);
      assert.ok(!text.includes(SIGN_OFF), text);
    });

    test('a read of the record that fails sends the message with no ask, and logs it', async () => {
      const f = fakes({ started: async () => { throw new Error('GetItem: AccessDeniedException'); } });
      const told = await f.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      assert.equal(told.ok, true);
      assert.ok(f.sent[0]!.text.endsWith('No other open PR or issue in acme/factory names you.'), f.sent[0]!.text);
      assert.ok(f.logged.some((l) => l.event === 'dispatch-session-started' && l.level === 'warn' && l.session === OWNER && /AccessDeniedException/.test(String(l.error))), JSON.stringify(f.logged));
    });

    test('the record is read only where the message would ask', async () => {
      const merged = fakes();
      await merged.deliver({ session: OWNER }, 'Your pull request merged.', { on: [724], standing: true });
      const off = fakes({ signOff: false });
      await off.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      const busy = fakes({ reader: { openNaming: async () => [open(730)] } });
      await busy.deliver({ session: OWNER }, 'Your pull request was merged.', { on: [724], closing: true });
      assert.deepEqual([...merged.startedAsked, ...off.startedAsked, ...busy.startedAsked], []);
    });
  });

  test('standingLine: the list, nothing, or nothing and the sign-off', () => {
    assert.equal(standingLine([open(1), open(2, false)], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }), 'Also open in acme/factory and naming you: [#1](https://github.com/acme/factory/pull/1), [#2](https://github.com/acme/factory/issues/2).');
    assert.doesNotMatch(standingLine([open(1)], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }), /sign.*off|archive/i);
    assert.doesNotMatch(standingLine([], { repo: REPO, closing: false, prompts: FACTORY_PROMPTS }), /sign.*off|archive/i);
    // The line itself, exactly, as the session's Stop hook reads it.
    assert.ok(standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }).includes(`make \`${SIGN_OFF}\` the last line of your reply`));
    assert.match(standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }), /the dispatcher archives/i);
    assert.doesNotMatch(standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }), /archive_session/, 'the tool never reaches a session a dispatcher message woke');
    assert.match(standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }), /unless you know otherwise/i);
    assert.match(standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }), /\(work not on GitHub or in another repo,/, 'the search covers one repo (#985)');
    assert.match(standingLine([], { repo: REPO, closing: false, prompts: FACTORY_PROMPTS }), /^No other open PR or issue in acme\/factory names you\.$/);
    assert.match(standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }), /^No other open PR or issue in acme\/factory names you\. Sign this session off unless you know otherwise/);
    assert.equal(standingLine(null, { repo: REPO, closing: true, error: 'boom', prompts: FACTORY_PROMPTS }), 'Could not read which other open PRs or issues in acme/factory name you (boom).');
    assert.match(standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }), /the operator is working with you in this session, which is theirs to end/);
  });

  test('the factory\'s sign-off ask reminds the session to write its lessons', () => {
    const ask = standingLine([], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS });
    assert.ok(ask.includes('`Lesson:`'), ask);
    assert.match(ask, /CLAUDE\.md § Lessons/);
    // § Lessons is the one definition of what counts: the ask defines nothing.
    assert.doesNotMatch(ask, /\b(?:cost|lost|spent|saved?|time)\w*/i, ask);
    assert.doesNotMatch(standingLine([], { repo: REPO, closing: false, prompts: FACTORY_PROMPTS }), /lesson/i);
    assert.doesNotMatch(standingLine([open(1)], { repo: REPO, closing: true, prompts: FACTORY_PROMPTS }), /lesson/i);
  });

  test('the default sign-off ask names no lessons: another repo\'s CLAUDE.md may have no § Lessons', () => {
    const ask = standingLine([], { repo: REPO, closing: true, prompts: {} });
    assert.ok(ask.includes(`make \`${SIGN_OFF}\` the last line of your reply`), ask);
    assert.doesNotMatch(ask, /§ Lessons|lesson/i, ask);
  });
});

/**
 * A session that refuses (archived) with no fallback is told enough: the
 * body is left as it is, a `governor:subscribe` line it still carries
 * included. Only the owner's fire on a remark has a fallback.
 */
describe('deliver — a session that refuses with no fallback', () => {
  const REVIEWER = 'https://claude.ai/code/session_01REVIEWER';
  const FILER = 'https://claude.ai/code/session_01FILERBBB';
  const body = `The change.\n\n${subscribeLine(REVIEWER, ['comments'])}\n${subscribeLine('https://claude.ai/code/session_01OTHERONE')}${'\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nhttps://claude.ai/code/session_01OLD'}`;
  const onPull = (text: string, pull = true) => ({ issue: async (n: number) => ({ number: n, body: text, pull }) });

  test('leaves the body as it is, a leftover subscribe line included, with nothing launched', async () => {
    const f = fakes({ send: archived, reader: onPull(body) });
    const told = await f.deliver({ session: REVIEWER }, 'A comment.', { on: [724] });
    assert.deepEqual(f.launches, []);
    assert.equal(told.refused, true);
    assert.deepEqual(f.issueEdits, []);
    assert.ok(!f.logged.some((l) => l.event === 'dispatch-unsubscribe'), JSON.stringify(f.logged));
  });

  // A ticket keeps the link of the last session that owned it, archived or
  // not: spec work to it starts a replacement, which writes its own link.
  test('an issue\'s owner that refuses keeps its link, the refusal logged at info, so the next event tries it again', async () => {
    const filed = `A bug.\n\n${subscribeLine(REVIEWER, ['comments'])}\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n${FILER}`;
    const f = fakes({ send: archived, reader: onPull(filed, false) });
    const told = await f.deliver({ session: FILER }, 'Your issue was closed.', { on: [97] });
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.issueEdits, [], 'the body is left as it is');
    assert.equal(told.refused, true);
    assert.deepEqual(hears(sessionNamedIn(filed), 'close', { issue: true }), [{ session: FILER, owner: true }], 'the next close tries the owner again');
    const refusal = f.logged.find((l) => l.event === 'dispatch-message' && l.session === FILER);
    assert.equal(refusal?.level, 'info', JSON.stringify(f.logged));
  });

  test('a PR\'s owner that refuses keeps its footer: a remark\'s fallback takes the PR over from it', async () => {
    const f = fakes({ send: archived, reader: onPull(body) });
    await f.deliver({ session: 'https://claude.ai/code/session_01OLD' }, 'A push to your pull request.', { on: [724] });
    assert.deepEqual(f.issueEdits, []);
  });

  test('a send that fails for any other reason, or is never answered, edits nothing: the session may be live', async () => {
    for (const send of [orgLookup, async () => ({ status: 1, output: 'Error: network' })]) {
      for (const [who, text] of [[REVIEWER, body], [FILER, `A bug.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n${FILER}`]] as const) {
        const f = fakes({ send, reader: onPull(text, who === REVIEWER) });
        await f.deliver({ session: who }, 'x', { on: [724] });
        assert.deepEqual(f.issueEdits, []);
        assert.deepEqual(f.launches, []);
      }
    }
  });

  test('a refusal with a fallback starts it, and edits nothing', async () => {
    const f = fakes({ send: archived, reader: onPull(body) });
    await f.deliver({ session: REVIEWER }, 'x', { fallback: { prompt: 'p', sessionName: 's' }, on: [724] });
    assert.equal(f.launches.length, 1);
    assert.deepEqual(f.issueEdits, []);
  });
});

/**
 * A push names its commit: a session whose own commit it is (its
 * `Claude-Session` trailer) is not told of its own push.
 */
describe('deliver — a push by the session itself', () => {
  const SHA = 'b'.repeat(40);
  const SESSION = 'https://claude.ai/code/session_01OWNERAAA';

  test('is not sent: the commit\'s trailer names the session', async () => {
    const f = fakes({ reader: { commit: async (sha: string) => ({ sha, message: `Fix the thing\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nClaude-Session: ${SESSION}` }) } });
    const told = await f.deliver({ session: SESSION }, 'A push to your pull request.', { on: [724], commit: SHA });
    assert.deepEqual(f.sent, []);
    assert.deepEqual(told, { ok: false, answered: null, refused: false, sessionUrl: null, error: null, fallback: null, skipped: `its own push, ${SHA.slice(0, 12)}`, relinked: null });
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message' && /own push/.test(String(l.skipped))), JSON.stringify(f.logged));
  });

  test('a merge the session made to catch up, whose message has no trailer, is its own through its first parent', async () => {
    const OWN = 'c'.repeat(40);
    const MAIN = 'd'.repeat(40);
    const commits: Record<string, { sha: string; message: string; parents: string[] }> = {
      [SHA]: { sha: SHA, message: "Merge remote-tracking branch 'origin/main' into claude/x", parents: [OWN, MAIN] },
      [OWN]: { sha: OWN, message: `Fix the thing\n\nClaude-Session: ${SESSION}`, parents: ['e'.repeat(40)] },
      [MAIN]: { sha: MAIN, message: 'Another change on main\n\nClaude-Session: https://claude.ai/code/session_01SOMEONEELSE', parents: [] },
    };
    const own = fakes({ reader: { commit: async (sha: string) => commits[sha]! } });
    assert.match(String((await own.deliver({ session: SESSION }, 'A push.', { commit: SHA })).skipped), /own push/);
    assert.deepEqual(own.sent, []);

    const theirs = fakes({ reader: { commit: async (sha: string) => (sha === SHA ? { ...commits[SHA]!, parents: [MAIN, OWN] } : commits[sha]!) } });
    await theirs.deliver({ session: SESSION }, 'A push.', { commit: SHA });
    assert.equal(theirs.sent.length, 1, 'a merge whose first parent is someone else\'s is theirs');
  });

  test('another session\'s push, or a person\'s, is sent; a commit it cannot read is sent too', async () => {
    const other = fakes({ reader: { commit: async (sha: string) => ({ sha, message: 'Fix\n\nClaude-Session: https://claude.ai/code/session_01SOMEONEELSE' }) } });
    await other.deliver({ session: SESSION }, 'A push.', { commit: SHA });
    assert.equal(other.sent.length, 1);
    const unreadable = fakes({ reader: { commit: async () => { throw new Error('404'); } } });
    await unreadable.deliver({ session: SESSION }, 'A push.', { commit: SHA });
    assert.equal(unreadable.sent.length, 1);
    assert.ok(unreadable.logged.some((l) => l.event === 'dispatch-message' && /could not read the commit/.test(String(l.error))), JSON.stringify(unreadable.logged));
  });
});

/**
 * The owner of a PR whose body named no session when the fire was queued:
 * the session its body names now, else the live local session
 * holding its head branch.
 */
describe('deliver — to the owner of a PR', () => {
  const BRANCH = 'claude/lessons-learned-signoff-ad8b07';
  const UNNAMED = '## Outcome\n\nThe lessons.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)';
  const LOCAL = 'https://claude.ai/code/session_01LOCAL';
  const PR = 4492;
  const unnamed = (over: Record<string, unknown> = {}) => ({
    pull: async (n: number) => ({ number: n, body: UNNAMED, head: BRANCH, defaultBranch: 'main', open: true, association: 'OWNER' }),
    issue: async (n: number) => ({ number: n, body: UNNAMED, pull: true }),
    openPulls: async () => [{ number: PR, draft: false, base: 'main', head: BRANCH, title: 'Lessons', html_url: `https://github.com/${REPO}/pull/${PR}`, body: UNNAMED, association: 'OWNER' }],
    ...over,
  });
  /** A finder that knows which local session holds each branch, recording what it was asked. */
  const holding = (owners: Record<string, string>, asked: Array<{ branch: string; bridgeOnly?: boolean }> = []) => async () => async (branch: string, options: { bridgeOnly?: boolean } = {}) => {
    asked.push({ branch, ...options });
    return owners[branch] ?? null;
  };

  test('reaches the live local session on its head branch', async () => {
    const asked: Array<{ branch: string; bridgeOnly?: boolean }> = [];
    const f = fakes({ reader: unnamed(), sessions: holding({ [BRANCH]: LOCAL }, asked) });
    const told = await f.deliver({ pr: PR }, 'Why the new section?', { on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), [LOCAL]);
    assert.equal(told.ok, true);
    assert.deepEqual(asked[0], { branch: BRANCH }, 'a session of either kind on the branch may own it');
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message' && l.on === PR && l.branch === BRANCH && l.session === LOCAL), JSON.stringify(f.logged));
  });

  test('the session found on the branch has its link written into the PR body, so later events route by it', async () => {
    const f = fakes({ reader: unnamed(), sessions: holding({ [BRANCH]: LOCAL }) });
    await f.deliver({ pr: PR }, 'Why the new section?', { on: [PR] });
    assert.equal(f.edits.length, 1, JSON.stringify(f.edits));
    assert.equal(f.edits[0]!.pr, PR);
    assert.equal(sessionNamedIn(f.edits[0]!.body), LOCAL);
    assert.ok(f.edits[0]!.body.startsWith(UNNAMED), 'the body keeps what it said');
  });

  test('a send the branch\'s session did not take writes no link', async () => {
    const f = fakes({ send: orgLookup, reader: unnamed(), sessions: holding({ [BRANCH]: LOCAL }) });
    await f.deliver({ pr: PR }, 'Why?', { on: [PR] });
    assert.deepEqual(f.edits, []);
  });

  test('a link write GitHub refuses is logged, and the message still counts as delivered', async () => {
    const f = fakes({ reader: unnamed({ updatePull: async () => { throw new Error(`PATCH /pulls/${PR} failed: 422`); } }), sessions: holding({ [BRANCH]: LOCAL }) });
    const told = await f.deliver({ pr: PR }, 'Why?', { on: [PR] });
    assert.equal(told.ok, true);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-relink' && /422/.test(String(l.error))), JSON.stringify(f.logged));
  });

  test('with no live session on its head branch, nobody is messaged, nothing is taken over, and it says why', async () => {
    const f = fakes({ reader: unnamed(), sessions: holding({}) });
    const told = await f.deliver({ pr: PR }, 'Why?', { on: [PR], fallback: { prompt: 'p', sessionName: 's', issue: PR }, takeover: true });
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.launches, []);
    assert.equal(told.skipped, `no live session holds PR #${PR}'s head branch ${BRANCH}`);
    assert.equal(told.error, null);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message' && l.branch === BRANCH && l.session === null), JSON.stringify(f.logged));
  });

  test('with nobody on its head branch, reaches the live local session whose events record raising it, and writes its link', async () => {
    const raisedAsked: number[] = [];
    const finder = Object.assign(async () => null, { raised: async (n: number) => { raisedAsked.push(n); return LOCAL; } });
    const f = fakes({ reader: unnamed(), sessions: async () => finder });
    const told = await f.deliver({ pr: PR }, 'Why the new section?', { on: [PR] });
    assert.deepEqual(raisedAsked, [PR]);
    assert.deepEqual(f.sent.map((m) => m.session), [LOCAL]);
    assert.equal(told.ok, true);
    assert.equal(f.edits.length, 1, JSON.stringify(f.edits));
    assert.equal(sessionNamedIn(f.edits[0]!.body), LOCAL, 'later events route by the link, and read no events');
  });

  test('a session on its head branch is taken before any session\'s events are read', async () => {
    let read = 0;
    const finder = Object.assign(async (branch: string) => (branch === BRANCH ? LOCAL : null), { raised: async () => { read += 1; return 'https://claude.ai/code/session_01OTHER'; } });
    const f = fakes({ reader: unnamed(), sessions: async () => finder });
    await f.deliver({ pr: PR }, 'Why?', { on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), [LOCAL]);
    assert.equal(read, 0);
  });

  test('an events read that fails is an error, not nobody', async () => {
    const finder = Object.assign(async () => null, { raised: async () => { throw new Error('GET /v1/code/sessions/cse_01LOCAL/events: 503'); } });
    const f = fakes({ reader: unnamed(), sessions: async () => finder });
    const told = await f.deliver({ pr: PR }, 'Why?', { on: [PR] });
    assert.deepEqual(f.sent, []);
    assert.equal(told.skipped, null);
    assert.match(String(told.error), /503/);
  });

  test('a PR with no head branch has no owner to look for', async () => {
    const f = fakes({ reader: unnamed({ pull: async (n: number) => ({ number: n, body: UNNAMED, head: '', defaultBranch: 'main', open: true }) }), sessions: async () => { throw new Error('not asked'); } });
    const told = await f.deliver({ pr: PR }, 'Why?');
    assert.equal(told.skipped, `no live session holds PR #${PR}'s head branch`);
  });

  test('a remark its branch\'s session answers archived starts the takeover, and the relink writes the fresh link into the body', async () => {
    const f = fakes({ send: archived, reader: unnamed(), sessions: holding({ [BRANCH]: LOCAL }) });
    await f.deliver({ pr: PR }, 'Why?', { on: [PR], fallback: { prompt: 'p', sessionName: 's', issue: PR }, takeover: true });
    assert.equal(f.launches.length, 1);
    assert.equal(f.edits.length, 1);
    assert.equal(hears(sessionNamedIn(f.edits[0]!.body), 'comments')[0]?.session, FRESH);
    assert.ok(f.edits[0]!.body.startsWith(UNNAMED), 'the body keeps what it said');
  });

  test('a post by the session found on the branch is its own, and it is not told of it', async () => {
    const f = fakes({ reader: unnamed(), sessions: holding({ [BRANCH]: LOCAL }) });
    const told = await f.deliver({ pr: PR, poster: 'session_01LOCAL' }, 'Fixed.', { on: [PR] });
    assert.deepEqual(f.sent, []);
    assert.equal(told.skipped, `its own post, on the branch ${BRANCH}`);
    const other = fakes({ reader: unnamed(), sessions: holding({ [BRANCH]: LOCAL }) });
    await other.deliver({ pr: PR, poster: 'session_01SOMEONE' }, 'Fixed.', { on: [PR] });
    assert.equal(other.sent.length, 1);
  });

  test('a body that has named its session since the fire was queued: that session is told, and the finder is not asked', async () => {
    const f = fakes({ reader: unnamed({ pull: async (n: number) => ({ number: n, body: `${UNNAMED}\n\nhttps://claude.ai/code/session_01NAMED`, head: BRANCH, defaultBranch: 'main', open: true, association: 'OWNER' }) }), sessions: async () => { throw new Error('not asked'); } });
    await f.deliver({ pr: PR }, 'Why?', { on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), ['https://claude.ai/code/session_01NAMED']);
  });

  test('a body naming a session, opened by an author trust.relay does not let in, names none: the branch\'s session is the owner', async () => {
    const asked: Array<{ branch: string; bridgeOnly?: boolean }> = [];
    const f = fakes({ reader: unnamed({ pull: async (n: number) => ({ number: n, body: `${UNNAMED}\n\nhttps://claude.ai/code/session_01NAMED`, head: BRANCH, defaultBranch: 'main', open: true, author: 'drive-by', association: 'NONE' }) }), sessions: holding({ [BRANCH]: LOCAL }, asked) });
    await f.deliver({ pr: PR }, 'Why?', { on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), [LOCAL]);
    assert.equal(asked[0]?.branch, BRANCH, 'the finder is asked');
  });

  test('where the file\'s relay lets NONE in, the same body names its session', async () => {
    const f = fakes({ relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'BOT', 'NONE'], reader: unnamed({ pull: async (n: number) => ({ number: n, body: `${UNNAMED}\n\nhttps://claude.ai/code/session_01NAMED`, head: BRANCH, defaultBranch: 'main', open: true, author: 'drive-by', association: 'NONE' }) }), sessions: async () => { throw new Error('not asked'); } });
    await f.deliver({ pr: PR }, 'Why?', { on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), ['https://claude.ai/code/session_01NAMED']);
  });

  test('a lookup that cannot run is an error, and nobody is messaged: a token it cannot use, a refused list, a PR it cannot read', async () => {
    const cases = [
      { sessions: async () => { throw new Error('cannot ask which session holds x: the access token expired'); }, reader: unnamed(), error: /expired/ },
      { sessions: async () => async () => { throw new Error('GET /v1/code/sessions: 401 unauthorized'); }, reader: unnamed(), error: /401/ },
      { sessions: holding({}), reader: unnamed({ pull: async () => { throw new Error('GET /pulls/4492 failed: 502'); } }), error: /502/ },
    ];
    for (const { error, ...over } of cases) {
      const f = fakes(over);
      const told = await f.deliver({ pr: PR }, 'Why?', { on: [PR], fallback: { prompt: 'p', sessionName: 's', issue: PR } });
      assert.deepEqual(f.sent, []);
      assert.deepEqual(f.launches, []);
      assert.match(String(told.error), error);
      assert.match(String(told.error), new RegExp(`could not find PR #${PR}'s session by its head branch`));
      assert.equal(told.ok, false);
      assert.ok(f.logged.some((l) => l.event === 'dispatch-message' && l.on === PR && error.test(String(l.error))), JSON.stringify(f.logged));
    }
  });

  test('a local owner\'s standing counts its other open PRs by head branch, and only those', async () => {
    const OTHER = 'claude/second-thing-9f1e2d';
    const reader = unnamed({
      openPulls: async () => [
        { number: 889, draft: false, base: 'main', head: OTHER, title: 'Second thing', html_url: `https://github.com/${REPO}/pull/889`, body: UNNAMED },
        { number: 895, draft: false, base: 'main', head: 'claude/someone-else', title: 'Not its', html_url: `https://github.com/${REPO}/pull/895`, body: UNNAMED },
        { number: 901, draft: false, base: 'main', head: OTHER, title: 'Named', html_url: `https://github.com/${REPO}/pull/901`, body: `${UNNAMED}\n\nhttps://claude.ai/code/session_01ELSE`, association: 'OWNER' },
      ],
    });
    const f = fakes({ reader, sessions: holding({ [BRANCH]: LOCAL, [OTHER]: LOCAL, 'claude/someone-else': 'https://claude.ai/code/session_01SOMEONE' }) });
    await f.deliver({ pr: PR }, 'Your pull request was closed.', { on: [PR], closing: true });
    assert.deepEqual(f.sent.map((m) => m.session), [LOCAL]);
    assert.ok(f.sent[0]!.text.endsWith('Also open in acme/factory and naming you: [#889](https://github.com/acme/factory/pull/889).'), f.sent[0]!.text);
    assert.doesNotMatch(f.sent[0]!.text, /#895|#901/);
    assert.ok(!f.sent[0]!.text.includes(SIGN_OFF));
  });

  test('a local owner\'s standing that the sessions API refuses says so, and is not taken for GitHub\'s rate limit', async () => {
    let finds = 0;
    const sessions = async () => async (branch: string) => {
      finds += 1;
      if (finds > 1) throw Object.assign(new Error('GET /v1/code/sessions/cse_01OLDER: 429 rate limit exceeded'), { status: 429, rateLimited: true });
      return branch === BRANCH ? LOCAL : null;
    };
    const f = fakes({ reader: unnamed(), sessions });
    await f.deliver({ pr: PR }, 'one', { on: [PR], closing: true });
    assert.match(f.sent[0]!.text, /Could not read/);
    assert.match(f.sent[0]!.text, /could not ask the sessions API which open PRs are/);
    await f.deliver({ session: 'session_01OTHER' }, 'two', { closing: true });
    assert.match(f.sent[1]!.text, /No other open PR or issue in acme\/factory names you\./);
    assert.doesNotMatch(f.sent[1]!.text, /earlier search/);
  });

  test('onBranch, as a plan uses it, marks the session it finds as local for its standing', async () => {
    const OTHER = 'claude/second-thing-9f1e2d';
    const reader = unnamed({ openPulls: async () => [{ number: 889, draft: false, base: 'main', head: OTHER, title: 'Second thing', html_url: `https://github.com/${REPO}/pull/889`, body: UNNAMED }] });
    const f = fakes({ reader, sessions: holding({ [BRANCH]: LOCAL, [OTHER]: LOCAL }) });
    assert.equal(await f.delivery.onBranch(BRANCH), LOCAL);
    await f.deliver({ session: LOCAL }, 'Your change is on dev.', { standing: true });
    assert.match(f.sent[0]!.text, /naming you: \[#889\]\(https:\/\/github\.com\/acme\/factory\/pull\/889\)\.$/);
    const cloud = fakes({ reader, sessions: holding({ [OTHER]: LOCAL }) });
    await cloud.deliver({ session: LOCAL }, 'Your change is on dev.', { standing: true });
    assert.match(cloud.sent[0]!.text, /No other open PR or issue/);
    assert.doesNotMatch(cloud.sent[0]!.text, /#889/, 'a session not found by a branch is not searched by one');
  });
});

/**
 * A PR's owner is the live session its body links, else the most recently
 * updated live session on its head branch. A linked session that answers
 * archived hands the message to the branch's session, which the body is
 * relinked to, and nothing fresh starts.
 */
describe('deliver: a PR whose body links an archived session', () => {
  const BRANCH = 'claude/branch-724';
  const OLD = 'https://claude.ai/code/session_01OLD';
  const LIVE = 'https://claude.ai/code/session_01LIVE';
  const PR = 724;
  const reader = (over: Record<string, unknown> = {}) => ({
    pull: async (n: number) => ({ number: n, body: PR_BODY, head: BRANCH, defaultBranch: 'main', open: true, association: 'OWNER' }),
    ...over,
  });
  const onBranch = (owners: Record<string, string>) => async () => async (branch: string) => owners[branch] ?? null;
  const takeover = { prompt: 'p', sessionName: 's', issue: PR };
  const goneOld = async (m: Message): Promise<Answer> => (m.session === OLD || m.session === 'session_01OLD' ? archived(m) : accepted('session_01LIVE'));

  test('a remark goes to the live session on its branch, the body is relinked to it, and nothing fresh starts', async () => {
    const f = fakes({ send: goneOld, reader: reader(), sessions: onBranch({ [BRANCH]: LIVE }) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'Why?', { fallback: takeover, takeover: true, on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), ['session_01OLD', LIVE]);
    assert.deepEqual(f.launches, []);
    assert.equal(told.refused, true);
    assert.deepEqual(told.fallback, { outcome: 'forwarded', sessionUrl: LIVE });
    assert.equal(f.edits.length, 1);
    assert.equal(sessionNamedIn(f.edits[0]!.body), LIVE);
  });

  test('an event with no fallback to the PR it owns goes to the live session on the branch too', async () => {
    const f = fakes({ send: goneOld, reader: reader(), sessions: onBranch({ [BRANCH]: LIVE }) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'A push.', { owns: [PR], on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), ['session_01OLD', LIVE]);
    assert.deepEqual(told.fallback, { outcome: 'forwarded', sessionUrl: LIVE });
    assert.equal(sessionNamedIn(f.edits[0]!.body), LIVE);
  });

  test('a red run\'s note to an archived owner reaches the branch\'s session before any fix session starts', async () => {
    const f = fakes({ send: goneOld, reader: reader(), sessions: onBranch({ [BRANCH]: LIVE }) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'CI went red.', { owns: [PR], fallback: { prompt: 'fix it', sessionName: 'fix' }, on: [PR] });
    assert.deepEqual(f.launches, []);
    assert.deepEqual(told.fallback, { outcome: 'forwarded', sessionUrl: LIVE });
  });

  test('with no live session on the branch, a remark takes the PR over as before', async () => {
    const f = fakes({ send: archived, reader: reader(), sessions: onBranch({}) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'Why?', { fallback: takeover, takeover: true, on: [PR] });
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0]!.branch, BRANCH);
    assert.deepEqual(told.fallback, { outcome: 'dispatched', sessionUrl: FRESH });
  });

  test('a push the branch\'s session wrote is not handed to it when the linked owner answers archived', async () => {
    const SHA = 'c'.repeat(40);
    const f = fakes({ send: goneOld, reader: reader({ commit: async (sha: string) => ({ sha, message: `Fix\n\nClaude-Session: ${LIVE}` }) }), sessions: onBranch({ [BRANCH]: LIVE }) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'A push.', { owns: [PR], on: [PR], commit: SHA });
    assert.deepEqual(f.sent.map((m) => m.session), ['session_01OLD']);
    assert.equal(told.fallback, null);
  });

  test('with strict, a branch lookup that fails after the owner answers archived fails the delivery', async () => {
    const f = fakes({ send: archived, reader: reader(), sessions: async () => async () => { throw new Error('GET /v1/code/sessions: 503'); } });
    const told = await f.deliver({ session: 'session_01OLD' }, 'Why?', { owns: [PR], on: [PR], strict: true });
    assert.deepEqual(told.fallback, { outcome: 'failed', sessionUrl: null });
  });

  test('with no live session on the branch, an event with no fallback reaches nobody', async () => {
    const f = fakes({ send: archived, reader: reader(), sessions: onBranch({}) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'A push.', { owns: [PR], on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), ['session_01OLD']);
    assert.deepEqual(f.launches, []);
    assert.equal(told.fallback, null);
  });

  test('a branch lookup that fails starts nothing beside a session that may be live, and fails the fallback', async () => {
    const f = fakes({ send: archived, reader: reader(), sessions: async () => async () => { throw new Error('GET /v1/code/sessions: 503'); } });
    const told = await f.deliver({ session: 'session_01OLD' }, 'Why?', { fallback: takeover, takeover: true, on: [PR] });
    assert.deepEqual(f.launches, []);
    assert.deepEqual(told.fallback, { outcome: 'failed', sessionUrl: null });
    assert.ok(f.logged.some((l) => l.event === 'dispatch-message-fallback' && /503/.test(String(l.error))), JSON.stringify(f.logged));
  });

  test('a PR whose body links a live session reaches it, even where a newer session holds the branch', async () => {
    const f = fakes({ reader: reader(), sessions: async () => { throw new Error('not asked'); } });
    await f.deliver({ pr: PR }, 'Why?', { on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), [OLD]);
    assert.deepEqual(f.edits, []);
  });

  test('a byBranch fire whose body links an archived session reaches the branch\'s session', async () => {
    const f = fakes({ send: goneOld, reader: reader(), sessions: onBranch({ [BRANCH]: LIVE }) });
    const told = await f.deliver({ pr: PR }, 'Why?', { on: [PR], fallback: takeover, takeover: true });
    assert.deepEqual(f.sent.map((m) => m.session), [OLD, LIVE]);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(told.fallback, { outcome: 'forwarded', sessionUrl: LIVE });
  });

  // The live session on the branch held at the ceiling is still live: a
  // takeover beside it would start a second session on its branch.
  const heldLive = async (m: Counted): Promise<Count> => (m.session === LIVE ? { raised: false, first: true, count: 20, counts: { relay: 20 } } : { raised: true });

  test('a live session on the branch held at the ceiling starts no takeover beside it, and the delivery is held', async () => {
    const f = fakes({ send: goneOld, reader: reader(), sessions: onBranch({ [BRANCH]: LIVE }), count: heldLive });
    const told = await f.deliver({ session: 'session_01OLD' }, 'Why?', { fallback: takeover, takeover: true, on: [PR] });
    assert.deepEqual(f.sent.map((m) => m.session), ['session_01OLD']);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.edits, []);
    assert.deepEqual(told.fallback, { outcome: 'skipped', sessionUrl: null });
    assert.equal((told as Told & { capped?: boolean }).capped, true);
  });

  test('an event with no fallback whose branch session is held at the ceiling is held, not a gone session', async () => {
    const f = fakes({ send: goneOld, reader: reader(), sessions: onBranch({ [BRANCH]: LIVE }), count: heldLive });
    const told = await f.deliver({ session: 'session_01OLD' }, 'A summons.', { owns: [PR], on: [PR], strict: true });
    assert.deepEqual(f.launches, []);
    assert.deepEqual(told.fallback, { outcome: 'skipped', sessionUrl: null });
    assert.equal((told as Told & { capped?: boolean }).capped, true);
  });
});

describe('deliver: the ceiling on one session\'s messages about one subject in an hour', () => {
  const capped = (first: boolean): Count => ({ raised: false, first, count: 20, counts: { relay: 14, told: 6 } });

  test('every send counts once against its session and each issue or PR it is about, by its kind', async () => {
    const f = fakes();
    await f.deliver({ session: 'session_01ABC' }, 'a remark', { on: [7, 9, 7], kind: 'deploy' });
    assert.deepEqual(f.counted, [
      { session: 'session_01ABC', subject: 'acme/factory#7', kind: 'deploy' },
      { session: 'session_01ABC', subject: 'acme/factory#9', kind: 'deploy' },
    ]);
    assert.equal(f.sent.length, 1);
  });

  test('a message about no issue or PR counts against the session\'s pair with no subject', async () => {
    const f = fakes();
    await f.deliver({ session: 'session_01ABC' }, 'a hook\'s text', { kind: 'hook' });
    assert.deepEqual(f.counted, [{ session: 'session_01ABC', subject: null, kind: 'hook' }]);
  });

  test('a message to a PR\'s owner counts against that PR', async () => {
    const f = fakes({
      reader: { pull: async (n: number) => ({ number: n, body: 'no link', head: 'claude/x', defaultBranch: 'main', open: true }) },
      sessions: async () => async () => 'session_01LIVE',
    });
    await f.deliver({ pr: 12 }, 'the review', { kind: 'review' });
    assert.deepEqual(f.counted, [{ session: 'session_01LIVE', subject: 'acme/factory#12', kind: 'review' }]);
  });

  test('a resend after a blip is the same message, and counts once', async () => {
    let first = true;
    const f = fakes({ send: async (m) => { if (first) { first = false; return { status: 1, output: '{"ok":false,"error":""}' }; } return accepted(m.session); } });
    const told = await f.deliver({ session: 'session_01ABC' }, 'hi', { on: [7] });
    assert.equal(told.ok, true);
    assert.equal(f.sent.length, 2);
    assert.equal(f.counted.length, 1);
  });

  test('a pair at the ceiling is sent nothing: not a refusal, so no takeover starts and nothing is edited', async () => {
    const f = fakes({ count: async () => capped(true) });
    const told = await f.deliver({ session: 'session_01OLD' }, 'a remark', {
      on: [12], kind: 'relay', takeover: true, owns: [12],
      fallback: { issue: 12, prompt: 'take PR #12 over' },
    });
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.edits, []);
    assert.deepEqual(f.issueEdits, []);
    assert.equal(told.ok, false);
    assert.equal(told.refused, false);
    assert.equal(told.fallback, null);
    assert.equal((told as Told & { capped?: boolean }).capped, true);
    assert.match(told.error ?? '', /ceiling/);
  });

  test('a message about several subjects is held where any of them is at the ceiling', async () => {
    const f = fakes({ count: async (m) => (m.subject === 'acme/factory#9' ? capped(true) : { raised: true }) });
    const told = await f.deliver({ session: 'session_01ABC' }, 'a deploy note', { on: [7, 9], kind: 'deploy' });
    assert.deepEqual(f.sent, []);
    assert.equal((told as Told & { capped?: boolean }).capped, true);
  });

  test('the first capped send of a pair in an hour logs dispatch-message-capped at error with its counts by kind; later ones log at info', async () => {
    let first = true;
    const f = fakes({ count: async () => { const c = capped(first); first = false; return c; } });
    await f.deliver({ session: 'session_01ABC' }, 'one', { on: [7] });
    await f.deliver({ session: 'session_01ABC' }, 'two', { on: [7] });
    const capLines = f.logged.filter((l) => l.event === 'dispatch-message-capped');
    assert.equal(capLines.length, 1, JSON.stringify(f.logged));
    assert.deepEqual(
      { level: capLines[0]!.level, session: capLines[0]!.session, subject: capLines[0]!.subject, count: capLines[0]!.count, counts: capLines[0]!.counts },
      { level: 'error', session: 'session_01ABC', subject: 'acme/factory#7', count: 20, counts: { relay: 14, told: 6 } },
    );
    const held = f.logged.filter((l) => l.event === 'dispatch-message-held');
    assert.equal(held.length, 1, JSON.stringify(f.logged));
    assert.equal(held[0]!.level, 'info');
    // Nothing else about the held sends logs at error or warn.
    assert.ok(!f.logged.some((l) => l.event !== 'dispatch-message-capped' && (l.level === undefined || l.level === 'error' || l.level === 'warn') && l.event === 'dispatch-message'), JSON.stringify(f.logged));
  });

  test('a count that cannot be raised lets the send go, logged at warn', async () => {
    const f = fakes({ count: async () => { throw new Error('ProvisionedThroughputExceededException'); } });
    const told = await f.deliver({ session: 'session_01ABC' }, 'hi', { on: [7] });
    assert.equal(told.ok, true);
    assert.equal(f.sent.length, 1);
    const line = f.logged.find((l) => l.event === 'dispatch-message-count');
    assert.equal(line?.level, 'warn');
    assert.match(String(line?.error), /ProvisionedThroughputExceededException/);
  });

  test('a fallback\'s launch prompt is not a message, and is not counted', async () => {
    const f = fakes({ send: archived });
    await f.deliver({ session: 'session_01OLD' }, 'a remark', { on: [12], takeover: true, fallback: { issue: 12, prompt: 'take PR #12 over' } });
    assert.equal(f.launches.length, 1);
    assert.equal(f.counted.length, 1, 'only the send into the archived session counted');
  });
});

// A spec owner kept for its owner's trusted devices is still running and
// still owns its ticket, but no send from governor reaches it. The ticket
// says so once, so the session reads the ticket itself, or someone takes it.
describe('a ticket\'s spec owner kept for trusted devices', () => {
  const OWNER = 'https://claude.ai/code/session_01KEPT';
  const ours = (body: string) => ({ id: 1, body, created_at: '2026-12-01T00:00:00Z', ours: true });
  const thread = (rows: Array<{ id: number, body: string, created_at: string, ours: boolean }>) => ({ allComments: async () => rows });
  const notes = (f: { comments: Array<{ issue: number, body: string }> }) => f.comments.filter((c) => c.body.includes('<!-- governor:kept '));

  test('the first refused message leaves one comment: the owner is running but cannot be messaged, and how to take the ticket', async () => {
    const f = fakes({ send: trustedDevice, reader: thread([]) });
    const told = await f.deliver({ session: OWNER }, 'Governor commented on #7.', { on: [7], specOwnerOf: 7 });
    assert.equal(told.kept, true);
    const [note, ...more] = notes(f);
    assert.equal(more.length, 0);
    assert.equal(note?.issue, 7, JSON.stringify(f.comments));
    assert.match(note!.body, /still running/);
    assert.match(note!.body, /cannot message it/);
    assert.match(note!.body, /trusted devices/);
    assert.match(note!.body, /read this ticket itself/);
    assert.match(note!.body, /editing its body/);
    assert.ok(note!.body.includes(OWNER));
    assert.ok(note!.body.endsWith(keptMarker(OWNER)));
    assert.ok(f.logged.some((l) => l.event === 'dispatch-kept' && l.outcome === 'commented' && l.issue === 7));
  });

  test('a second refused message, in the same turn or a later one, to the same owner, adds no second comment', async () => {
    const f = fakes({ send: trustedDevice, reader: thread([]) });
    await f.deliver({ session: OWNER }, 'One.', { on: [7], specOwnerOf: 7 });
    await f.deliver({ session: OWNER }, 'Two.', { on: [7], specOwnerOf: 7 });
    assert.equal(notes(f).length, 1);
    const later = fakes({ send: trustedDevice, reader: thread([ours(`Earlier.\n\n${keptMarker(OWNER)}`)]) });
    await later.deliver({ session: OWNER }, 'Three.', { on: [7], specOwnerOf: 7 });
    assert.equal(notes(later).length, 0);
  });

  test('only governor\'s App\'s comment counts, and only for the owner it names', async () => {
    const copied = fakes({ send: trustedDevice, reader: thread([{ ...ours(`Quoted.\n\n${keptMarker(OWNER)}`), ours: false }]) });
    await copied.deliver({ session: OWNER }, 'x', { on: [7], specOwnerOf: 7 });
    assert.equal(notes(copied).length, 1, 'a marker in anyone else\'s comment is text');
    const other = fakes({ send: trustedDevice, reader: thread([ours(`Earlier.\n\n${keptMarker('https://claude.ai/code/session_01FORMER')}`)]) });
    await other.deliver({ session: OWNER }, 'x', { on: [7], specOwnerOf: 7 });
    assert.equal(notes(other).length, 1, 'a new owner is told about anew');
  });

  test('a send an archived session refuses, or one that fails any other way, adds no comment', async () => {
    for (const send of [archived, orgLookup]) {
      const f = fakes({ send, reader: thread([]) });
      await f.deliver({ session: OWNER }, 'x', { on: [7], specOwnerOf: 7 });
      assert.deepEqual(notes(f), [], send.name);
    }
  });

  test('a session kept for trusted devices that is not the ticket\'s spec owner gets no comment', async () => {
    const f = fakes({ send: trustedDevice, reader: thread([]) });
    await f.deliver({ session: OWNER }, 'x', { on: [7] });
    assert.deepEqual(notes(f), []);
  });

  test('a thread that cannot be read, or a comment GitHub refuses, is logged at error, and the delivery stands', async () => {
    const unread = fakes({ send: trustedDevice, reader: { allComments: async () => { throw new Error('HTTP 502'); } } });
    const told = await unread.deliver({ session: OWNER }, 'x', { on: [7], specOwnerOf: 7 });
    assert.equal(told.kept, true);
    assert.deepEqual(notes(unread), []);
    assert.ok(unread.logged.some((l) => l.event === 'dispatch-kept' && l.level === 'error' && /502/.test(String(l.error))));
    const refused = fakes({ send: trustedDevice, reader: { ...thread([]), comment: async () => { throw new Error('HTTP 403'); } } });
    assert.equal((await refused.deliver({ session: OWNER }, 'x', { on: [7], specOwnerOf: 7 })).kept, true);
    assert.ok(refused.logged.some((l) => l.event === 'dispatch-kept' && l.level === 'error' && /403/.test(String(l.error))));
  });

  test('a reader that cannot be built, its token not minted, is logged at error, and the delivery stands', async () => {
    const f = fakes({ send: trustedDevice, readerFails: 'the installation token could not be minted' });
    const told = await f.deliver({ session: OWNER }, 'x', { on: [7], specOwnerOf: 7 });
    assert.equal(told.kept, true);
    assert.deepEqual(notes(f), []);
    assert.ok(f.logged.some((l) => l.event === 'dispatch-kept' && l.level === 'error' && /minted/.test(String(l.error))), JSON.stringify(f.logged));
  });
});
