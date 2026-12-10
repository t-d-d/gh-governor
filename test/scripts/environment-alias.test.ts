/**
 * The operator's script for the environment aliases parameter
 * (scripts/environment-alias.mjs): it reads the map, changes one alias and
 * writes the map back, so the parameter is the only record of it. The aws
 * CLI is faked as a store of one parameter.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { environmentAlias, parseArgs } from '../../scripts/environment-alias.mjs';
import type { MapArgs } from '../../scripts/environment-alias.mjs';

const NAME = '/governor/environment-aliases';
const NOT_FOUND = 'An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter /governor/environment-aliases not found.';

/** A store holding the parameter's text, or none. `getFails` answers the read with that error instead. */
const store = (held: string | null, { getFails }: { getFails?: string } = {}) => {
  let value = held;
  const files = new Map<string, string>();
  const puts: string[][] = [];
  const removed: string[] = [];
  const lines: string[] = [];
  const profiles: Array<string | undefined> = [];
  return {
    get value() { return value; },
    puts,
    removed,
    lines,
    profiles,
    io: {
      aws: (argv: string[], profile: string | undefined) => {
        profiles.push(profile);
        assert.equal(argv[argv.indexOf('--name') + 1], NAME);
        if (argv[1] === 'get-parameter') {
          if (getFails) return { status: 254, stdout: '', stderr: getFails };
          return value === null ? { status: 254, stdout: '', stderr: NOT_FOUND } : { status: 0, stdout: `${value}\n`, stderr: '' };
        }
        assert.equal(argv[1], 'put-parameter');
        puts.push(argv);
        const file = argv[argv.indexOf('--value') + 1]!.replace(/^file:\/\//, '');
        value = files.get(file) ?? '';
        return { status: 0, stdout: '', stderr: '' };
      },
      writeTemp: (text: string) => { const path = `/tmp/aliases-${files.size}.json`; files.set(path, text); return path; },
      remove: (path: string) => { removed.push(path); },
      log: (line: string) => { lines.push(line); },
    },
  };
};

const run = (s: ReturnType<typeof store>, ...argv: string[]) => environmentAlias(parseArgs(argv) as MapArgs, s.io);
const mapOf = (s: ReturnType<typeof store>) => JSON.parse(String(s.value));

describe('environment-alias', () => {
  test('add starts the map where there is no parameter, and writes it as a String, replacing the one before', () => {
    const s = store(null);
    run(s, 'add', 't-d-d/a', 'mac', 'my-mac:a:0f0f', '--profile', 'admin');
    assert.deepEqual(mapOf(s), { 't-d-d/a': { mac: 'my-mac:a:0f0f' } });
    const put = s.puts[0]!;
    assert.equal(put[put.indexOf('--type') + 1], 'String');
    assert.ok(!put.includes('SecureString'));
    assert.ok(put.includes('--overwrite'));
    assert.deepEqual(s.removed, ['/tmp/aliases-0.json'], 'the value file is removed');
    assert.ok(s.profiles.every((p) => p === 'admin'));
  });

  test('add then remove leaves the map as it was', () => {
    const before = { 'acme/factory': { mac: 'acme-mac:factory:1a1a' } };
    const s = store(JSON.stringify(before));
    run(s, 'add', 't-d-d/a', 'mac', 'my-mac:a:0f0f');
    assert.deepEqual(mapOf(s), { ...before, 't-d-d/a': { mac: 'my-mac:a:0f0f' } });
    run(s, 'remove', 't-d-d/a', 'mac');
    assert.deepEqual(mapOf(s), before);
  });

  test('add replaces an alias the repo already maps, and keeps its others', () => {
    const s = store(JSON.stringify({ 't-d-d/a': { mac: 'old', cloud: 'askme' } }));
    run(s, 'add', 't-d-d/a', 'mac', 'new');
    assert.deepEqual(mapOf(s), { 't-d-d/a': { mac: 'new', cloud: 'askme' } });
  });

  test('removing a repo\'s last alias drops its key', () => {
    const s = store(JSON.stringify({ 't-d-d/a': { mac: 'my-mac' }, 't-d-d/b': { mac: 'b-mac' } }));
    run(s, 'remove', 't-d-d/a', 'mac');
    assert.deepEqual(mapOf(s), { 't-d-d/b': { mac: 'b-mac' } });
  });

  test('an alias may be given as the file gives it, with its ~', () => {
    const s = store(null);
    run(s, 'add', 't-d-d/a', '~mac', 'my-mac');
    assert.deepEqual(mapOf(s), { 't-d-d/a': { mac: 'my-mac' } });
  });

  test('removing an alias the map does not hold says so and writes nothing', () => {
    const s = store(JSON.stringify({ 't-d-d/a': { cloud: 'askme' } }));
    run(s, 'remove', 't-d-d/a', 'mac');
    assert.equal(s.puts.length, 0);
    assert.match(s.lines.join('\n'), /t-d-d\/a has no alias "mac"/);
    const none = store(null);
    run(none, 'remove', 't-d-d/a', 'mac');
    assert.equal(none.puts.length, 0);
  });

  test('list prints each alias and what it maps to', () => {
    const s = store(JSON.stringify({ 't-d-d/a': { mac: 'my-mac:a:0f0f' } }));
    run(s, 'list');
    assert.equal(s.puts.length, 0);
    assert.match(s.lines.join('\n'), /t-d-d\/a\s+~mac\s+my-mac:a:0f0f/);
  });

  test('a malformed alias, repo or environment is refused before anything is read', () => {
    for (const argv of [
      ['add', 't-d-d/a', 'ma c', 'my-mac'],
      ['add', 't-d-d/a', '~', 'my-mac'],
      ['add', 't-d-d/a', 'mac!', 'my-mac'],
      ['add', 'not-a-repo', 'mac', 'my-mac'],
      ['add', 't-d-d/a', 'mac', ' '],
      ['add', 't-d-d/a', 'mac', '~other'],
      ['remove', 't-d-d/a'],
      ['rename', 't-d-d/a', 'mac'],
      [],
    ]) {
      assert.throws(() => parseArgs(argv), Error, argv.join(' '));
    }
  });

  test('a map not in the parameter\'s shape is refused, and nothing is written', () => {
    for (const held of ['not json', '["t-d-d/a"]', JSON.stringify({ 't-d-d/a': { mac: 5 } })]) {
      const s = store(held);
      assert.throws(() => run(s, 'add', 't-d-d/a', 'mac', 'my-mac'), /environment-aliases/, held);
      assert.equal(s.puts.length, 0, held);
    }
  });

  test('a read that fails for any reason but a missing parameter is refused, and nothing is written', () => {
    const s = store(null, { getFails: 'An error occurred (AccessDeniedException) when calling the GetParameter operation' });
    assert.throws(() => run(s, 'add', 't-d-d/a', 'mac', 'my-mac'), /AccessDenied/);
    assert.equal(s.puts.length, 0);
  });
});
