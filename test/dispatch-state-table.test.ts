/**
 * The dispatcher's state table (dispatch/state-table.mjs), against a fake
 * DynamoDB client.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { dynamoState } from '../dispatch/state-table.mjs';


const REPO = 'acme/factory';

describe('dynamoState: the state table', () => {
  const CURSOR = { runId: 36879724895, commit: 'c'.repeat(40), created: '2026-10-01T15:00:00Z' };

  // A cursor per label under its workflow, `cursor#<label>`;
  // CI's is the label-less `cursor`. The workflow's repo is in its key.
  test('a label\'s cursor is one item, read consistently by its workflow and label; CI\'s is label-less; a missing one is null', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        return command.input.Key.pk.S === 'workflow#acme/factory#deliver.yml' && command.input.Key.sk.S === 'cursor#deployed: dev'
          ? { Item: { pk: { S: 'workflow#acme/factory#deliver.yml' }, sk: { S: 'cursor#deployed: dev' }, runId: { N: String(CURSOR.runId) }, commit: { S: CURSOR.commit }, created: { S: CURSOR.created } } }
          : {};
      },
    };
    const state = dynamoState(client as never, 'governor-DispatchStateTable-X');
    assert.deepEqual(await state.cursor(REPO, 'deliver.yml', 'deployed: dev'), CURSOR);
    assert.equal(await state.cursor(REPO, 'deliver.yml', 'deployed: prod'), null);
    assert.equal(await state.cursor(REPO, 'ci.yml', null), null);
    assert.equal(sent[0]?.name, 'GetItemCommand');
    assert.equal(sent[0]?.input.TableName, 'governor-DispatchStateTable-X');
    assert.equal(sent[0]?.input.ConsistentRead, true);
    assert.deepEqual(sent[1]?.input.Key, { pk: { S: 'workflow#acme/factory#deliver.yml' }, sk: { S: 'cursor#deployed: prod' } });
    assert.deepEqual(sent[2]?.input.Key, { pk: { S: 'workflow#acme/factory#ci.yml' }, sk: { S: 'cursor' } });
  });

  test('fitness: two repos\' runs of one workflow file keep separate cursors and records (dispatcher-workflows.md)', async () => {
    const keys: unknown[] = [];
    const client = { send: async (command: { input: Record<string, any> }) => { keys.push(command.input.Key ?? { pk: command.input.Item.pk, sk: command.input.Item.sk }); return {}; } };
    const state = dynamoState(client as never, 'T');
    await state.cursor(REPO, 'ci.yml', null);
    await state.cursor('t-d-d/askme-mcp', 'ci.yml', null);
    await state.advance('t-d-d/askme-mcp', 'ci.yml', null, CURSOR);
    await state.delivered('t-d-d/askme-mcp', 'ci.yml', null, 498);
    await state.record('t-d-d/askme-mcp', 'ci.yml', null, 498, { told: ['1 s'], failed: [] });
    assert.deepEqual(keys, [
      { pk: { S: 'workflow#acme/factory#ci.yml' }, sk: { S: 'cursor' } },
      { pk: { S: 'workflow#t-d-d/askme-mcp#ci.yml' }, sk: { S: 'cursor' } },
      { pk: { S: 'workflow#t-d-d/askme-mcp#ci.yml' }, sk: { S: 'cursor' } },
      { pk: { S: 'workflow#t-d-d/askme-mcp#ci.yml' }, sk: { S: 'delivered#498' } },
      { pk: { S: 'workflow#t-d-d/askme-mcp#ci.yml' }, sk: { S: 'delivered#498' } },
    ]);
  });

  test('a cursor moves only forward: the write is conditional, and a newer cursor standing is no fault', async () => {
    const sent: Array<Record<string, any>> = [];
    let refuse = false;
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        assert.equal(command.constructor.name, 'PutItemCommand');
        sent.push(command.input);
        if (refuse) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
        return {};
      },
    };
    const state = dynamoState(client as never, 'T');
    assert.equal(await state.advance(REPO, 'deliver.yml', 'deployed: dev', CURSOR), true);
    assert.deepEqual(sent[0]?.Item, { pk: { S: 'workflow#acme/factory#deliver.yml' }, sk: { S: 'cursor#deployed: dev' }, runId: { N: String(CURSOR.runId) }, commit: { S: CURSOR.commit }, created: { S: CURSOR.created } });
    assert.match(String(sent[0]?.ConditionExpression), /attribute_not_exists/);
    assert.match(String(sent[0]?.ConditionExpression), /runId < :runId/);
    assert.equal(await state.advance(REPO, 'ci.yml', null, CURSOR), true);
    assert.deepEqual(sent[1]?.Item.sk, { S: 'cursor' });
    refuse = true;
    assert.equal(await state.advance(REPO, 'deliver.yml', 'deployed: dev', CURSOR), false);
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.advance(REPO, 'deliver.yml', 'deployed: dev', CURSOR), /AccessDeniedException/);
    await assert.rejects(failing.cursor(REPO, 'deliver.yml', 'deployed: dev'), /AccessDeniedException/);
    // An item that holds no cursor is a failed read, never a missing item.
    const malformed = dynamoState({ send: async () => ({ Item: { pk: { S: 'workflow#acme/factory#deliver.yml' }, sk: { S: 'cursor#deployed: dev' }, commit: { S: CURSOR.commit } } }) } as never, 'T');
    await assert.rejects(malformed.cursor(REPO, 'deliver.yml', 'deployed: dev'), /malformed/);
  });

  test('what a held cursor\'s range delivered is one item per label and cursor, merged by one update, and expires', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        return command.input.Key?.sk.S === 'delivered#deployed: dev#498'
          ? { Item: { pk: { S: 'workflow#acme/factory#deliver.yml' }, sk: { S: 'delivered#deployed: dev#498' }, told: { SS: ['799 s1'] }, failed: { L: [{ S: 's2' }, { S: 's2' }] } } }
          : {};
      },
    };
    const state = dynamoState(client as never, 'T');
    assert.deepEqual(await state.delivered(REPO, 'deliver.yml', 'deployed: dev', 498), { told: ['799 s1'], failed: ['s2', 's2'] });
    assert.deepEqual(await state.delivered(REPO, 'deliver.yml', 'deployed: dev', null), { told: [], failed: [] });
    assert.deepEqual(await state.delivered(REPO, 'ci.yml', null, 498), { told: [], failed: [] });
    assert.deepEqual(sent[1]?.input.Key, { pk: { S: 'workflow#acme/factory#deliver.yml' }, sk: { S: 'delivered#deployed: dev#none' } });
    assert.deepEqual(sent[2]?.input.Key, { pk: { S: 'workflow#acme/factory#ci.yml' }, sk: { S: 'delivered#498' } }, 'CI keeps its label-less items');
    assert.equal(sent[0]?.input.ConsistentRead, true);

    sent.length = 0;
    await state.record(REPO, 'deliver.yml', 'deployed: dev', 498, { told: [], failed: [] });
    assert.equal(sent.length, 0, 'nothing delivered, nothing written');
    await state.record(REPO, 'deliver.yml', 'deployed: dev', 498, { told: ['804 s3', '804 s3'], failed: ['s2'] });
    const update = sent[0]!;
    assert.equal(update.name, 'UpdateItemCommand', 'a merge, never a read then a put');
    assert.deepEqual(update.input.Key, { pk: { S: 'workflow#acme/factory#deliver.yml' }, sk: { S: 'delivered#deployed: dev#498' } });
    assert.match(update.input.UpdateExpression, /ADD told :told/);
    assert.match(update.input.UpdateExpression, /list_append\(if_not_exists\(failed, :none\), :failed\)/);
    assert.deepEqual(update.input.ExpressionAttributeValues[':told'], { SS: ['804 s3'] });
    assert.deepEqual(update.input.ExpressionAttributeValues[':failed'], { L: [{ S: 's2' }] });
    assert.equal(update.input.ExpressionAttributeNames['#ttl'], 'ttl');
    assert.ok(Number(update.input.ExpressionAttributeValues[':ttl'].N) > Date.now() / 1000);

    const malformed = dynamoState({ send: async () => ({ Item: { told: { S: '799 s1' } } }) } as never, 'T');
    await assert.rejects(malformed.delivered(REPO, 'deliver.yml', 'deployed: dev', 498), /malformed/);
  });
  test('the delivered record also holds the tickets a green deploy commented on, merged by the same update, and leaves them out where there are none', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        return command.input.Key?.sk.S === 'delivered#deployed: dev#498'
          ? { Item: { told: { SS: ['799 s1'] }, tickets: { NS: ['736', '730'] } } }
          : {};
      },
    };
    const state = dynamoState(client as never, 'T');
    assert.deepEqual(await state.delivered(REPO, 'deliver.yml', 'deployed: dev', 498), { told: ['799 s1'], failed: [], tickets: [730, 736] });
    sent.length = 0;
    await state.record(REPO, 'deliver.yml', 'deployed: dev', 498, { told: [], failed: [], tickets: [736, 730, 736] });
    assert.equal(sent.length, 1, 'tickets alone are worth a write');
    assert.match(sent[0]!.input.UpdateExpression, /ADD tickets :tickets/);
    assert.doesNotMatch(sent[0]!.input.UpdateExpression, /told|failed/);
    assert.deepEqual(sent[0]!.input.ExpressionAttributeValues[':tickets'], { NS: ['736', '730'] });
    const malformed = dynamoState({ send: async () => ({ Item: { tickets: { SS: ['730'] } } }) } as never, 'T');
    await assert.rejects(malformed.delivered(REPO, 'deliver.yml', 'deployed: dev', 498), /malformed/);
  });
  // A merge's conflicts check tells each PR once, whichever turn reads it.
  test('a PR told of a merge\'s conflict is one item per repo, PR and merge, put only where none stands, and expires', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    let refuse = false;
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (refuse) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
        return {};
      },
    };
    const state = dynamoState(client as never, 'T');
    assert.equal(await state.recordConflict('acme/factory', 804, 'a'.repeat(40)), true);
    const put = sent[0]!;
    assert.equal(put.name, 'PutItemCommand', 'one conditional put, never a read then a write');
    assert.deepEqual({ pk: put.input.Item.pk, sk: put.input.Item.sk }, { pk: { S: 'conflicts#acme/factory' }, sk: { S: `804#${'a'.repeat(40)}` } });
    assert.match(String(put.input.ConditionExpression), /attribute_not_exists\(pk\)/);
    assert.ok(Number(put.input.Item.ttl.N) > Date.now() / 1000);
    refuse = true;
    assert.equal(await state.recordConflict('acme/factory', 804, 'a'.repeat(40)), false, 'a record standing is no fault: the PR was told');
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.recordConflict('acme/factory', 804, 'a'.repeat(40)), /AccessDeniedException/);
  });
  // The sign-off sweep tells a held session once, whatever it does next.
  test('a session told it was held is one item per session id, under no repo, put only where none stands, and expires', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    let refuse = false;
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (refuse) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
        return {};
      },
    };
    const state = dynamoState(client as never, 'T');
    assert.equal(await state.recordHeld('https://claude.ai/code/session_01OWNER'), true);
    const put = sent[0]!;
    assert.equal(put.name, 'PutItemCommand', 'one conditional put, never a read then a write');
    assert.deepEqual({ pk: put.input.Item.pk, sk: put.input.Item.sk }, { pk: { S: 'held#session_01OWNER' }, sk: { S: 'told' } });
    assert.match(String(put.input.ConditionExpression), /attribute_not_exists\(pk\)/);
    assert.ok(Number(put.input.Item.ttl.N) > Date.now() / 1000 + 30 * 24 * 60 * 60, 'it outlasts a PR left open for a month');
    refuse = true;
    assert.equal(await state.recordHeld('session_01OWNER'), false, 'a record standing is no fault: the session was told');
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.recordHeld('session_01OWNER'), /AccessDeniedException/);
  });
  // The review reads it back for every PR its session opens, so it never expires.
  test('a session governor started is one item per session id, under no repo, put with no expiry, and read consistently', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (command.constructor.name !== 'GetItemCommand') return {};
        return command.input.Key.pk.S === 'session#session_01ABC' ? { Item: { pk: { S: 'session#session_01ABC' }, sk: { S: 'started' } } } : {};
      },
    };
    const state = dynamoState(client as never, 'T');
    await state.recordSession('https://claude.ai/code/session_01ABC');
    const put = sent[0]!;
    assert.equal(put.name, 'PutItemCommand');
    assert.deepEqual({ pk: put.input.Item.pk, sk: put.input.Item.sk }, { pk: { S: 'session#session_01ABC' }, sk: { S: 'started' } });
    assert.equal(put.input.Item.ttl, undefined, 'a lost record would waive: it outlasts every PR it guards');
    assert.equal(await state.startedSession('https://claude.ai/code/session_01ABC'), true);
    assert.equal(await state.startedSession('session_01ABC'), true, 'by URL or by id');
    assert.equal(await state.startedSession('https://claude.ai/code/session_01PERSON'), false);
    assert.equal(sent[1]?.input.ConsistentRead, true);
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.startedSession('session_01ABC'), /AccessDeniedException/);
    await assert.rejects(failing.recordSession('session_01ABC'), /AccessDeniedException/);
  });
  // A lost verdict costs a model call, never a merge: no item reuses nothing.
  test('a PR review\'s verdict is one item per repo and PR, read consistently, written only over the item the review read, and expires', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    let refuse = false;
    const AT = '2026-10-20T12:00:00.000Z';
    const H = 'a'.repeat(40);
    const B = 'b'.repeat(64);
    const R = 'c'.repeat(64);
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (refuse) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
        if (command.constructor.name !== 'GetItemCommand') return {};
        if (command.input.Key.sk.S === '12') return { Item: { pk: { S: 'review#acme/factory' }, sk: { S: '12' }, headSha: { S: H }, bodySha: { S: B }, readSha: { S: R }, passReason: { S: 'It holds.' }, passAt: { S: H }, again: { BOOL: false }, at: { S: AT } } };
        if (command.input.Key.sk.S === '13') return { Item: { pk: { S: 'review#acme/factory' }, sk: { S: '13' }, headSha: { S: H }, bodySha: { S: B }, again: { BOOL: true }, at: { S: AT } } };
        return {};
      },
    };
    const state = dynamoState(client as never, 'T');
    const read = await state.verdict(REPO, 12);
    assert.deepEqual(read, { headSha: H, bodySha: B, readSha: R, pass: { reason: 'It holds.', at: H }, again: false, at: AT });
    assert.deepEqual(await state.verdict(REPO, 13), { headSha: H, bodySha: B, readSha: null, pass: null, again: true, at: AT });
    assert.equal(await state.verdict(REPO, 14), null);
    assert.deepEqual(sent[0]?.input.Key, { pk: { S: 'review#acme/factory' }, sk: { S: '12' } });
    assert.equal(sent[0]?.input.ConsistentRead, true);

    sent.length = 0;
    assert.equal(await state.recordVerdict(REPO, 12, read, { headSha: H, bodySha: B, readSha: null, pass: null, again: false }), true);
    const put = sent[0]!;
    assert.equal(put.name, 'PutItemCommand');
    const { at, ttl, ...item } = put.input.Item;
    assert.deepEqual(item, { pk: { S: 'review#acme/factory' }, sk: { S: '12' }, headSha: { S: H }, bodySha: { S: B }, again: { BOOL: false } });
    assert.ok(!Number.isNaN(Date.parse(at.S)));
    assert.ok(Number(ttl.N) > Date.now() / 1000);
    assert.match(String(put.input.ConditionExpression), /#at = :read/);
    assert.deepEqual(put.input.ExpressionAttributeValues[':read'], { S: AT });
    await state.recordVerdict(REPO, 14, null, { headSha: H, bodySha: B, readSha: R, pass: { reason: 'It holds.', at: H }, again: false });
    assert.deepEqual([sent[1]?.input.Item.readSha, sent[1]?.input.Item.passReason, sent[1]?.input.Item.passAt], [{ S: R }, { S: 'It holds.' }, { S: H }]);
    assert.match(String(sent[1]?.input.ConditionExpression), /attribute_not_exists\(pk\)/);

    refuse = true;
    assert.equal(await state.recordVerdict(REPO, 12, read, { headSha: H, bodySha: B, readSha: null, pass: null, again: false }), false, 'another review\'s item standing is no fault');
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.verdict(REPO, 12), /AccessDeniedException/);
    await assert.rejects(failing.recordVerdict(REPO, 12, null, { headSha: H, bodySha: B, readSha: null, pass: null, again: false }), /AccessDeniedException/);
    const malformed = dynamoState({ send: async () => ({ Item: { pk: { S: 'review#acme/factory' }, sk: { S: '12' }, headSha: { S: H }, at: { S: AT } } }) } as never, 'T');
    await assert.rejects(malformed.verdict(REPO, 12), /malformed/);
    const halfPass = dynamoState({ send: async () => ({ Item: { pk: { S: 'review#acme/factory' }, sk: { S: '12' }, headSha: { S: H }, bodySha: { S: B }, passReason: { S: 'It holds.' }, again: { BOOL: false }, at: { S: AT } } }) } as never, 'T');
    await assert.rejects(halfPass.verdict(REPO, 12), /malformed/);
  });

  // The prose digest lets a rerun at a new body tell the owner only where more than governor's own lines changed.
  test('a verdict keeps the digest of its body\'s prose, and an item written before it reads without one', async () => {
    const AT = '2026-10-20T12:00:00.000Z';
    const H = 'a'.repeat(40);
    const B = 'b'.repeat(64);
    const P = 'c'.repeat(64);
    let stored: Record<string, any> | undefined;
    const state = dynamoState({
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        if (command.constructor.name === 'PutItemCommand') { stored = { ...command.input.Item, at: { S: AT } }; return {}; }
        return { Item: stored };
      },
    } as never, 'T');
    await state.recordVerdict(REPO, 12, null, { headSha: H, bodySha: B, readSha: null, pass: null, again: false, proseSha: P });
    assert.deepEqual(stored?.proseSha, { S: P });
    assert.deepEqual(await state.verdict(REPO, 12), { headSha: H, bodySha: B, readSha: null, pass: null, again: false, at: AT, proseSha: P });
    await state.recordVerdict(REPO, 12, null, { headSha: H, bodySha: B, readSha: null, pass: null, again: false });
    assert.equal(stored?.proseSha, undefined);
    assert.equal('proseSha' in (await state.verdict(REPO, 12))!, false, 'an older item reads with no digest');
    const malformed = dynamoState({ send: async () => ({ Item: { pk: { S: 'review#acme/factory' }, sk: { S: '12' }, headSha: { S: H }, bodySha: { S: B }, again: { BOOL: false }, at: { S: AT }, proseSha: { N: '1' } } }) } as never, 'T');
    await assert.rejects(malformed.verdict(REPO, 12), /malformed/);
  });

  // A review whose owner's message the lane refused keeps the message on its verdict, so the next review turn sends it.
  test('a PR review\'s verdict may hold an owed message, written as JSON and read back whole', async () => {
    const H = 'a'.repeat(40);
    const B = 'b'.repeat(64);
    const AT = '2026-10-20T12:00:00.000Z';
    const owed = { comment: 'Waits for an edit (test 3).\n\n<!-- marker -->', message: { kind: 'message', byBranch: true, text: 'Governor\'s PR review commented.', on: 12, authors: [] }, tries: 1 };
    let stored: Record<string, any> | undefined;
    const state = dynamoState({
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        if (command.constructor.name === 'PutItemCommand') { stored = { ...command.input.Item, at: { S: AT } }; return {}; }
        return { Item: stored };
      },
    } as never, 'T');
    await state.recordVerdict(REPO, 12, null, { headSha: H, bodySha: B, readSha: null, pass: null, again: false, owed: owed as never });
    assert.deepEqual(stored?.owed, { S: JSON.stringify(owed) });
    assert.deepEqual(await state.verdict(REPO, 12), { headSha: H, bodySha: B, readSha: null, pass: null, again: false, at: AT, owed });
    await state.recordVerdict(REPO, 12, null, { headSha: H, bodySha: B, readSha: null, pass: null, again: false, owed: null });
    assert.equal(stored?.owed, undefined, 'a verdict owing nothing writes no attribute');
    for (const bad of ['not json', JSON.stringify({ ...owed, tries: 0 }), JSON.stringify({ ...owed, message: { kind: 'session' } }), JSON.stringify({ ...owed, comment: 3 })]) {
      const malformed = dynamoState({ send: async () => ({ Item: { pk: { S: 'review#acme/factory' }, sk: { S: '12' }, headSha: { S: H }, bodySha: { S: B }, again: { BOOL: false }, at: { S: AT }, owed: { S: bad } } }) } as never, 'T');
      await assert.rejects(malformed.verdict(REPO, 12), /malformed/, bad);
    }
  });

  // A periodic's last fire, per repo and name, survives a lost item: no record is the baseline.
  test('a periodic\'s record is one item per repo and name, read consistently, written only over the record the turn read, and never expires', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    let refuse = false;
    const AT = '2026-10-20T12:00:00.000Z';
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (refuse) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
        if (command.constructor.name !== 'GetItemCommand') return {};
        return command.input.Key.sk.S === 'Weekly retro'
          ? { Item: { pk: { S: 'periodic#acme/factory' }, sk: { S: 'Weekly retro' }, at: { S: AT }, session: { S: 'https://claude.ai/code/session_01OLD' } } }
          : command.input.Key.sk.S === 'Baseline' ? { Item: { pk: { S: 'periodic#acme/factory' }, sk: { S: 'Baseline' }, at: { S: AT }, baseline: { BOOL: true } } } : {};
      },
    };
    const state = dynamoState(client as never, 'T');
    const read = await state.periodic(REPO, 'Weekly retro');
    assert.deepEqual(read, { at: AT, session: 'https://claude.ai/code/session_01OLD', baseline: false });
    assert.deepEqual(await state.periodic(REPO, 'Baseline'), { at: AT, session: null, baseline: true });
    assert.equal(await state.periodic(REPO, 'Ticket review'), null);
    assert.deepEqual(sent[0]?.input.Key, { pk: { S: 'periodic#acme/factory' }, sk: { S: 'Weekly retro' } });
    assert.equal(sent[0]?.input.ConsistentRead, true);

    sent.length = 0;
    const next = { at: '2026-10-27T12:00:00.000Z', session: null, baseline: false };
    assert.equal(await state.recordPeriodic(REPO, 'Weekly retro', read, next), true);
    const put = sent[0]!;
    assert.equal(put.name, 'PutItemCommand');
    assert.deepEqual(put.input.Item, { pk: { S: 'periodic#acme/factory' }, sk: { S: 'Weekly retro' }, at: { S: next.at } });
    assert.match(String(put.input.ConditionExpression), /#at = :read/);
    assert.deepEqual(put.input.ExpressionAttributeValues[':read'], { S: AT });
    await state.recordPeriodic(REPO, 'Ticket review', null, { at: next.at, session: null, baseline: true });
    assert.deepEqual(sent[1]?.input.Item, { pk: { S: 'periodic#acme/factory' }, sk: { S: 'Ticket review' }, at: { S: next.at }, baseline: { BOOL: true } });
    assert.match(String(sent[1]?.input.ConditionExpression), /attribute_not_exists\(pk\)/);
    await state.recordPeriodic(REPO, 'Weekly retro', read, { at: next.at, session: 'https://claude.ai/code/session_01ABC', baseline: false });
    assert.deepEqual(sent[2]?.input.Item.session, { S: 'https://claude.ai/code/session_01ABC' });
    assert.ok(sent.every((s) => s.input.Item.ttl === undefined), 'a lost record costs a late run: never expire one');

    refuse = true;
    assert.equal(await state.recordPeriodic(REPO, 'Weekly retro', read, next), false, 'another record standing is no fault');
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.periodic(REPO, 'Weekly retro'), /AccessDeniedException/);
    await assert.rejects(failing.recordPeriodic(REPO, 'Weekly retro', read, next), /AccessDeniedException/);
    const malformed = dynamoState({ send: async () => ({ Item: { pk: { S: 'periodic#acme/factory' }, sk: { S: 'Weekly retro' }, at: { S: 'yesterday' } } }) } as never, 'T');
    await assert.rejects(malformed.periodic(REPO, 'Weekly retro'), /malformed/);
  });

  // A hook's last session, per repo and name, survives a lost item: no record starts one session.
  test('a hook\'s last session is one item per repo and name, read consistently, written only over the record the turn read, and never expires', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    let refuse = false;
    const AT = '2026-10-20T12:00:00.000Z';
    const OPEN = 'https://claude.ai/code/session_01OPEN';
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (refuse) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
        if (command.constructor.name !== 'GetItemCommand') return {};
        return command.input.Key.sk.S === 'operator-prod' ? { Item: { pk: { S: 'hook#acme/factory' }, sk: { S: 'operator-prod' }, session: { S: OPEN }, at: { S: AT } } } : {};
      },
    };
    const state = dynamoState(client as never, 'T');
    const read = await state.hookSession(REPO, 'operator-prod');
    assert.deepEqual(read, { session: OPEN, at: AT });
    assert.equal(await state.hookSession(REPO, 'operator-dev'), null);
    assert.deepEqual(sent[0]?.input.Key, { pk: { S: 'hook#acme/factory' }, sk: { S: 'operator-prod' } });
    assert.equal(sent[0]?.input.ConsistentRead, true);

    sent.length = 0;
    const next = { session: 'https://claude.ai/code/session_01ABC', at: '2026-10-20T13:00:00.000Z' };
    assert.equal(await state.recordHookSession(REPO, 'operator-prod', read, next), true);
    assert.equal(sent[0]?.name, 'PutItemCommand');
    assert.deepEqual(sent[0]?.input.Item, { pk: { S: 'hook#acme/factory' }, sk: { S: 'operator-prod' }, session: { S: next.session }, at: { S: next.at } });
    assert.match(String(sent[0]?.input.ConditionExpression), /#session = :read/);
    assert.deepEqual(sent[0]?.input.ExpressionAttributeValues[':read'], { S: OPEN });
    await state.recordHookSession(REPO, 'operator-dev', null, next);
    assert.match(String(sent[1]?.input.ConditionExpression), /attribute_not_exists\(pk\)/);
    assert.ok(sent.every((s) => s.input.Item.ttl === undefined), 'a lost record costs one session: never expire one');

    refuse = true;
    assert.equal(await state.recordHookSession(REPO, 'operator-prod', read, next), false, 'another record standing is no fault');
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.hookSession(REPO, 'operator-prod'), /AccessDeniedException/);
    await assert.rejects(failing.recordHookSession(REPO, 'operator-prod', read, next), /AccessDeniedException/);
    const malformed = dynamoState({ send: async () => ({ Item: { pk: { S: 'hook#acme/factory' }, sk: { S: 'operator-prod' }, at: { S: AT } } }) } as never, 'T');
    await assert.rejects(malformed.hookSession(REPO, 'operator-prod'), /malformed/);
  });

  // A repo's last pickup sweep survives a lost item: no record means sweep now.
  test('a repo\'s last sweep is one item per repo, read consistently, never moved back, and never expires', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    let refuse = false;
    const AT = '2026-10-20T12:17:00.000Z';
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (refuse) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
        if (command.constructor.name !== 'GetItemCommand') return {};
        return command.input.Key.pk.S === 'pickup#acme/factory' ? { Item: { pk: { S: 'pickup#acme/factory' }, sk: { S: 'sweep' }, at: { S: AT } } } : {};
      },
    };
    const state = dynamoState(client as never, 'T');
    assert.equal(await state.sweep(REPO), AT);
    assert.deepEqual(sent[0]?.input.Key, { pk: { S: 'pickup#acme/factory' }, sk: { S: 'sweep' } });
    assert.equal(sent[0]?.input.ConsistentRead, true);
    assert.equal(await state.sweep('t-d-d/askme-mcp'), null);

    sent.length = 0;
    const next = '2026-10-20T14:17:00.000Z';
    assert.equal(await state.recordSweep(REPO, next), true);
    const put = sent[0]!;
    assert.equal(put.name, 'PutItemCommand', 'one conditional put, never a read then a write');
    assert.deepEqual(put.input.Item, { pk: { S: 'pickup#acme/factory' }, sk: { S: 'sweep' }, at: { S: next } });
    assert.match(String(put.input.ConditionExpression), /attribute_not_exists\(pk\) OR #at < :at/);
    assert.deepEqual(put.input.ExpressionAttributeValues[':at'], { S: next });

    refuse = true;
    assert.equal(await state.recordSweep(REPO, next), false, 'a later sweep standing is no fault');
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.sweep(REPO), /AccessDeniedException/);
    await assert.rejects(failing.recordSweep(REPO, next), /AccessDeniedException/);
    const malformed = dynamoState({ send: async () => ({ Item: { pk: { S: 'pickup#acme/factory' }, sk: { S: 'sweep' }, at: { S: 'yesterday' } } }) } as never, 'T');
    await assert.rejects(malformed.sweep(REPO), /malformed/);
  });

  // A launch that started nothing holds its ticket from pickup for an hour,
  // whoever puts its ready labels back. A lost item lets one more launch go.
  test('a ticket\'s failed-launch record is one item per ticket, put with its time and expiry, and read by one query per repo', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    const UNTIL = '2026-10-20T13:17:00.000Z';
    let pages = [
      { Items: [{ pk: { S: 'pickup-failed#acme/factory' }, sk: { S: '7' }, until: { S: UNTIL } }], LastEvaluatedKey: { pk: { S: 'pickup-failed#acme/factory' }, sk: { S: '7' } } },
      { Items: [{ pk: { S: 'pickup-failed#acme/factory' }, sk: { S: '9' }, until: { S: UNTIL } }] },
    ];
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (command.constructor.name === 'QueryCommand') return pages.shift() ?? {};
        return {};
      },
    };
    const state = dynamoState(client as never, 'T');
    await state.recordFailedLaunch(REPO, 7, UNTIL);
    assert.equal(sent[0]?.name, 'PutItemCommand');
    assert.deepEqual(sent[0]?.input.Item, { pk: { S: 'pickup-failed#acme/factory' }, sk: { S: '7' }, until: { S: UNTIL }, ttl: { N: String(Date.parse(UNTIL) / 1000) } });
    assert.equal(sent[0]?.input.ConditionExpression, undefined, 'a later failure moves the record on: nothing to race');

    sent.length = 0;
    assert.deepEqual(await state.failedLaunches(REPO), [{ issue: 7, until: UNTIL }, { issue: 9, until: UNTIL }]);
    assert.equal(sent.length, 2, 'every page');
    assert.deepEqual(sent[0]?.input.ExpressionAttributeValues, { ':pk': { S: 'pickup-failed#acme/factory' } });
    assert.equal(sent[0]?.input.ConsistentRead, true);
    assert.deepEqual(sent[1]?.input.ExclusiveStartKey, { pk: { S: 'pickup-failed#acme/factory' }, sk: { S: '7' } });

    pages = [{ Items: [{ pk: { S: 'pickup-failed#acme/factory' }, sk: { S: '7' }, until: { S: 'soon' } }] }];
    await assert.rejects(state.failedLaunches(REPO), /malformed/);
    pages = [{ Items: [{ pk: { S: 'pickup-failed#acme/factory' }, sk: { S: 'x' }, until: { S: UNTIL } }] }];
    await assert.rejects(state.failedLaunches(REPO), /malformed/);
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.failedLaunches(REPO), /AccessDeniedException/);
    await assert.rejects(failing.recordFailedLaunch(REPO, 7, UNTIL), /AccessDeniedException/);
  });

  // One item per session, subject and clock hour, raised by one conditional
  // update under the ceiling and expired when the hour ends.
  test('a session\'s count about one subject this hour is raised by one conditional update under the ceiling, by kind', async () => {
    const AT = Date.parse('2026-11-06T18:42:00Z');
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    const state = dynamoState({ send: async (command: { constructor: { name: string }; input: Record<string, any> }) => { sent.push({ name: command.constructor.name, input: command.input }); return {}; } } as never, 'T');
    assert.deepEqual(await state.countMessage('https://claude.ai/code/session_01ABC', 'acme/factory#7', 'relay', AT, 20), { raised: true });
    assert.equal(sent[0]?.name, 'UpdateItemCommand');
    const input = sent[0]!.input;
    assert.deepEqual(input.Key, { pk: { S: 'messages#session_01ABC' }, sk: { S: 'acme/factory#7@2026-11-06T18' } });
    assert.match(input.UpdateExpression, /ADD #count :one, #kind :one/);
    assert.equal(input.ExpressionAttributeNames['#kind'], 'kind:relay');
    assert.match(input.ConditionExpression, /attribute_not_exists\(#count\) OR #count < :ceiling/);
    assert.equal(input.ExpressionAttributeValues[':ceiling'].N, '20');
    assert.equal(input.ExpressionAttributeValues[':ttl'].N, String(Date.parse('2026-11-06T19:00:00Z') / 1000));
    assert.equal(input.ReturnValuesOnConditionCheckFailure, 'ALL_OLD');
    await state.countMessage('session_01ABC', null, 'hook', AT, 20);
    assert.deepEqual(sent[1]?.input.Key, { pk: { S: 'messages#session_01ABC' }, sk: { S: 'none@2026-11-06T18' } });
  });

  test('at the ceiling the refusal returns the counts by kind, and the first refusal of the hour marks the item', async () => {
    const AT = Date.parse('2026-11-06T18:42:00Z');
    const OLD = { pk: { S: 'messages#session_01ABC' }, sk: { S: 'acme/factory#7@2026-11-06T18' }, count: { N: '20' }, 'kind:relay': { N: '14' }, 'kind:told': { N: '6' }, ttl: { N: '1' } };
    let marked = false;
    const sent: Array<Record<string, any>> = [];
    const refusal = (item: unknown) => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException', Item: item });
    const state = dynamoState({
      send: async (command: { input: Record<string, any> }) => {
        sent.push(command.input);
        if (String(command.input.UpdateExpression).startsWith('ADD')) throw refusal(marked ? { ...OLD, capped: { BOOL: true } } : OLD);
        if (marked) throw refusal(undefined);
        marked = true;
        return {};
      },
    } as never, 'T');
    assert.deepEqual(await state.countMessage('session_01ABC', 'acme/factory#7', 'relay', AT, 20), { raised: false, first: true, count: 20, counts: { relay: 14, told: 6 } });
    assert.match(String(sent[1]?.ConditionExpression), /attribute_not_exists\(#capped\)/);
    assert.deepEqual(await state.countMessage('session_01ABC', 'acme/factory#7', 'relay', AT, 20), { raised: false, first: false, count: 20, counts: { relay: 14, told: 6 } });
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.countMessage('session_01ABC', null, 'hook', AT, 20), /AccessDeniedException/);
  });

  // Governor wrote a "nothing to do" record before it dropped that fire. Such
  // an item still reads, as a last fire at its `at` that started no session.
  test('a periodic\'s item from before the deploy, carrying nothing and lastRun, reads as a last fire at its time with no session', async () => {
    const AT = '2026-10-27T12:00:00.000Z';
    const RAN = '2026-10-20T12:00:00.000Z';
    const state = dynamoState({
      send: async (command: { constructor: { name: string } }) => (command.constructor.name === 'GetItemCommand' ? { Item: { pk: { S: 'periodic#acme/factory' }, sk: { S: 'Code review' }, at: { S: AT }, nothing: { BOOL: true }, lastRun: { S: RAN } } } : {}),
    } as never, 'T');
    assert.deepEqual(await state.periodic(REPO, 'Code review'), { at: AT, session: null, baseline: false });
  });

  test('a periodic\'s record is written with its time, its session and its baseline, and no other field', async () => {
    const AT = '2026-10-27T12:00:00.000Z';
    const sent: Array<Record<string, any>> = [];
    const state = dynamoState({ send: async (command: { input: Record<string, any> }) => { sent.push(command.input); return {}; } } as never, 'T');
    await state.recordPeriodic(REPO, 'Code review', null, { at: AT, session: null, baseline: false });
    assert.deepEqual(sent[0]?.Item, { pk: { S: 'periodic#acme/factory' }, sk: { S: 'Code review' }, at: { S: AT } });
  });
  // The login's pause survives a lost item: no item means no pause, and a
  // failed read refuses the turn. A later pause is never moved back.
  test('the login\'s pause is one item, read consistently, put only over an earlier end, cleared only over the one read, and expired after its end', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    let refuse = false;
    let item: Record<string, any> | undefined;
    const UNTIL = Date.parse('2026-12-19T22:40:00.000Z');
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (refuse) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
        return command.constructor.name === 'GetItemCommand' && item !== undefined ? { Item: item } : {};
      },
    };
    const state = dynamoState(client as never, 'T');
    assert.equal(await state.loginPause(), null, 'a missing item is no pause');
    assert.deepEqual(sent[0]?.input.Key, { pk: { S: 'pause#login' }, sk: { S: 'until' } });
    assert.equal(sent[0]?.input.ConsistentRead, true);

    item = { pk: { S: 'pause#login' }, sk: { S: 'until' }, until: { S: new Date(UNTIL).toISOString() }, limit: { S: 'session' }, next: { BOOL: false } };
    assert.deepEqual(await state.loginPause(), { until: UNTIL, limit: 'session', next: false });

    sent.length = 0;
    const MET = UNTIL - 60 * 60 * 1000;
    assert.equal(await state.recordPause({ until: UNTIL, limit: 'weekly', next: true }, { at: MET, now: MET }), true);
    const put = sent[0]!;
    assert.equal(put.name, 'PutItemCommand', 'one conditional put, never a read then a write');
    assert.deepEqual(put.input.Item, { pk: { S: 'pause#login' }, sk: { S: 'until' }, until: { S: '2026-12-19T22:40:00.000Z' }, limit: { S: 'weekly' }, next: { BOOL: true }, ttl: { N: String(UNTIL / 1000 + 24 * 60 * 60) } });
    // A pause with no readable reset never hides a readable one still to
    // come, and one met before the pause it would replace ended is stale.
    assert.match(String(put.input.ConditionExpression), /^attribute_not_exists\(pk\) OR \(#until <= :now AND #until < :at\) OR \(#next = :yes AND #until < :until\)$/);
    assert.deepEqual(put.input.ExpressionAttributeValues[':at'], { S: new Date(MET).toISOString() });
    sent.length = 0;
    await state.recordPause({ until: UNTIL, limit: 'session', next: false }, { at: MET, now: MET });
    // A readable reset replaces a guess, and an earlier readable end.
    assert.match(String(sent[0]!.input.ConditionExpression), /^attribute_not_exists\(pk\) OR #next = :yes OR #until < :until$/);

    sent.length = 0;
    assert.equal(await state.clearPause({ until: UNTIL, limit: 'session', next: true }, UNTIL - 1000), true);
    const clear = sent[0]!;
    assert.equal(clear.name, 'PutItemCommand');
    assert.deepEqual(clear.input.Item.until, { S: new Date(UNTIL - 1000).toISOString() });
    assert.deepEqual(clear.input.Item.next, { BOOL: false });
    assert.match(String(clear.input.ConditionExpression), /#until = :read/);
    assert.deepEqual(clear.input.ExpressionAttributeValues[':read'], { S: '2026-12-19T22:40:00.000Z' });

    refuse = true;
    assert.equal(await state.recordPause({ until: UNTIL, limit: 'session', next: false }, { at: MET, now: MET }), false, 'a later pause standing is no fault');
    assert.equal(await state.clearPause({ until: UNTIL, limit: 'session', next: true }, UNTIL - 1000), false, 'a pause another turn moved is left');
    const failing = dynamoState({ send: async () => { throw new Error('AccessDeniedException'); } } as never, 'T');
    await assert.rejects(failing.loginPause(), /AccessDeniedException/);
    await assert.rejects(failing.recordPause({ until: UNTIL, limit: 'session', next: false }, { at: MET, now: MET }), /AccessDeniedException/);
    const malformed = dynamoState({ send: async () => ({ Item: { pk: { S: 'pause#login' }, sk: { S: 'until' }, until: { S: 'soon' }, limit: { S: 'session' } } }) } as never, 'T');
    await assert.rejects(malformed.loginPause(), /malformed/);
  });
});
