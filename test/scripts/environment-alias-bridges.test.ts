/**
 * The bridges the login has, as the operator's alias script shows them
 * (scripts/environment-alias.mjs): `bridges` lists each with the aliases
 * that map it, and `add` with no environment offers the unmapped ones in a
 * terminal. The aws CLI is faked as a store of the alias map and the stored
 * login, claude.ai's environment list as a fetch, and the terminal as a
 * stream of keys.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { aliasCommand, parseArgs, pick } from '../../scripts/environment-alias.mjs';

const ALIASES = '/governor/environment-aliases';
const LOGIN = '/governor/claude-login';
const NOW = Date.parse('2026-12-10T12:00:00Z');
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const RETURN = '\r';

const loginText = (expiresAt: number) => JSON.stringify({
  credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'tok-fake', refreshToken: 'ref-fake', expiresAt, scopes: ['user:sessions:claude_code'] } }),
  account: { accountUuid: 'acct-fake', organizationUuid: 'org-fake' },
});

const LIST = {
  environments: [
    { environment_id: 'env_01CLOUD', name: 'askme', kind: 'anthropic_cloud' },
    { environment_id: 'env_01MACA', name: 'acme-mac:factory:1a1a', kind: 'bridge' },
    { environment_id: 'env_01MACB', name: 'acme-mac:factory:2b2b', kind: 'bridge' },
    { environment_id: 'env_01MINI', name: 'acme-mini:factory:3c3c', kind: 'bridge' },
  ],
};

/** A fake terminal: keys are typed as soon as the script listens for them. */
const terminal = (keys: string[]) => {
  const input = Object.assign(new EventEmitter(), {
    raw: [] as boolean[],
    setRawMode(on: boolean) { this.raw.push(on); return this; },
    resume() { queueMicrotask(() => { for (const key of keys.splice(0)) input.emit('data', Buffer.from(key)); }); return this; },
    pause() { return this; },
  });
  const written: string[] = [];
  return { input, output: { write: (text: string) => { written.push(text); return true; } }, written };
};

const world = ({ aliases = null as string | null, login = loginText(NOW + 3_600_000), list = LIST as unknown, term = null as ReturnType<typeof terminal> | null } = {}) => {
  let value = aliases;
  const files = new Map<string, string>();
  const puts: string[][] = [];
  const gets: string[] = [];
  const fetches: Array<{ url: string, headers: Record<string, string> }> = [];
  const lines: string[] = [];
  return {
    get value() { return value; },
    puts, gets, fetches, lines,
    io: {
      aws: (argv: string[]) => {
        const name = argv[argv.indexOf('--name') + 1]!;
        if (argv[1] === 'get-parameter') {
          gets.push(name);
          if (name === LOGIN) return { status: 0, stdout: `${login}\n`, stderr: '' };
          assert.equal(name, ALIASES);
          return value === null ? { status: 254, stdout: '', stderr: 'ParameterNotFound' } : { status: 0, stdout: `${value}\n`, stderr: '' };
        }
        assert.equal(argv[1], 'put-parameter');
        puts.push(argv);
        value = files.get(argv[argv.indexOf('--value') + 1]!.replace(/^file:\/\//, '')) ?? '';
        return { status: 0, stdout: '', stderr: '' };
      },
      writeTemp: (text: string) => { const path = `/tmp/aliases-${files.size}.json`; files.set(path, text); return path; },
      remove: () => {},
      log: (line: string) => { lines.push(line); },
      fetch: async (url: string, init: { headers: Record<string, string> }) => {
        fetches.push({ url, headers: init.headers });
        return { ok: true, status: 200, json: async () => list };
      },
      now: () => NOW,
      terminal: term,
    },
  };
};

const run = (w: ReturnType<typeof world>, ...argv: string[]) => aliasCommand(parseArgs(argv), w.io as never);

describe('environment-alias bridges', () => {
  test('bridges prints each bridge once with the aliases that map it, or unmapped, and no cloud environment', async () => {
    const w = world({ aliases: JSON.stringify({ 'acme/factory': { mac: 'acme-mac:factory:1a1a', old: 'env_01MACA' }, 't-d-d/a': { mac: 'acme-mac:factory:1a1a' }, 't-d-d/b': { cloud: 'askme' } }) });
    await run(w, 'bridges');
    const out = w.lines.join('\n').split('\n');
    assert.deepEqual(out, [
      'acme-mac:factory:1a1a  acme/factory ~mac, acme/factory ~old, t-d-d/a ~mac',
      'acme-mac:factory:2b2b  unmapped',
      'acme-mini:factory:3c3c  unmapped',
    ]);
    assert.equal(w.puts.length, 0);
    assert.equal(w.fetches.length, 1);
    assert.equal(w.fetches[0]!.url, 'https://api.anthropic.com/v1/environment_providers');
    assert.equal(w.fetches[0]!.headers.Authorization, 'Bearer tok-fake');
    assert.equal(w.fetches[0]!.headers['x-organization-uuid'], 'org-fake');
  });

  test('bridges says so where the login has none', async () => {
    const w = world({ list: { environments: [LIST.environments[0]] } });
    await run(w, 'bridges');
    assert.match(w.lines.join('\n'), /no Remote Control bridge/);
  });

  test('add with no environment, in a terminal, offers only the unmapped bridges and writes the one picked', async () => {
    const term = terminal([DOWN, DOWN, UP, RETURN]);
    const w = world({ aliases: JSON.stringify({ 't-d-d/a': { mac: 'acme-mac:factory:1a1a' } }), term });
    await run(w, 'add', 'acme/factory', 'mac');
    const shown = term.written.join('');
    assert.match(shown, /acme-mac:factory:2b2b/);
    assert.match(shown, /acme-mini:factory:3c3c/);
    assert.doesNotMatch(shown, /1a1a|askme/);
    assert.deepEqual(JSON.parse(String(w.value)), { 't-d-d/a': { mac: 'acme-mac:factory:1a1a' }, 'acme/factory': { mac: 'acme-mini:factory:3c3c' } });
    assert.deepEqual(term.input.raw, [true, false], 'raw mode is turned off again');
  });

  test('add with no environment and the picker left with Escape writes nothing and fails', async () => {
    const term = terminal(['\x1b']);
    const w = world({ term });
    await assert.rejects(run(w, 'add', 'acme/factory', 'mac'), /nothing was written/);
    assert.equal(w.puts.length, 0);
    assert.deepEqual(term.input.raw, [true, false]);
  });

  test('a picked name the list holds more than once is refused, since governor cannot resolve it, and nothing is written', async () => {
    const list = { environments: [...LIST.environments, { environment_id: 'env_01DUP', name: 'acme-mini:factory:3c3c', kind: 'anthropic_cloud' }] };
    const term = terminal([DOWN, DOWN, RETURN]);
    const w = world({ list, term });
    await assert.rejects(run(w, 'add', 'acme/factory', 'mac'), /more than one environment named acme-mini:factory:3c3c/);
    assert.equal(w.puts.length, 0);
  });

  test('a name wider than the terminal is cut to fit one row, so the redraw lands where it began', async () => {
    const wide = 'w'.repeat(100);
    const term = terminal([DOWN, RETURN]);
    Object.assign(term.output, { columns: 40 });
    const w = world({ list: { environments: [{ environment_id: 'env_01WIDE', name: wide, kind: 'bridge' }, LIST.environments[1]] }, term });
    await run(w, 'add', 'acme/factory', 'mac');
    const rows = term.written.join('').split('\n').map((row) => row.replaceAll('\x1b[2A\x1b[J', '')).filter((row) => /^[> ] /.test(row));
    assert.ok(rows.length >= 4, 'the choices were drawn and redrawn');
    for (const row of rows) assert.ok(row.length < 40, row);
    assert.equal(JSON.parse(String(w.value))['acme/factory'].mac, 'acme-mac:factory:1a1a');
  });

  test('add with no environment and no terminal names the missing argument, reads nothing and writes nothing', async () => {
    const w = world();
    await assert.rejects(run(w, 'add', 'acme/factory', 'mac'), /<environment>/);
    assert.equal(w.puts.length, 0);
    assert.deepEqual(w.gets, []);
    assert.equal(w.fetches.length, 0);
  });

  test('add with no environment and no unmapped bridge says so and writes nothing', async () => {
    const term = terminal([RETURN]);
    const w = world({ aliases: JSON.stringify({ 't-d-d/a': { mac: 'acme-mac:factory:1a1a', b: 'acme-mac:factory:2b2b', c: 'env_01MINI' } }), term });
    await assert.rejects(run(w, 'add', 'acme/factory', 'mac'), /no unmapped bridge/);
    assert.equal(w.puts.length, 0);
    assert.deepEqual(term.input.raw, [], 'the picker never opened');
  });

  test('an expired stored login stops bridges and the picker before any request, and the login is never written', async () => {
    for (const argv of [['bridges'], ['add', 'acme/factory', 'mac']]) {
      const w = world({ login: loginText(NOW - 1), term: terminal([RETURN]) });
      await assert.rejects(run(w, ...argv), /access token has expired/, argv.join(' '));
      assert.equal(w.fetches.length, 0, argv.join(' '));
      assert.equal(w.puts.length, 0, argv.join(' '));
    }
  });

  test('a stored token within a minute of its expiry stops before any request, as the dispatcher treats it', async () => {
    const w = world({ login: loginText(NOW + 30_000) });
    await assert.rejects(run(w, 'bridges'), /access token has expired/);
    assert.equal(w.fetches.length, 0);
  });

  test('the picker reads several keys sent in one chunk, and Return sent as \\r\\n picks once', async () => {
    const term = terminal([`${DOWN}${DOWN}\r\n`]);
    assert.equal(await pick(['a', 'b', 'c'], term as never), 'c');
    assert.deepEqual(term.input.raw, [true, false]);
  });

  test('the picker stops on Ctrl-D', async () => {
    const term = terminal(['\x04']);
    assert.equal(await pick(['a', 'b'], term as never), null);
    assert.deepEqual(term.input.raw, [true, false]);
  });

  test('the picker shows a name with control characters without them', async () => {
    const term = terminal([RETURN]);
    assert.equal(await pick(['ok\x1b[2Jname'], term as never), 'ok\x1b[2Jname');
    const shown = term.written.join('');
    assert.ok(shown.includes('ok[2Jname'), shown);
    assert.ok(!shown.includes('\x1b[2J'), 'no control character reaches the terminal');
  });

  test('a stored value that is not a login stops before any request', async () => {
    const w = world({ login: 'not a login' });
    await assert.rejects(run(w, 'bridges'), /claude-login/);
    assert.equal(w.fetches.length, 0);
  });

  test('a list claude.ai refuses, or one not in its shape, stops the script', async () => {
    const refused = world();
    refused.io.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) }) as never;
    await assert.rejects(run(refused, 'bridges'), /401/);
    const odd = world({ list: { items: [] } });
    await assert.rejects(run(odd, 'bridges'), /environment list/);
  });

  test('bridges and add with no environment parse; bridges takes nothing else', () => {
    assert.deepEqual(parseArgs(['bridges', '--profile', 'admin']), { command: 'bridges', profile: 'admin' });
    assert.deepEqual(parseArgs(['add', 'acme/factory', '~mac']), { command: 'add', repo: 'acme/factory', alias: 'mac' });
    assert.throws(() => parseArgs(['bridges', 'acme/factory']));
  });
});
