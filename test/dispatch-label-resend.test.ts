/**
 * A shipping job's label is resent after a blip. Nothing backfills it: the
 * turn moves its cursor past the merge, and a failed add also skips the
 * ticket's deploy comment and its roles.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { githubReader } from '../scripts/lib/github-app.mjs';
import { labelTickets } from '../dispatch/workflow.mjs';
import { workflowFaults } from '../dispatch/workflow-fire.mjs';

const REPO = 'acme/factory';
const LABEL = 'deployed: prod';
const TICKET = 804;
const ISSUE = `https://api.github.com/repos/${REPO}/issues/${TICKET}`;

type Invocation = Parameters<typeof labelTickets>[0];
type Reader = Parameters<typeof labelTickets>[1];
type Coverage = Parameters<typeof labelTickets>[2];

const fire = { kind: 'job', name: `Publish · ${LABEL}`, workflow: 'Deliver', branch: 'main', runId: 500, jobId: 2, url: `https://github.com/${REPO}/actions/runs/500/job/2`, headSha: 'c'.repeat(40), label: LABEL, commit: 'c'.repeat(40) } as unknown as Invocation;
const coverage = { reason: null, range: { baseline: { id: 499 } }, merges: [{}], picked: [{ number: 828 }], closes: new Map([[828, [TICKET]]]) } as unknown as Coverage;

/** A real reader on a fake GitHub that answers the first label add with `first`, and every later call well. */
const github = (first: number | 'drop') => {
  const writes: Array<{ url: string, body: unknown }> = [];
  const waits: number[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'GET') return Response.json({ number: TICKET, title: 'A ticket', body: '', state: 'open', labels: [], user: { login: 'ada', type: 'User' }, author_association: 'OWNER' });
    writes.push({ url, body: JSON.parse(String(init?.body)) });
    if (writes.length > 1) return Response.json([]);
    if (first === 'drop') throw new TypeError('fetch failed');
    return new Response('', { status: first, statusText: 'Internal Server Error' });
  }) as unknown as typeof globalThis.fetch;
  return { writes, waits, reader: githubReader({ token: 't', repo: REPO, fetch, sleep: async (ms: number) => { waits.push(ms); } }) as unknown as Reader };
};

describe('labelTickets: a deployed label GitHub did not take at first', () => {
  for (const [name, first] of [['a 500', 500], ['a dropped connection', 'drop']] as const) {
    test(`an add answered by ${name} and then a 200 is sent twice, and the ticket gets its comment with no fault`, async () => {
      const { writes, waits, reader } = github(first);
      const result = await labelTickets(fire, reader, coverage, { log: () => {} }, {});
      const add = { url: `${ISSUE}/labels`, body: { labels: [LABEL] } };
      assert.deepEqual(result?.failed, []);
      assert.deepEqual(result?.added, [TICKET]);
      assert.deepEqual(writes.slice(0, 2), [add, add]);
      assert.deepEqual(writes.slice(2).map((w) => w.url), [`${ISSUE}/comments`]);
      assert.deepEqual(waits, [1_000]);
      assert.deepEqual(workflowFaults({ labels: result }), []);
    });
  }
});
