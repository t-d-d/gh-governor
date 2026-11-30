/**
 * The login's cloud environment list, read from claude.ai once a turn. It is
 * a read, so it is safe to send again, and a dropped connection on it used to
 * fail the whole turn.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { environmentList } from '../dispatch/environment-list.mjs';

const LIST = { environments: [{ environment_id: 'env_fake', name: 'factory' }] };

/** A fetch that answers each send from `answers` in turn: a status, or an error to throw. */
const fetchOf = (answers: Array<number | Error>) => {
  const sent: Array<{ url: string, headers: Record<string, string> }> = [];
  const fetch = async (url: string, init: { headers: Record<string, string> }) => {
    sent.push({ url, headers: init.headers });
    const answer = answers[sent.length - 1];
    if (answer === undefined) throw new Error('no answer left');
    if (answer instanceof Error) throw answer;
    return new Response(answer === 200 ? JSON.stringify(LIST) : 'nope', { status: answer });
  };
  return { fetch: fetch as unknown as typeof globalThis.fetch, sent };
};

const ioOf = (answers: Array<number | Error>) => {
  const { fetch, sent } = fetchOf(answers);
  const pauses: number[] = [];
  const logged: Array<{ event: string, context: Record<string, unknown> | undefined }> = [];
  return {
    io: {
      fetch,
      sleep: async (ms: number) => { pauses.push(ms); },
      log: (event: string, context?: Record<string, unknown>) => { logged.push({ event, context }); },
    },
    sent,
    pauses,
    logged,
  };
};

describe('environmentList', () => {
  test('reads the list under the token, naming the organization where there is one', async () => {
    const { io, sent } = ioOf([200]);
    assert.deepEqual(await environmentList(io, 'tok', 'org-fake'), LIST);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.url, 'https://api.anthropic.com/v1/environment_providers');
    assert.equal(sent[0]?.headers['Authorization'], 'Bearer tok');
    assert.equal(sent[0]?.headers['x-organization-uuid'], 'org-fake');
  });

  test('sends no organization header where the login names none', async () => {
    const { io, sent } = ioOf([200]);
    await environmentList(io, 'tok', null);
    assert.equal('x-organization-uuid' in (sent[0]?.headers ?? {}), false);
  });

  test('a dropped connection is sent again, after a pause, and logged', async () => {
    const { io, sent, pauses, logged } = ioOf([new TypeError('fetch failed'), 200]);
    assert.deepEqual(await environmentList(io, 'tok', null), LIST);
    assert.equal(sent.length, 2);
    assert.deepEqual(pauses, [1_000]);
    assert.deepEqual(logged.map(({ event }) => event), ['dispatch-environments-resend']);
  });

  test('a 500, 502, 503 or 504 is sent again', async () => {
    for (const status of [500, 502, 503, 504]) {
      const { io, sent } = ioOf([status, 200]);
      assert.deepEqual(await environmentList(io, 'tok', null), LIST, String(status));
      assert.equal(sent.length, 2, String(status));
    }
  });

  test('a 401 or a 404 is sent once', async () => {
    for (const status of [401, 404]) {
      const { io, sent } = ioOf([status, 200]);
      await assert.rejects(environmentList(io, 'tok', null), new RegExp(`GET /v1/environment_providers: ${status}`));
      assert.equal(sent.length, 1, String(status));
    }
  });

  test('three failed sends throw the last error, with pauses that double', async () => {
    const { io, sent, pauses } = ioOf([new TypeError('fetch failed'), 503, new TypeError('fetch failed'), 200]);
    await assert.rejects(environmentList(io, 'tok', null), /fetch failed/);
    assert.equal(sent.length, 3);
    assert.deepEqual(pauses, [1_000, 2_000]);
  });
});
