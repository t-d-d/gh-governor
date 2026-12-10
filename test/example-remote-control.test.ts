/**
 * The example files that keep a machine's Remote Control server running
 * (examples/remote-control/), and the docs section that sets them up
 * (docs/serving-from-a-machine.md). Each file runs the server in the clone
 * kept for governor, restarts it when it exits and writes its output to a log
 * file. Neither passes `--no-create-session-in-dir`, which would give the
 * folder a new environment name on every start, and neither names a
 * machine, an environment or a session.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const path = (relative: string) => fileURLToPath(new URL(relative, root));
const read = (relative: string) => readFileSync(path(relative), 'utf8');

const PLIST = 'examples/remote-control/local.governor.remote-control.plist';
const UNIT = 'examples/remote-control/governor-remote-control.service';
const DOC = 'docs/serving-from-a-machine.md';

/** The plist parsed by python3's plistlib, which refuses a malformed file. */
const plist = (): Record<string, unknown> =>
  JSON.parse(
    execFileSync('python3', ['-I', '-c', 'import json, plistlib, sys; print(json.dumps(plistlib.load(open(sys.argv[1], "rb"))))', path(PLIST)], {
      encoding: 'utf8',
    }),
  ) as Record<string, unknown>;

/** A systemd unit's `Key=value` lines, by section. */
const unit = (): Record<string, Record<string, string>> => {
  const sections: Record<string, Record<string, string>> = {};
  let current = '';
  for (const raw of read(UNIT).split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const header = /^\[(\w+)\]$/.exec(line);
    if (header) {
      current = header[1] ?? '';
      sections[current] = {};
      continue;
    }
    const at = line.indexOf('=');
    assert.ok(current !== '' && at > 0, `a key in a section: ${line}`);
    (sections[current] as Record<string, string>)[line.slice(0, at)] = line.slice(at + 1);
  }
  return sections;
};

/** The docs section that installs the files. */
const section = (): string => {
  const doc = read(DOC);
  const at = doc.indexOf('## Keep the server running');
  assert.ok(at >= 0, 'the page has a "Keep the server running" section');
  return doc.slice(at).split('\n## ')[0] ?? '';
};

describe('examples/remote-control/', () => {
  test('the LaunchAgent runs the server in the clone, keeps it alive and logs to a file', () => {
    const agent = plist();
    const args = agent.ProgramArguments as string[];
    assert.match(args[0] ?? '', /\/claude$/, 'runs the claude CLI');
    assert.deepEqual(args.slice(1), ['remote-control', '--spawn', 'worktree']);
    assert.equal(typeof agent.WorkingDirectory, 'string', 'runs in the clone');
    assert.equal(agent.RunAtLoad, true, 'starts when loaded at login');
    assert.equal(agent.KeepAlive, true, 'restarts when it exits');
    assert.match(String(agent.StandardOutPath), /\.log$/);
    assert.match(String(agent.StandardErrorPath), /\.log$/);
  });

  test('the systemd user unit runs the server in the clone, restarts it and logs to a file', () => {
    const { Service: service = {}, Install: install = {} } = unit();
    assert.match(service.ExecStart ?? '', /\/claude remote-control --spawn worktree$/);
    assert.ok(service.WorkingDirectory, 'runs in the clone');
    assert.equal(service.Restart, 'always');
    assert.match(service.StandardOutput ?? '', /^append:.*\.log$/);
    assert.match(service.StandardError ?? '', /^append:.*\.log$/);
    assert.equal(install.WantedBy, 'default.target', 'a user unit, started with the user manager');
  });

  test('neither file passes --no-create-session-in-dir or names a machine, environment or session', () => {
    for (const file of [PLIST, UNIT]) {
      const text = read(file);
      assert.ok(!text.includes('--no-create-session-in-dir'), `${file} keeps the folder's environment name`);
      assert.ok(!/\b(env|session)_\w/.test(text), `${file} holds no environment or session id`);
      assert.ok(!/[\w.-]+:[\w.-]+:[0-9a-f]{4}\b/.test(text), `${file} names no environment`);
    }
  });
});

describe('docs/serving-from-a-machine.md: keep the server running', () => {
  test('links both example files, and each link points at a file that exists', () => {
    const text = section();
    for (const file of [PLIST, UNIT]) {
      const href = `../${file}`;
      assert.ok(text.includes(`](${href})`), `links ${file}`);
      assert.ok(existsSync(new URL(href, new URL(DOC, root))), href);
    }
  });

  test('gives the one-time setup in order: start by hand, archive, map the alias, install', () => {
    const steps = section()
      .split('\n')
      .filter((line) => /^\d+\. /.test(line));
    const order = [/start the server by hand/i, /archive the folder's own session/i, /map the alias/i, /install the file/i];
    assert.equal(steps.length, order.length, 'four numbered steps');
    order.forEach((pattern, at) => assert.match(steps[at] ?? '', pattern));
  });

  test('says the LaunchAgent starts at login and the systemd unit needs lingering to start at boot', () => {
    const text = section();
    assert.match(text, /LaunchAgent[^.]*starts at login/);
    assert.match(text, /not a LaunchDaemon/);
    assert.ok(text.includes('loginctl enable-linger'), 'names loginctl enable-linger');
  });
});
