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

/** Answers each read, and at a write notes the file it was given, then runs `$ON_PUT`. */
const AWS = `#!/bin/sh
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
echo '{"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":1,"scopes":["user:sessions:claude_code"]}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
`;

/** Runs a script with `onPut` as what the fake aws does once it has the file. */
const runScript = (script: string, onPut: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'stoppable-'));
  try {
    const at = (name: string) => join(dir, name);
    for (const name of ['bin', 'tmp', 'home']) mkdirSync(at(name));
    writeFileSync(join(at('bin'), 'aws'), AWS, { mode: 0o755 });
    writeFileSync(join(at('bin'), 'claude'), CLAUDE, { mode: 0o755 });
    const done = spawnSync(process.execPath, [fileURLToPath(new URL(`../../scripts/${script}.mjs`, import.meta.url)), ...SCRIPTS[script]!], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { PATH: `${at('bin')}:${process.env.PATH}`, TMPDIR: at('tmp'), HOME: at('home'), SEEN: at('seen'), ON_PUT: onPut },
    });
    const seen = existsSync(at('seen')) ? readFileSync(at('seen'), 'utf8').trim().split('\n') : [];
    const files = [at('tmp'), at('home')].flatMap((under) => readdirSync(under, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile()).map((entry) => entry.name);
    return { status: done.status, stderr: done.stderr, seen, left: [...files, ...seen.filter((path) => existsSync(path))] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

for (const script of Object.keys(SCRIPTS)) {
  describe(`scripts/${script}.mjs, stopped while aws writes`, () => {
    test('a run nothing stops passes, and leaves no file', () => {
      const done = runScript(script, 'exit 0');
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
        test(`SIG${signal} to ${who} leaves no file, and the run exits 1`, () => {
          const done = runScript(script, onPut);
          assert.notEqual(done.seen.length, 0, `aws was given a file: ${done.stderr}`);
          assert.deepEqual(done.left, []);
          assert.equal(done.status, 1, done.stderr);
          assert.match(done.stderr, new RegExp(`Stopped by SIG${signal}`));
        });
      }
    }
  });
}
