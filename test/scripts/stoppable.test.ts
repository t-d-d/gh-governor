/**
 * The scripts that hand the aws CLI a value in a file (scripts/lib/stoppable.mjs):
 * a run stopped by a signal while aws writes leaves no file behind and fails.
 * Each script runs as a process of its own, with aws and claude faked on its
 * PATH and a temporary folder and home of its own.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Each script, with arguments that make it write a parameter. */
const SCRIPTS: Record<string, string[]> = {
  'hook-key': ['--repo', 'acme/factory', '--hook', 'operator-prod', '--version', '1', '--parameter-store', '/acme/governor', '--target-profile', 'acme'],
  'save-secret': ['webhook-secret'],
  'move-secrets': [],
  'mint-claude-login': [],
  'environment-alias': ['add', 'acme/factory', 'laptop', 'acme-laptop'],
};

/** Runs `$ON_READ` at each read and answers it, and at a write notes the file it was given, then runs `$ON_PUT`. */
const AWS = `#!/bin/sh
case "$*" in *put-parameter*) ;; *) eval "$ON_READ" ;; esac
case "$*" in
  cloudformation*) echo '["https://abc123.lambda-url.us-east-1.on.aws/"]' ;;
  sts*) echo 123456789012 ;;
  secretsmanager*) echo '"a-secret"' ;;
  *get-parameter*environment-aliases*) echo '{}' ;;
  *get-parameter*) echo a-secret ;;
  *put-parameter*)
    for arg; do case "$arg" in file://*) test -s "\${arg#file://}" && echo "\${arg#file://}" >> "$SEEN" ;; esac; done
    eval "$ON_PUT" ;;
esac
`;

const CLAUDE = `#!/bin/sh
echo sign-in >> "$SIGN_INS"
echo '{"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":1,"scopes":["user:sessions:claude_code"]}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
eval "$ON_SIGN_IN"
`;

/** The macOS keychain, which holds nothing and may wait on a prompt: the script is stopped meanwhile. */
const SECURITY = `#!/bin/sh
case "$1" in find-*) kill -TERM $PPID; sleep 0.1; exit 1 ;; esac
`;

/**
 * Runs a script with `onPut` as what the fake aws does once it has the file,
 * `onSignIn` as what the fake claude does once it has written the login, and
 * `onRead` as what the fake aws does before it answers a read. `preload` is
 * JavaScript, with no space in it, that runs in the script's process first.
 */
const runScript = (script: string, { onPut = 'exit 0', onSignIn = '', onRead = '', preload = '' } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'stoppable-'));
  try {
    const at = (name: string) => join(dir, name);
    for (const name of ['bin', 'tmp', 'home']) mkdirSync(at(name));
    writeFileSync(join(at('bin'), 'aws'), AWS, { mode: 0o755 });
    writeFileSync(join(at('bin'), 'claude'), CLAUDE, { mode: 0o755 });
    writeFileSync(join(at('bin'), 'security'), SECURITY, { mode: 0o755 });
    const done = spawnSync(process.execPath, [fileURLToPath(new URL(`../../scripts/${script}.mjs`, import.meta.url)), ...SCRIPTS[script]!], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { PATH: `${at('bin')}:${process.env.PATH}`, TMPDIR: at('tmp'), HOME: at('home'), SEEN: at('seen'), ON_PUT: onPut, ON_SIGN_IN: onSignIn, ON_READ: onRead, SIGN_INS: at('sign-ins'), ...(preload ? { NODE_OPTIONS: `--import=data:text/javascript,${preload}` } : {}) },
    });
    const seen = existsSync(at('seen')) ? readFileSync(at('seen'), 'utf8').trim().split('\n') : [];
    const files = [at('tmp'), at('home')].flatMap((under) => readdirSync(under, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile()).map((entry) => entry.name);
    return { status: done.status, signal: done.signal, stderr: done.stderr, seen, signedIn: existsSync(at('sign-ins')), left: [...files, ...seen.filter((path) => existsSync(path))] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Signals the script alone, a moment after the fake that runs this has gone on or ended. */
const late = (signal: string) => `(sleep 0.02; kill -${signal} $PPID) </dev/null >/dev/null 2>&1 &`;

for (const script of Object.keys(SCRIPTS)) {
  describe(`scripts/${script}.mjs, stopped while aws writes`, () => {
    test('a run nothing stops passes, and leaves no file', () => {
      const done = runScript(script);
      assert.equal(done.status, 0, done.stderr);
      assert.notEqual(done.seen.length, 0, 'aws was given a file');
      assert.deepEqual(done.left, []);
    });

    for (const signal of ['INT', 'TERM', 'HUP']) {
      // A key press in the terminal reaches aws too; `kill` reaches the script alone.
      for (const [who, onPut] of [
        ['the script and aws', `kill -${signal} $PPID; trap - ${signal}; kill -${signal} $$`],
        ['the script alone', `kill -${signal} $PPID; sleep 0.1`],
      ] as const) {
        test(`SIG${signal} to ${who} leaves no file, and the run ends by that signal`, () => {
          const done = runScript(script, { onPut });
          assert.notEqual(done.seen.length, 0, `aws was given a file: ${done.stderr}`);
          assert.deepEqual(done.left, []);
          // Ended by the signal, not by an exit code, so a shell loop stops too.
          assert.equal(done.signal, `SIG${signal}`, done.stderr);
          assert.match(done.stderr, new RegExp(`Stopped by SIG${signal}`));
        });
      }
    }

    // The kernel may hand the script's signal to a thread of node's that runs after aws has ended.
    test('a signal the script sees only after aws has ended by it still ends the run, and leaves no file', () => {
      const done = runScript(script, { onPut: `${late('TERM')} trap - TERM; kill -TERM $$` });
      assert.notEqual(done.seen.length, 0, `aws was given a file: ${done.stderr}`);
      assert.deepEqual(done.left, []);
      assert.equal(done.signal, 'SIGTERM', done.stderr);
      assert.match(done.stderr, /Stopped by SIGTERM/);
    });
  });
}

describe('scripts/lib/stoppable.mjs', () => {
  test('move-secrets copies no further secret after a signal to it alone', () => {
    const done = runScript('move-secrets', { onPut: 'kill -TERM $PPID; sleep 0.1' });
    assert.equal(done.seen.length, 1, done.seen.join('\n'));
  });

  test('mint-claude-login stores nothing after a signal to it alone during the sign-in, and removes the login', () => {
    const done = runScript('mint-claude-login', { onSignIn: 'kill -TERM $PPID; sleep 0.1' });
    assert.deepEqual(done.seen, []);
    assert.deepEqual(done.left, []);
    assert.equal(done.signal, 'SIGTERM', done.stderr);
  });

  test('mint-claude-login stores nothing after a signal it sees only once the sign-in has ended', () => {
    const done = runScript('mint-claude-login', { onSignIn: late('TERM') });
    assert.deepEqual(done.seen, []);
    assert.deepEqual(done.left, []);
    assert.equal(done.signal, 'SIGTERM', done.stderr);
  });

  test('move-secrets copies no further secret after a signal it sees only once aws has ended', () => {
    const done = runScript('move-secrets', { onPut: late('TERM') });
    assert.equal(done.seen.length, 1, done.seen.join('\n'));
    assert.equal(done.signal, 'SIGTERM', done.stderr);
  });

  test('mint-claude-login on a Mac stores nothing after a signal to it alone at the keychain\'s prompt', () => {
    const done = runScript('mint-claude-login', { preload: "Object.defineProperty(process,'platform',{value:'darwin'})" });
    assert.equal(done.signedIn, true);
    assert.deepEqual(done.seen, []);
    assert.deepEqual(done.left, []);
    assert.equal(done.signal, 'SIGTERM', done.stderr);
  });

  // As a container's first process, which the kernel lets ignore its own signal.
  test('a stopped run exits 1 where the signal cannot end it', () => {
    const done = runScript('save-secret', { onPut: 'kill -TERM $PPID; exit 1', preload: 'process.kill=()=>true' });
    assert.equal(done.signal, null);
    assert.equal(done.status, 1);
  });

  for (const script of ['hook-key', 'move-secrets', 'mint-claude-login', 'environment-alias']) {
    test(`a signal to ${script} alone while aws reads stops it there, with nothing written and no sign-in`, () => {
      const done = runScript(script, { onRead: 'kill -TERM $PPID; sleep 0.1' });
      assert.deepEqual(done.seen, []);
      assert.equal(done.signedIn, false);
      assert.equal(done.signal, 'SIGTERM', done.stderr);
    });
  }

  test('hook-key stopped at its second write still says the first was made', () => {
    const done = runScript('hook-key', { onPut: 'case "$*" in *hook-url*) kill -INT $PPID; kill -INT $$ ;; esac' });
    assert.equal(done.seen.length, 2);
    assert.match(done.stderr, /now holds \/acme\/governor\/hook-key, but writing \/acme\/governor\/hook-url failed[^]*Stopped by SIGINT/);
  });

  // environment-alias's picker resumes its run from the terminal's input.
  test('a signal is not lost where the run went on from an input event', () => {
    const lib = new URL('../../scripts/lib/stoppable.mjs', import.meta.url).href;
    const done = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { spawnSync } from 'node:child_process';
      import { holdSignals, runStoppable } from ${JSON.stringify(lib)};
      await runStoppable(async () => {
        await new Promise((resolve) => { process.stdin.once('data', () => { process.stdin.pause(); resolve(); }); });
        holdSignals();
        spawnSync('sh', ['-c', 'kill -TERM $PPID; sleep 0.1']);
      });
    `], { encoding: 'utf8', input: 'x', timeout: 30_000 });
    assert.equal(done.signal, 'SIGTERM', done.stderr);
  });

  test('a run that throws exits 1 with its message alone', () => {
    const done = spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/save-secret.mjs', import.meta.url)), 'nothing'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(done.status, 1);
    assert.doesNotMatch(done.stderr, /Stopped by|\n\s+at /);
  });
});
