/**
 * The task's lane: a dispatcher task takes fires off governor-fires.fifo one
 * at a time and runs each as its own turn, until the lane has been empty for
 * the idle grace, so a burst pays one cold start.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_GRACE_MS, RECEIVE_WAIT_SECONDS, TAKE_FIRES_FOR_MS, ecsSuperseded, sqsLane, work } from '../dispatch/lane.mjs';

type Logged = { event: string; [key: string]: unknown };
type Message = { messageId: string; receiptHandle: string; body: string };

const fireMessage = (id: string, fire: unknown, reason = `reason ${id}`): Message => ({
  messageId: id,
  receiptHandle: `rh-${id}`,
  body: JSON.stringify({ fire, reason }),
});

/**
 * A fake lane. Each receive answers the next scripted message, or waits the
 * whole long poll and answers nothing; `clock` moves with every wait and
 * every turn.
 */
const harness = (script: Array<Message | null>, over: Record<string, unknown> = {}) => {
  const logged: Logged[] = [];
  const calls: string[] = [];
  const turns: Array<{ fire: unknown; messageId: string }> = [];
  const dead: Array<{ body: string; reason: string; messageId: string }> = [];
  const waits: number[] = [];
  const clock = { at: 1_000_000 };
  const deps = {
    receive: async (waitSeconds: number) => {
      waits.push(waitSeconds);
      calls.push('receive');
      const next = script.shift();
      if (next === undefined || next === null) {
        clock.at += waitSeconds * 1000;
        return null;
      }
      return next;
    },
    remove: async (receiptHandle: string) => {
      calls.push(`remove ${receiptHandle}`);
    },
    deadLetter: async (body: string, reason: string, messageId: string) => {
      calls.push(`dead ${messageId}`);
      dead.push({ body, reason, messageId });
    },
    reset: () => {
      calls.push('reset');
    },
    superseded: async () => false,
    turn: async (fire: unknown, messageId: string) => {
      calls.push(`turn ${messageId}`);
      turns.push({ fire, messageId });
      clock.at += 25_000;
    },
    now: () => clock.at,
    log: (event: string, context: Record<string, unknown> = {}) => {
      logged.push({ event, ...context });
    },
    ...over,
  };
  return { deps, logged, calls, turns, dead, waits, clock };
};

describe('work', () => {
  test('runs two fires off the lane in lane order, each its own turn, deleting each as it takes it', async () => {
    const a = { kind: 'schedule' };
    const b = { kind: 'review', repo: 'acme/factory', pr: 12 };
    const { deps, calls, turns, logged } = harness([fireMessage('m1', a), fireMessage('m2', b)]);
    const code = await work(deps as never);
    assert.equal(code, 0);
    assert.deepEqual(turns, [{ fire: a, messageId: 'm1' }, { fire: b, messageId: 'm2' }]);
    // Deleted before the turn: a turn that fails is not retried, and a fire
    // still held would block the lane's one group behind it.
    assert.deepEqual(calls.slice(0, 7), ['receive', 'remove rh-m1', 'reset', 'turn m1', 'receive', 'remove rh-m2', 'reset']);
    const taken = logged.filter((l) => l.event === 'fire-taken');
    assert.deepEqual(taken, [
      { event: 'fire-taken', messageId: 'm1', kind: 'schedule', reason: 'reason m1' },
      { event: 'fire-taken', messageId: 'm2', kind: 'review', reason: 'reason m2' },
    ]);
  });

  test('never runs two turns at once', async () => {
    let inTurn = 0;
    let most = 0;
    const { deps } = harness([fireMessage('m1', { kind: 'schedule' }), fireMessage('m2', { kind: 'schedule' }), fireMessage('m3', { kind: 'schedule' })], {
      turn: async () => {
        inTurn += 1;
        most = Math.max(most, inTurn);
        await new Promise((settle) => setImmediate(settle));
        inTurn -= 1;
      },
    });
    await work(deps as never);
    assert.equal(most, 1);
  });

  test('exits once the lane has been empty for the whole idle grace after the last turn', async () => {
    const { deps, logged, waits, clock } = harness([fireMessage('m1', { kind: 'schedule' })]);
    const begun = clock.at;
    await work(deps as never);
    const idle = logged.at(-1);
    assert.equal(idle?.event, 'lane-idle');
    assert.equal(idle?.taken, 1);
    // One turn of 25 s, then long polls adding up to the grace exactly.
    assert.equal(clock.at - begun, 25_000 + IDLE_GRACE_MS);
    assert.ok(waits.every((w) => w >= 1 && w <= RECEIVE_WAIT_SECONDS), JSON.stringify(waits));
    assert.ok(RECEIVE_WAIT_SECONDS <= 20, 'SQS long-polls for 20 seconds at most');
  });

  test('a fire that lands during the grace is taken, and the grace starts again after its turn', async () => {
    const { deps, turns } = harness([null, fireMessage('m1', { kind: 'schedule' }), null, null, fireMessage('m2', { kind: 'schedule' })]);
    await work(deps as never);
    assert.deepEqual(turns.map((t) => t.messageId), ['m1', 'm2']);
  });

  test('an idle grace of 4 to 6 minutes', () => {
    assert.ok(IDLE_GRACE_MS >= 4 * 60_000 && IDLE_GRACE_MS <= 6 * 60_000, String(IDLE_GRACE_MS));
  });

  // A long burst would otherwise keep running the image the task started
  // with long after a deploy.
  test('stops taking fires once it has taken them for TAKE_FIRES_FOR_MS, leaving the rest on the lane', async () => {
    const script = Array.from({ length: 200 }, (_, i) => fireMessage(`m${i}`, { kind: 'schedule' }));
    const { deps, turns, logged, clock } = harness(script);
    const begun = clock.at;
    await work(deps as never);
    assert.ok(turns.length < 200);
    assert.ok(clock.at - begun >= TAKE_FIRES_FOR_MS);
    assert.ok(clock.at - begun < TAKE_FIRES_FOR_MS + 25_000, 'it takes no fire past the limit');
    assert.equal(logged.at(-1)?.event, 'lane-left');
    assert.ok(TAKE_FIRES_FOR_MS <= 60 * 60 * 1000, 'an hour is the most a deploy waits on a burst');
  });

  // A deploy marks its tickets `deployed: governor` once its probe passes,
  // and served repos act on it at once. A task the deploy found running kept
  // the old image for up to TAKE_FIRES_FOR_MS, and refused a file the new
  // schema allows, dropping that repo's fires.
  test('leaves before its next fire once a deploy has replaced its task definition, leaving that fire to the next task', async () => {
    let deployed = false;
    const { deps, turns, logged, calls } = harness([fireMessage('m1', { kind: 'schedule' }), fireMessage('m2', { kind: 'schedule' })], {
      superseded: async () => deployed,
      turn: async (_fire: unknown, messageId: string) => {
        calls.push(`turn ${messageId}`);
        turns.push({ fire: _fire, messageId });
        deployed = true;
      },
    });
    const code = await work(deps as never);
    assert.equal(code, 0);
    assert.deepEqual(turns.map((t) => t.messageId), ['m1']);
    assert.equal(calls.filter((c) => c === 'receive').length, 1, 'it never received m2, so m2 waits on the lane');
    assert.equal(logged.at(-1)?.event, 'lane-left');
    assert.equal(logged.at(-1)?.taken, 1);
    assert.match(String(logged.at(-1)?.reason), /deploy/);
  });

  test('a check it cannot make is logged at warn once, and the task goes on taking fires', async () => {
    const { deps, turns, logged } = harness([fireMessage('m1', { kind: 'schedule' }), fireMessage('m2', { kind: 'schedule' })], {
      superseded: async () => {
        throw new Error('AccessDenied: ecs:DescribeTaskDefinition');
      },
    });
    const code = await work(deps as never);
    assert.equal(code, 0);
    assert.deepEqual(turns.map((t) => t.messageId), ['m1', 'm2']);
    const unread = logged.filter((l) => l.event === 'lane-revision-unread');
    assert.equal(unread.length, 1, JSON.stringify(unread));
    assert.equal(unread[0]?.level, 'warn');
    assert.match(String(unread[0]?.error), /AccessDenied/);
    assert.equal(logged.at(-1)?.event, 'lane-idle');
  });

  test('a fire the parser refuses goes to the dead-letter queue at once, as it came, and the task goes on', async () => {
    const bad = fireMessage('m1', { kind: 'stars' });
    const notJson = { messageId: 'm2', receiptHandle: 'rh-m2', body: 'not json' };
    const { deps, calls, dead, turns, logged } = harness([bad, notJson, fireMessage('m3', { kind: 'schedule' })]);
    await work(deps as never);
    assert.deepEqual(dead.map((d) => [d.messageId, d.body]), [['m1', bad.body], ['m2', 'not json']]);
    assert.match(dead[0]!.reason, /the task refuses it/);
    // Moved, then deleted: a delete first would lose the fire if the move failed.
    assert.ok(calls.indexOf('dead m1') < calls.indexOf('remove rh-m1'));
    assert.deepEqual(turns.map((t) => t.messageId), ['m3']);
    const refused = logged.filter((l) => l.event === 'fire-refused');
    assert.equal(refused.length, 2);
    assert.equal(refused[0]?.level, 'error');
    assert.equal(refused[0]?.messageId, 'm1');
  });

  test('a refused fire the dead-letter queue would not take stays on the lane, logged at error', async () => {
    const { deps, calls, logged } = harness([fireMessage('m1', { kind: 'stars' })], {
      deadLetter: async () => {
        throw new Error('AccessDenied');
      },
    });
    await work(deps as never);
    assert.ok(!calls.includes('remove rh-m1'), 'deleted with nowhere to go, the fire is lost');
    const line = logged.find((l) => l.event === 'fire-refused-unmoved');
    assert.equal(line?.level, 'error');
    assert.match(String(line?.moveError), /AccessDenied/);
  });

  test('a fire it could not delete is not run: the lane offers it again', async () => {
    const { deps, turns, logged } = harness([fireMessage('m1', { kind: 'schedule' })], {
      remove: async () => {
        throw new Error('ReceiptHandleIsInvalid');
      },
    });
    await work(deps as never);
    assert.deepEqual(turns, [], 'run and offered again, the fire would run twice');
    const line = logged.find((l) => l.event === 'fire-untaken');
    assert.equal(line?.level, 'error');
    assert.equal(line?.messageId, 'm1');
  });

  test('a turn it could not clear for is not run, and fails on the line the metric filter counts, naming its message', async () => {
    const { deps, turns, logged } = harness([fireMessage('m1', { kind: 'schedule' }), fireMessage('m2', { kind: 'schedule' })], {
      reset: () => {
        throw new Error('EACCES: permission denied, rmdir /tmp/repo');
      },
    });
    // The fire is already deleted: a throw here would end the task with no
    // line the alarm counts, and the fire gone without a word.
    assert.equal(await work(deps as never), 0);
    assert.deepEqual(turns, [], 'run over the last turn\'s state, a message could land in another repo\'s directory');
    const failed = logged.filter((l) => l.event === 'dispatch-failed');
    assert.deepEqual(failed.map((l) => [l.reason, l.messageId, l.exitCode]), [['reset-failed', 'm1', 1], ['reset-failed', 'm2', 1]]);
    assert.match(String(failed[0]?.error), /EACCES/);
  });

  test('a lane it cannot read ends the task as a failure the metric filter counts', async () => {
    const { deps, logged } = harness([], {
      receive: async () => {
        throw new Error('AccessDenied: sqs:ReceiveMessage');
      },
    });
    const code = await work(deps as never);
    assert.equal(code, 1);
    assert.equal(logged.at(-1)?.event, 'dispatch-failed');
    assert.equal(logged.at(-1)?.reason, 'lane-unread');
  });
});

describe('ecsSuperseded', () => {
  const metadata = (family: string, revision: string) => {
    const asked: string[] = [];
    const fetcher = async (url: string) => {
      asked.push(url);
      return { ok: true, status: 200, json: async () => ({ Family: family, Revision: revision }) };
    };
    return { asked, fetcher };
  };
  const ecs = (revisions: number[]) => {
    const sent: unknown[] = [];
    return {
      sent,
      client: { send: async (command: { input: unknown }) => { sent.push(command.input); return { taskDefinition: { family: 'governor', revision: revisions.shift() } }; } },
    };
  };

  test('superseded once the family\'s newest active revision is newer than the task\'s own', async () => {
    const { fetcher, asked } = metadata('governor', '41');
    const { client, sent } = ecs([41, 42]);
    const superseded = ecsSuperseded(client as never, 'http://169.254.170.2/v4/abc', fetcher as never);
    assert.equal(await superseded(), false);
    assert.equal(await superseded(), true);
    assert.deepEqual(asked, ['http://169.254.170.2/v4/abc/task'], 'the task reads its own definition once');
    // The family alone: ECS answers with its newest active revision, the one
    // the starter runs (dispatch/webhook/starter-handler.mjs).
    assert.deepEqual(sent, [{ taskDefinition: 'governor' }, { taskDefinition: 'governor' }]);
  });

  // A stack update CloudFormation rolls back itself deregisters the revision
  // it registered, so the newest active one is then older than a task the
  // update started.
  test('superseded once the newest active revision is older than its own, after a rollback', async () => {
    const { fetcher } = metadata('governor', '42');
    const { client } = ecs([41]);
    assert.equal(await ecsSuperseded(client as never, 'http://meta', fetcher as never)(), true);
  });

  // A call that never answers would hold the lane: the task would neither
  // take a fire nor exit, and the starter starts none while it runs.
  test('bounds both calls, so a hung endpoint fails the check rather than holding the lane', async () => {
    const signals: unknown[] = [];
    const fetcher = async (_url: string, init?: { signal?: AbortSignal }) => {
      signals.push(init?.signal);
      return { ok: true, status: 200, json: async () => ({ Family: 'governor', Revision: '41' }) };
    };
    const client = { send: async (_command: unknown, options?: { abortSignal?: AbortSignal }) => { signals.push(options?.abortSignal); return { taskDefinition: { revision: 41 } }; } };
    await ecsSuperseded(client as never, 'http://meta', fetcher as never)();
    assert.equal(signals.length, 2);
    for (const signal of signals) assert.ok(signal instanceof AbortSignal, 'each call carries an abort signal');
  });

  test('a task outside ECS, run by hand, is never superseded and asks nothing', async () => {
    const { client, sent } = ecs([99]);
    const superseded = ecsSuperseded(client as never, undefined, (async () => { throw new Error('no fetch'); }) as never);
    assert.equal(await superseded(), false);
    assert.deepEqual(sent, []);
  });

  test('a metadata endpoint that answers an error fails the check, by status', async () => {
    const { client } = ecs([42]);
    const superseded = ecsSuperseded(client as never, 'http://meta', (async () => ({ ok: false, status: 500, json: async () => ({}) })) as never);
    await assert.rejects(superseded(), /500/);
  });
});

describe('clearTurnState', () => {
  // A long-lived task must not hand one turn's login, working directory or
  // origin remote to the next: the turn's directory keeps the first origin
  // it was given, so the next fire's message would run in another repo's.
  test('clears what a turn leaves behind, so each fire starts as a fresh task did', async (t) => {
    const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { clearTurnState } = await import('../dispatch/real-deps.mjs');
    const root = mkdtempSync(join(tmpdir(), 'governor-lane-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    const work = join(root, 'work', 'repo');
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
    writeFileSync(join(home, '.claude', '.credentials.json'), '{}');
    writeFileSync(join(home, '.claude.json'), '{}');
    writeFileSync(join(home, '.profile'), 'kept');
    mkdirSync(join(work, '.git'), { recursive: true });
    mkdirSync(join(root, 'work', 'repos', 'acme', 'factory'), { recursive: true });
    clearTurnState({ HOME: home, DISPATCH_WORKDIR: work });
    assert.deepEqual(readdirSync(home), ['.profile'], 'only what the image put there stays');
    assert.equal(existsSync(work), false);
    assert.equal(existsSync(join(root, 'work', 'repos')), false);
    clearTurnState({ HOME: home, DISPATCH_WORKDIR: work });
  });
});

describe('sqsLane', () => {
  // SQS can refuse an attribute with an invalid character, so a reason cut
  // inside a surrogate pair would make the move throw and strand the fire.
  test('cuts the dead-letter reason on a whole character, never inside a surrogate pair', async () => {
    const sent: { input: { MessageAttributes: { reason: { StringValue: string } } } }[] = [];
    const lane = sqsLane({ send: async (c: never) => { sent.push(c); return {}; } } as never, { lane: 'lane-url', dead: 'dead-url' });
    const reason = `${'x'.repeat(999)}\u{1F600} and more`;
    await lane.deadLetter('{}', reason, 'm-1');
    const cut = sent[0]!.input.MessageAttributes.reason.StringValue;
    assert.equal(cut, 'x'.repeat(999));
    assert.ok(cut.length <= 1000);
  });

  // JSON.parse quotes the offending UTF-16 unit in its error, so a body that
  // starts with an emoji gives a reason holding half a pair well before the cut.
  test('a lane body whose parse error quotes half a pair reaches the dead-letter queue with a well-formed reason', async () => {
    const sent: { input: { MessageBody: string, MessageAttributes: { reason: { StringValue: string } } } }[] = [];
    const lane = sqsLane({ send: async (c: never) => { sent.push(c); return {}; } } as never, { lane: 'lane-url', dead: 'dead-url' });
    const body = '\u{1F600} not json';
    const { deps, calls } = harness([{ messageId: 'm1', receiptHandle: 'rh-m1', body }], { deadLetter: lane.deadLetter });
    await work(deps as never);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.input.MessageBody, body);
    const reason = sent[0]!.input.MessageAttributes.reason.StringValue;
    assert.match(reason, /the task refuses it/);
    // UTF-8 has no form for a lone surrogate, so a round trip changes only a text that holds one.
    assert.equal(Buffer.from(reason, 'utf8').toString('utf8'), reason, 'the reason holds a lone surrogate');
    assert.match(reason, /\uFFFD/);
    assert.ok(calls.includes('remove rh-m1'));
  });

  // SQS takes only tab, LF, CR, U+0020 to U+D7FF, U+E000 to U+FFFD and
  // U+10000 up. JSON.stringify, which quotes a refused value, writes U+FFFE
  // and U+FFFF as they are, and JSON.parse's error can quote half a pair.
  test('replaces every character SQS refuses in the dead-letter reason', async () => {
    const sent: { input: { MessageAttributes: { reason: { StringValue: string } } } }[] = [];
    const lane = sqsLane({ send: async (c: never) => { sent.push(c); return {}; } } as never, { lane: 'lane-url', dead: 'dead-url' });
    const refused = JSON.stringify('a\uFFFFb');
    assert.ok(refused.includes('\uFFFF'), 'JSON.stringify leaves U+FFFF raw');
    await lane.deadLetter('{}', `the task refuses it: ${refused} \uFFFE \uD83D \u0000\u0008\u000B\u001F\t\n\r \u{1F600} \uFFFD`, 'm-1');
    const sentReason = sent[0]!.input.MessageAttributes.reason.StringValue;
    assert.equal(sentReason, 'the task refuses it: "a\uFFFDb" \uFFFD \uFFFD \uFFFD\uFFFD\uFFFD\uFFFD\t\n\r \u{1F600} \uFFFD');
    assert.match(sentReason, /^[\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]*$/u);
  });
});
