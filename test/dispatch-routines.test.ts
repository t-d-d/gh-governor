/**
 * A periodic that names claude.ai connectors starts as a routine run
 * (dispatch/routines.mjs): governor keeps one routine per such periodic,
 * points it at the fire's prompt, environment, repo and connectors, fires
 * it, and finds the session the run started. The routines API and the
 * connector list are fakes here.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { routinesApi } from '../dispatch/real-deps.mjs';
import { ROUTINE_SCHEDULE, ROUTINE_ANSWER, ROUTINE_PAGES, ROUTINE_SESSION_TRIES, RoutinesApiError, answerShape, connectionsFor, connectorUuid, launchRoutine, observed, routineName } from '../dispatch/routines.mjs';

const REPO = 'acme/factory';
// Rows in the shape the live connector list answers: a tagged `id`, the
// connector's `display_name`, its `url`, and fields governor does not read.
const FEED = { id: 'mcpsrv_012rppKaSVsmUFrbthcgynUk', display_name: 'feed_prod', url: 'https://feed.example/mcp', type: 'mcp', additional_install: false, tools: [] };
const GMAIL = { id: 'mcprs_015Q', display_name: 'claude.ai Gmail', url: 'https://gmail.example/mcp', type: 'mcp', additional_install: false, tools: [] };
const FEED_UUID = '0f0e0d0c-0b0a-0908-a706-abcdef0f1e2d';
const GMAIL_UUID = '00000000-0000-0000-0000-0000000000ff';

/** A fake routines API that records every call. */
const fakeApi = (over: Record<string, unknown> = {}, earlier: unknown[] = []) => {
  const calls: Array<{ call: string; id?: string; body?: any }> = [];
  let fired = false;
  let readsAfter = 0;
  const api = {
    connectors: async () => ({ data: [FEED, GMAIL] }),
    triggers: async () => ({ data: [] as unknown[] }),
    create: async (body: unknown) => { calls.push({ call: 'create', body }); return { outcome: 'created', trigger: { id: 'trig_01NEW' } }; },
    update: async (id: string, body: unknown) => { calls.push({ call: 'update', id, body }); return { trigger: { id } }; },
    run: async (id: string) => { calls.push({ call: 'run', id }); fired = true; return {}; },
    // The run's session shows on the second read after the fire.
    sessions: async (id: string) => {
      calls.push({ call: 'sessions', id });
      if (fired) readsAfter += 1;
      return { data: readsAfter >= 2 ? [{ id: 'cse_01RUN', created_at: '2026-10-31T12:00:05Z' }, ...earlier] : earlier };
    },
    ...over,
  };
  return { api, calls };
};

const launch = (api: unknown, over: Record<string, unknown> = {}) => launchRoutine({
  api: api as never,
  repo: REPO,
  periodic: 'Weekly retro',
  prompt: 'Run a retro.\n\nThis periodic last fired at 2026-10-24T12:00:00.000Z.',
  environment: 'env_01FACTORY',
  model: 'claude-opus-5-5',
  connectors: ['feed_prod'],
  sleep: async () => {},
  uuid: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  ...over,
});

describe('a periodic\'s connectors', () => {
  test('each name becomes the connector\'s id, name and URL from the account\'s list, the app\'s prefix dropped and the name sanitised as the CLI does', () => {
    assert.deepEqual(connectionsFor(['feed_prod', 'Gmail'], { data: [FEED, GMAIL] }), {
      connections: [
        { connector_uuid: FEED_UUID, name: 'feed_prod', url: FEED.url },
        { connector_uuid: GMAIL_UUID, name: 'Gmail', url: GMAIL.url },
      ],
    });
  });

  test('a connector\'s uuid comes from its tagged id: `mcpsrv_` and two characters dropped, the rest a base58 number written as 32 hex digits', () => {
    assert.equal(connectorUuid('mcpsrv_012rppKaSVsmUFrbthcgynUk'), FEED_UUID);
    assert.equal(connectorUuid('mcpsrv_015Q'), GMAIL_UUID);
    assert.equal(connectorUuid('mcprs_015Q'), GMAIL_UUID, 'an id that starts mcprs reads as mcpsrv');
    for (const id of ['', 'mcpsrv_01', 'mcpsrv_0', 'srv_015Q', 'mcpsrv-015Q', 'mcpsrv_010OIl', `mcpsrv_01${'z'.repeat(23)}`]) {
      assert.equal(connectorUuid(id), null, id);
    }
  });

  test('a name the account has not connected is missing, and so is one only an additional install carries', () => {
    assert.deepEqual(connectionsFor(['feed_prod', 'slack'], { data: [FEED] }), { missing: ['slack'] });
    assert.deepEqual(connectionsFor(['feed_prod'], { data: [{ ...FEED, additional_install: true }] }), { missing: ['feed_prod'] });
  });

  test('a list in another shape throws, never read as no connectors', () => {
    for (const answer of [null, {}, { data: 'x' }, { data: [{ name: 'feed_prod' }] }]) {
      assert.throws(() => connectionsFor(['feed_prod'], answer), /connector list/, JSON.stringify(answer));
    }
  });

  test('a row without its id, display_name or url, or whose id gives no uuid, refuses the fire and says what the row lacks', () => {
    const { id: _id, ...noId } = FEED;
    const { display_name: _name, ...noName } = FEED;
    const { url: _url, ...noUrl } = FEED;
    assert.throws(() => connectionsFor(['feed_prod'], { data: [noId] }), /connector list.*lacks its id\b/);
    assert.throws(() => connectionsFor(['feed_prod'], { data: [noName] }), /connector list.*lacks its display_name\b/);
    assert.throws(() => connectionsFor(['feed_prod'], { data: [noUrl] }), /connector list.*lacks its url\b/);
    assert.throws(() => connectionsFor(['feed_prod'], { data: [{ ...FEED, id: 'srv_01ABC' }] }), /connector list.*srv_01ABC.*no uuid/);
  });

  test('a row in the older shape, with uuid and name, is refused rather than read', () => {
    assert.throws(() => connectionsFor(['feed_prod'], { data: [{ uuid: FEED_UUID, name: 'feed_prod', url: FEED.url }] }), /lacks its id, display_name/);
  });
});

describe('a periodic\'s routine run', () => {
  test('with no routine yet, governor creates one named after the repo and the periodic, disabled, on a valid schedule, then fires it and finds its session', async () => {
    const { api, calls } = fakeApi();
    const result = await launch(api);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /https:\/\/claude\.ai\/code\/session_01RUN\b/);
    assert.deepEqual(calls.map((c) => c.call), ['create', 'run', 'sessions', 'sessions']);
    const body = calls[0]!.body;
    assert.equal(body.name, routineName(REPO, 'Weekly retro'));
    assert.match(body.name, /acme\/factory/);
    assert.match(body.name, /Weekly retro/);
    assert.equal(body.cron_expression, ROUTINE_SCHEDULE);
    assert.equal(body.run_once_at, undefined);
    assert.equal(body.enabled, false);
    assert.deepEqual(body.mcp_connections, [{ connector_uuid: FEED_UUID, name: 'feed_prod', url: FEED.url }]);
    assert.equal(body.job_config.ccr.environment_id, 'env_01FACTORY');
    assert.deepEqual(body.job_config.ccr.session_context.sources, [{ git_repository: { url: 'https://github.com/acme/factory' } }]);
    assert.equal(body.job_config.ccr.session_context.model, 'claude-opus-5-5');
    assert.deepEqual(body.job_config.ccr.events, [{ data: {
      uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', session_id: '', type: 'user', parent_tool_use_id: null,
      message: { role: 'user', content: 'Run a retro.\n\nThis periodic last fired at 2026-10-24T12:00:00.000Z.' },
    } }]);
  });

  test('the routine\'s schedule is a valid cron that fires once a year: a day every year has, at a fixed minute and hour', () => {
    const fields = ROUTINE_SCHEDULE.split(' ');
    assert.equal(fields.length, 5, ROUTINE_SCHEDULE);
    const [minute, hour, day, month, weekday] = fields.map((f) => (f === '*' ? f : Number(f)));
    assert.ok(Number.isInteger(minute) && Number(minute) >= 0 && Number(minute) <= 59, ROUTINE_SCHEDULE);
    assert.ok(Number.isInteger(hour) && Number(hour) >= 0 && Number(hour) <= 23, ROUTINE_SCHEDULE);
    assert.ok(Number.isInteger(month) && Number(month) >= 1 && Number(month) <= 12, ROUTINE_SCHEDULE);
    const daysIn = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(month) - 1]!;
    assert.ok(Number.isInteger(day) && Number(day) >= 1 && Number(day) <= daysIn, ROUTINE_SCHEDULE);
    assert.equal(weekday, '*');
  });

  test('a routine already named for the periodic is reused: updated with this fire\'s prompt, environment, repo and connectors, and kept disabled on its schedule', async () => {
    const { api, calls } = fakeApi({ triggers: async () => ({ data: [{ id: 'trig_01OTHER', name: 'someone else' }, { id: 'trig_01OLD', name: routineName(REPO, 'Weekly retro'), cron_expression: '0 9 * * 1' }] }) }, [{ id: 'cse_01EARLIER' }]);
    const result = await launch(api, { connectors: ['feed_prod', 'Gmail'] });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(calls.filter((c) => c.call !== 'sessions').map((c) => [c.call, c.id]), [['update', 'trig_01OLD'], ['run', 'trig_01OLD']]);
    const body = calls.find((c) => c.call === 'update')!.body;
    assert.equal(body.cron_expression, ROUTINE_SCHEDULE);
    assert.equal(body.run_once_at, undefined);
    assert.equal(body.enabled, false);
    assert.equal(body.mcp_connections.length, 2);
    assert.ok(calls.filter((c) => c.call === 'sessions').every((c) => c.id === 'trig_01OLD'));
    assert.equal(calls.findIndex((c) => c.call === 'sessions') < calls.findIndex((c) => c.call === 'run'), true, 'its earlier runs are read before the fire, so none is taken for this one');
  });

  test('a routine named for the periodic under the repo in another case is the same routine, never a second one', async () => {
    const { api, calls } = fakeApi({ triggers: async () => ({ data: [{ id: 'trig_01OLD', name: routineName(REPO, 'Weekly retro') }] }) });
    const result = await launch(api, { repo: 'Acme/Factory' });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(calls.filter((c) => c.call !== 'sessions').map((c) => [c.call, c.id]), [['update', 'trig_01OLD'], ['run', 'trig_01OLD']]);
  });

  test('a connector the account has not connected starts nothing and names it', async () => {
    const { api, calls } = fakeApi();
    const result = await launch(api, { connectors: ['feed_prod', 'slack'] });
    assert.deepEqual(result.missing, ['slack']);
    assert.notEqual(result.status, 0);
    assert.notEqual(result.status, 3);
    assert.deepEqual(calls, [], 'no routine created, updated or fired');
  });

  test('the session the fire answers with is taken without the list', async () => {
    const { api, calls } = fakeApi({ run: async () => ({ session_id: 'session_01FIRED' }) });
    const result = await launch(api);
    assert.equal(result.status, 0);
    assert.match(result.output, /session_01FIRED/);
    assert.ok(!calls.some((c) => c.call === 'sessions'), JSON.stringify(calls));
  });

  test('a fire whose session the list never shows is unconfirmed, after a bounded number of reads', async () => {
    let reads = 0;
    const { api } = fakeApi({ sessions: async () => { reads += 1; return { data: [] }; } });
    const result = await launch(api);
    assert.equal(result.status, 3, result.output);
    assert.equal(result.routine, 'trig_01NEW', 'the turn names the routine the run session is found through');
    assert.equal(reads, ROUTINE_SESSION_TRIES, 'a new routine has no earlier runs to read first');
  });

  test('a list read that fails after the fire is unconfirmed too: the run may have started', async () => {
    let reads = 0;
    const { api } = fakeApi({ sessions: async () => { reads += 1; if (reads > 1) throw new Error('503'); return { data: [] }; } });
    assert.equal((await launch(api)).status, 3);
  });

  test('a fire that throws may have started: the run sessions are read, and a new one is the fire\'s session', async () => {
    let fired = false;
    const { api } = fakeApi({
      triggers: async () => ({ data: [{ id: 'trig_01OLD', name: routineName(REPO, 'Weekly retro') }] }),
      run: async () => { fired = true; throw new Error('POST /v1/code/triggers/trig_01OLD/run: 502'); },
      sessions: async () => ({ data: fired ? [{ id: 'cse_01RUN' }, { id: 'cse_01EARLIER' }] : [{ id: 'cse_01EARLIER' }] }),
    });
    const result = await launch(api);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /session_01RUN\b/);
    assert.doesNotMatch(result.output, /EARLIER/);
  });

  test('a fire that throws with no new run session is unconfirmed, never read as nothing started', async () => {
    let reads = 0;
    const { api } = fakeApi({
      run: async () => { throw new Error('POST /v1/code/triggers/trig_01NEW/run: timed out'); },
      sessions: async () => { reads += 1; return { data: [] }; },
    });
    const result = await launch(api);
    assert.equal(result.status, 3, result.output);
    assert.match(result.output, /timed out/, 'the unconfirmed answer says the fire threw');
    assert.equal(reads, ROUTINE_SESSION_TRIES);
  });

  test('a fire that throws with a body naming a session is unconfirmed, and its answer names no session for the turn to record', async () => {
    const { api } = fakeApi({
      run: async () => { throw new RoutinesApiError('POST /v1/code/triggers/trig_01NEW/run: 503 {"error":"busy","session_id":"session_01OTHER"}', 503); },
      sessions: async () => ({ data: [] }),
    });
    const result = await launch(api);
    assert.equal(result.status, 3, result.output);
    assert.match(result.output, /503/, 'the unconfirmed answer still says how the fire threw');
    assert.doesNotMatch(result.output, /\b(?:session|cse)_[A-Za-z0-9]{4,}/);
  });

  test('a fire refused with a 4xx other than 408 and 429 started nothing: no run session is read, and none is taken as the fire\'s', async () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      let fired = false;
      const { api, calls } = fakeApi({
        triggers: async () => ({ data: [{ id: 'trig_01OLD', name: routineName(REPO, 'Weekly retro') }] }),
        run: async () => { fired = true; throw new RoutinesApiError(`POST /v1/code/triggers/trig_01OLD/run: ${status} {"session_id":"session_01OTHER"}`, status); },
        // An earlier run still going shows as new: a refusal must not take it.
        sessions: async (id: string) => { calls.push({ call: 'sessions', id }); return { data: fired ? [{ id: 'cse_01OTHER' }] : [] }; },
      });
      const result = await launch(api);
      assert.equal(result.status, 1, `${status}: ${result.output}`);
      assert.equal(result.missing, undefined);
      assert.match(result.output, new RegExp(String(status)));
      assert.doesNotMatch(result.output, /\b(?:session|cse)_[A-Za-z0-9]{4,}/);
      assert.equal(calls.filter((c) => c.call === 'sessions').length, 1, `${status}: only the read before the fire`);
    }
  });

  test('a fire that throws before its request is sent started nothing', async () => {
    let reads = 0;
    const { api } = fakeApi({
      run: async () => { throw new RoutinesApiError('not a routine id: trig 01', null); },
      sessions: async () => { reads += 1; return { data: [] }; },
    });
    const result = await launch(api);
    assert.equal(result.status, 1, result.output);
    assert.equal(result.missing, undefined);
    assert.equal(reads, 0);
  });

  test('a fire that answers 408, 429 or a 5xx may have started, and is read as one that did', async () => {
    for (const status of [408, 429, 500, 502, 503]) {
      const { api } = fakeApi({ run: async () => { throw new RoutinesApiError(`POST /v1/code/triggers/trig_01NEW/run: ${status}`, status); }, sessions: async () => ({ data: [] }) });
      const result = await launch(api);
      assert.equal(result.status, 3, `${status}: ${result.output}`);
    }
  });

  test('a refusal before the fire started nothing', async () => {
    for (const over of [
      { connectors: async () => { throw new Error('GET /v1/mcp_servers: 401'); } },
      { triggers: async () => { throw new Error('GET /v1/code/triggers: 500'); } },
      { create: async () => { throw new Error('POST /v1/code/triggers: 400 bad cron'); } },
      { triggers: async () => ({ data: [{ id: 'trig_01OLD', name: routineName(REPO, 'Weekly retro') }] }), sessions: async () => { throw new Error('GET sessions: 500'); } },
      { create: async () => ({}) },
      { create: async () => ({ outcome: 'created', trigger: {} }) },
      { create: async () => ({ outcome: 'created', trigger: { id: '' } }) },
      // An id at the top of the answer is not the routine's: the live answer keeps it under `trigger`.
      { create: async () => ({ id: 'trig_01NEW' }) },
    ]) {
      const { api } = fakeApi(over);
      const result = await launch(api);
      assert.equal(result.status, 1, JSON.stringify(Object.keys(over)));
      assert.equal(result.missing, undefined);
    }
  });

  test('a routines list that runs past a page without the routine starts nothing, rather than create a second one', async () => {
    const { api, calls } = fakeApi({ triggers: async () => ({ data: [], has_more: true }) });
    const result = await launch(api);
    assert.equal(result.status, 1);
    assert.match(result.output, /page/);
    assert.ok(!calls.some((c) => c.call === 'create'));
  });
});

describe('a routines list of more than one page', () => {
  /** A routines list whose pages are given in order, each after the one before's cursor. */
  const paged = (pages: unknown[][]) => {
    const asked: Array<string | undefined> = [];
    const triggers = async (cursor?: string) => {
      asked.push(cursor);
      const at = cursor === undefined ? 0 : Number(cursor.replace('page_', ''));
      const last = at === pages.length - 1;
      return { data: pages[at], has_more: !last, ...(last ? {} : { next_cursor: `page_${at + 1}` }) };
    };
    return { triggers, asked };
  };
  const OTHER = { id: 'trig_01OTHER', name: 'someone else' };
  const OURS = { id: 'trig_01OLD', name: routineName(REPO, 'Weekly retro') };

  test('a routine on the second page is updated and fired, not created again', async () => {
    const { triggers, asked } = paged([[OTHER], [OURS]]);
    const { api, calls } = fakeApi({ triggers });
    const result = await launch(api);
    assert.equal(result.status, 0, result.output);
    assert.equal(result.routine, 'trig_01OLD');
    assert.deepEqual(asked, [undefined, 'page_1']);
    assert.ok(!calls.some((c) => c.call === 'create'));
    assert.deepEqual(calls.filter((c) => c.call === 'update' || c.call === 'run').map((c) => [c.call, c.id]), [['update', 'trig_01OLD'], ['run', 'trig_01OLD']]);
  });

  test('a routine on no page of a two-page list is created', async () => {
    const { triggers, asked } = paged([[OTHER], [{ id: 'trig_01ELSE', name: 'another' }]]);
    const { api, calls } = fakeApi({ triggers });
    const result = await launch(api);
    assert.equal(result.status, 0, result.output);
    assert.equal(result.routine, 'trig_01NEW');
    assert.deepEqual(asked, [undefined, 'page_1']);
    assert.equal(calls.filter((c) => c.call === 'create').length, 1);
  });

  test(`a list that never ends refuses after ${ROUTINE_PAGES} pages, and creates nothing`, async () => {
    const asked: Array<string | undefined> = [];
    const triggers = async (cursor?: string) => { asked.push(cursor); return { data: [OTHER], has_more: true, next_cursor: `page_${asked.length}` }; };
    const { api, calls } = fakeApi({ triggers });
    const result = await launch(api);
    assert.equal(result.status, 1);
    assert.match(result.output, /pages/);
    assert.equal(asked.length, ROUTINE_PAGES);
    assert.ok(!calls.some((c) => c.call === 'create'));
  });

  test('a page that says there is more but gives no cursor refuses, and creates nothing', async () => {
    const { api, calls } = fakeApi({ triggers: async () => ({ data: [OTHER], has_more: true }) });
    const result = await launch(api);
    assert.equal(result.status, 1);
    assert.match(result.output, /cursor/);
    assert.ok(!calls.some((c) => c.call === 'create'));
  });
});

describe('what the routines API answered, logged by shape', () => {
  test('each call logs its keys and their types, any routine or session id, and for a list its count, has_more and first row\'s keys', async () => {
    const logged: Array<Record<string, unknown>> = [];
    const prompt = 'Publish the week. A secret plan.';
    const api = observed({
      connectors: async () => ({ data: [FEED] }),
      triggers: async () => ({ data: [{ id: 'trig_01OLD', name: 'governor acme/factory: Weekly retro', job_config: { ccr: { events: [{ data: { message: { content: prompt } } }] } } }], has_more: false }),
      create: async () => ({ outcome: 'created', trigger: { id: 'trig_01NEW', name: 'x' } }),
      update: async (id: string) => ({ trigger: { id } }),
      run: async () => ({ type: 'run_started', session: { id: 'cse_01RUN', title: prompt }, last_run: null }),
      sessions: async () => ({ data: [{ id: 'cse_01RUN', title: prompt, created_at: '2026-10-31T12:00:05Z' }], has_more: true, last_id: 'cse_01RUN' }),
    }, (event, context) => logged.push({ event, ...context }), { repo: REPO, periodic: 'Weekly retro' });
    await api.connectors();
    await api.triggers();
    await api.run('trig_01OLD');
    await api.sessions('trig_01OLD');
    await api.create({});
    assert.ok(logged.every((l) => l.event === ROUTINE_ANSWER && l.level === 'info' && l.repo === REPO && l.periodic === 'Weekly retro'), 'each line names the repo and periodic it is for');
    assert.deepEqual(logged.map((l) => [l.call, l.routine ?? null]), [['connectors', null], ['triggers', null], ['run', 'trig_01OLD'], ['sessions', 'trig_01OLD'], ['create', null]]);
    assert.deepEqual(logged[4]!.answer, { keys: { outcome: 'string', trigger: 'object' }, ids: { 'trigger.id': 'trig_01NEW' } });
    assert.deepEqual(logged[2]!.answer, { keys: { type: 'string', session: 'object', last_run: 'null' }, ids: { 'session.id': 'cse_01RUN' } });
    assert.deepEqual(logged[3]!.answer, {
      keys: { data: 'array', has_more: 'boolean', last_id: 'string' },
      ids: { last_id: 'cse_01RUN' },
      rows: 1,
      hasMore: true,
      firstRow: { keys: { id: 'string', title: 'string', created_at: 'string' }, ids: { id: 'cse_01RUN' } },
    });
    assert.deepEqual((logged[1]!.answer as { firstRow: { keys: unknown } }).firstRow.keys, { id: 'string', name: 'string', job_config: 'object' });
    assert.ok(!JSON.stringify(logged).includes('secret plan'), 'no string the API answered with is logged but an id');
    assert.ok(!JSON.stringify(logged.map((l) => l.answer)).includes('Weekly retro'), 'the routine\'s name in the list is not logged');
  });

  test('a launch through the logged API asks each later page of the routines list by the cursor the page before named', async () => {
    const asked: Array<string | undefined> = [];
    const OURS = { id: 'trig_01OLD', name: routineName(REPO, 'Weekly retro') };
    const triggers = async (cursor?: string) => { asked.push(cursor); return cursor === undefined ? { data: [], has_more: true, next_cursor: 'page_1' } : { data: [OURS], has_more: false }; };
    const api = observed(fakeApi({ triggers }).api, () => {}, { repo: REPO, periodic: 'Weekly retro' });
    const result = await launch(api);
    assert.equal(result.status, 0, result.output);
    assert.equal(result.routine, 'trig_01OLD');
    assert.deepEqual(asked, [undefined, 'page_1']);
  });

  test('a call that throws logs that it failed, with the status its error carries, and still throws', async () => {
    const logged: Array<Record<string, unknown>> = [];
    const api = observed({ ...fakeApi().api, run: async () => { throw new RoutinesApiError('POST /v1/code/triggers/trig_01OLD/run: 409 {"error":"busy"}', 409); } }, (event, context) => logged.push({ event, ...context }), { repo: REPO, periodic: 'Weekly retro' });
    await assert.rejects(api.run('trig_01OLD'), /409/);
    assert.deepEqual(logged, [{ event: ROUTINE_ANSWER, level: 'info', repo: REPO, periodic: 'Weekly retro', call: 'run', routine: 'trig_01OLD', failed: true, status: 409 }]);
  });

  test('an answer that is not an object logs its type alone', () => {
    assert.deepEqual(answerShape('ok'), { type: 'string' });
    assert.deepEqual(answerShape([1, 2]), { type: 'array', rows: 2 });
    assert.deepEqual(answerShape({}), { keys: {}, ids: {} });
  });
});

describe('the routines API\'s errors', () => {
  const answering = async (status: number, body: string, call: (api: ReturnType<typeof routinesApi>) => Promise<unknown>) => {
    const real = globalThis.fetch;
    let sent = 0;
    globalThis.fetch = (async () => { sent += 1; return new Response(body, { status }); }) as typeof fetch;
    try {
      // A call is a promise even when it fails before its request: a caller's
      // rejection handler sees the error, never a synchronous throw.
      return { error: await call(routinesApi('token', null)).then(() => null, (e: unknown) => e), sent };
    } finally {
      globalThis.fetch = real;
    }
  };

  test('an answer that is not a 2xx throws a typed error carrying its HTTP status', async () => {
    const { error, sent } = await answering(403, '{"error":"forbidden"}', (api) => api.run('trig_01OLD'));
    assert.equal(sent, 1);
    assert.ok(error instanceof RoutinesApiError, String(error));
    assert.equal(error.status, 403);
    assert.match(error.message, /POST \/v1\/code\/triggers\/trig_01OLD\/run: 403/);
  });

  test('the routines list asks for the page after a cursor, and the first page with no query', async () => {
    const real = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => { urls.push(String(url)); return new Response('{"data":[]}', { status: 200 }); }) as typeof fetch;
    try {
      const api = routinesApi('token', null);
      await api.triggers();
      await api.triggers('abc/+=');
    } finally {
      globalThis.fetch = real;
    }
    assert.deepEqual(urls, ['https://api.anthropic.com/v1/code/triggers', 'https://api.anthropic.com/v1/code/triggers?cursor=abc%2F%2B%3D']);
  });

  test('a routine id the path cannot carry throws before any request is sent, with no status', async () => {
    const { error, sent } = await answering(200, '{}', (api) => api.run('trig 01/../x'));
    assert.equal(sent, 0);
    assert.ok(error instanceof RoutinesApiError, String(error));
    assert.equal(error.status, null);
  });

});
