/**
 * A queued fire's body. SQS refuses a message body holding a character
 * outside XML's set, and JSON.stringify writes U+FFFE and U+FFFF as they
 * are, so a fire whose text holds one would never be queued. Every path
 * that queues a fire sends `laneBody`: the receiver (dispatch/webhook/handler.mjs,
 * which no test imports, since it builds its AWS clients on load), a turn's
 * `sqsEnqueue` (dispatch/real-deps.mjs), and a fire queued by hand
 * (scripts/run-turn.mjs, tested in test/scripts/run-turn.test.ts).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRE_BUDGET, fireWeight, laneBody } from '../dispatch/webhook/fire.mjs';
import { sqsEnqueue } from '../dispatch/real-deps.mjs';

const ROOT = resolve(import.meta.dirname, '..');

/** A character SQS refuses in a message body: anything outside #x9, #xA, #xD, #x20 to #xD7FF, #xE000 to #xFFFD and #x10000 to #x10FFFF. */
const REFUSED = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

/** A fire whose title and comment hold the two characters, beside text SQS takes. */
const FIRE = {
  fire: { kind: 'comment', repo: 'acme/factory', number: 7, title: 'odd \uFFFF title', body: 'a \uFFFE and \uFFFF, then \u{1F600} and \u00E9' },
  reason: 'issue_comment created',
};

describe('a queued fire\'s body', () => {
  test('escapes U+FFFE and U+FFFF, so SQS takes it, and parses back to the same fire', () => {
    const body = laneBody(FIRE);
    assert.doesNotMatch(body, REFUSED);
    assert.match(body, /\\ufffe/);
    assert.match(body, /\\uffff/);
    assert.deepEqual(JSON.parse(body), FIRE);
  });

  test('leaves a fire without them as JSON.stringify writes it', () => {
    const plain = { fire: { kind: 'schedule' }, reason: '\u00E9 \u{1F600} \uFFFD' };
    assert.equal(laneBody(plain), JSON.stringify(plain));
  });

  test('a fire\'s weight counts its escaped body, so the budget holds on the lane', () => {
    const fire = { kind: 'comment', repo: 'acme/factory', body: '\uFFFF'.repeat(60000) };
    assert.equal(fireWeight(fire), Buffer.byteLength(laneBody(fire)));
    assert.ok(fireWeight(fire) > FIRE_BUDGET);
  });

  test('a turn queues the escaped body on the lane', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const client = {
      send: async (command: { input: Record<string, unknown> }) => {
        sent.push(command.input);
        return { MessageId: 'm-1' };
      },
    };
    assert.equal(await sqsEnqueue(client as never, 'https://sqs/q.fifo')(FIRE as never, 'dedup-1'), 'm-1');
    const body = String(sent[0]?.MessageBody);
    assert.doesNotMatch(body, REFUSED);
    assert.deepEqual(JSON.parse(body), FIRE);
  });

  test('the receiver queues the same body', () => {
    const handler = readFileSync(resolve(ROOT, 'dispatch/webhook/handler.mjs'), 'utf8');
    assert.match(handler, /MessageBody: laneBody\(message\)/);
    assert.doesNotMatch(handler, /MessageBody: JSON\.stringify/);
  });
});
