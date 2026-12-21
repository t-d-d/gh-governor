#!/usr/bin/env node
/**
 * Copy governor's five secrets out of Secrets Manager and into their
 * SecureString parameters (scripts/lib/parameter-store.mjs). An install made
 * while governor kept them in Secrets Manager runs this once, from a
 * checkout of commit 0726460, before deploying that commit, the first that
 * reads Parameter Store. Only once that deploy is green does it deploy the
 * current version, whose stack no longer keeps the webhook key and the hook
 * secret for a rollback (docs/self-hosting.md). A new install has nothing
 * to move.
 *
 *   node scripts/move-secrets.mjs [--profile <aws profile>] [--login-again]
 *
 * Each value is copied as it stands. A parameter that already holds a value
 * is left alone: a new hook secret would break every hook's key, and a new
 * webhook key every delivery.
 *
 * The login is the one value that goes stale. Until the deploy, the task
 * still refreshes the login in Secrets Manager, and a refresh ends the login
 * before it. So just before that deploy, run the script with
 * `--login-again`, which copies the login over the parameter's. Never run
 * that after the deploy: the task then refreshes the parameter, and the
 * secret holds a dead login.
 *
 * A secret that does not exist, or that still holds the placeholder its
 * stack made it with, is skipped. The script shows no value: each one goes
 * from the aws CLI's output to a file only this user may read, and from that
 * file to the CLI's write, and the file is removed. It deletes nothing. The
 * current version's deploy removes the webhook key and the hook secret, and
 * the other three keep their charge until the operator deletes them, once
 * governor runs from the parameters. Node built-ins only.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs as nodeParseArgs } from 'node:util';
import { isCliEntry } from './lib/cli-entry.mjs';
import { PARAMETERS, putArgv } from './lib/parameter-store.mjs';
import { holdSignals, runStoppable, stopPoint } from './lib/stoppable.mjs';

/** The one value `--login-again` copies over its parameter's. */
const LOGIN = 'claude-login';

/** @typedef {{ profile?: string, loginAgain: boolean }} Args */

/**
 * @param {string[]} argv
 * @returns {Args}
 */
export const parseArgs = (argv) => {
  const { values } = nodeParseArgs({ args: argv, options: { profile: { type: 'string' }, 'login-again': { type: 'boolean' } } });
  return { ...(values.profile ? { profile: values.profile } : {}), loginAgain: values['login-again'] === true };
};

/**
 * @typedef {{ status: number | null, stdout?: unknown, stderr?: unknown }} Exit
 * @typedef {object} Io
 * @property {(argv: string[], profile: string | undefined) => Exit} aws
 * @property {(text: string) => string} writeTemp - Writes `text` to a file only this user reads, and returns its path.
 * @property {(path: string) => void} remove
 * @property {(line: string) => void} log
 */

/**
 * Whether a secret still holds what its stack made it with, which nothing
 * read as a value.
 *
 * @param {string} text
 */
const isPlaceholder = (text) => {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && Object.keys(value).join() === 'placeholder';
  } catch {
    return false;
  }
};

/**
 * @param {Args} args
 * @param {Io} io
 */
export const moveSecrets = async (args, io) => {
  for (const [kind, name] of Object.entries(PARAMETERS)) {
    const secretId = `governor/${kind}`;
    // JSON output, so the value is read back exactly: text output ends it
    // with a newline that a key must not gain.
    const read = io.aws(['secretsmanager', 'get-secret-value', '--secret-id', secretId, '--query', 'SecretString', '--output', 'json'], args.profile);
    if (read.status !== 0) {
      const stderr = String(read.stderr ?? '').trim();
      if (/ResourceNotFoundException/.test(stderr)) {
        io.log(`Secrets Manager holds no ${secretId}, so there is nothing to copy to ${name}.`);
        continue;
      }
      throw new Error(`aws secretsmanager get-secret-value ${secretId} failed: ${stderr}`);
    }
    const value = /** @type {unknown} */ (JSON.parse(String(read.stdout ?? '')));
    if (typeof value !== 'string' || value === '') throw new Error(`${secretId} holds no text`);
    if (isPlaceholder(value)) {
      io.log(`${secretId} holds only the placeholder its stack made, so nothing was copied to ${name}.`);
      continue;
    }
    await stopPoint();
    const file = io.writeTemp(value);
    try {
      const put = io.aws(putArgv(name, file, { overwrite: kind === LOGIN && args.loginAgain }), args.profile);
      if (put.status !== 0) {
        const stderr = String(put.stderr ?? '').trim();
        if (!/ParameterAlreadyExists/.test(stderr)) throw new Error(`aws ssm put-parameter ${name} failed: ${stderr}`);
        io.log(`${name} already holds a value, which was left as it is.`);
        if (kind === LOGIN) io.log('To copy the login again, run this with --login-again just before the deploy that moves governor to Parameter Store, and never after it.');
        continue;
      }
    } finally {
      io.remove(file);
    }
    io.log(`Copied ${secretId} to ${name}.`);
  }
};

if (isCliEntry(import.meta.url, process.argv[1])) {
  await runStoppable(() => moveSecrets(parseArgs(process.argv.slice(2)), {
    aws: (argv, profile) => spawnSync('aws', [...argv, ...(profile ? ['--profile', profile] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    writeTemp: (text) => {
      holdSignals();
      const path = join(mkdtempSync(join(tmpdir(), 'governor-secret-')), 'value');
      writeFileSync(path, text, { mode: 0o600 });
      return path;
    },
    remove: (path) => rmSync(join(path, '..'), { recursive: true, force: true }),
    log: console.log,
  }));
}
