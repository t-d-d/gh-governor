#!/usr/bin/env node
/**
 * Save one of governor's secrets into its SecureString parameter in
 * Parameter Store (scripts/lib/parameter-store.mjs). No stack creates the
 * parameters, so the operator runs this once per value before the first
 * deploy; the claude.ai login has its own script,
 * scripts/mint-claude-login.mjs.
 *
 *   node scripts/save-secret.mjs github-app --app-id <id> --file <app.pem> [--profile <aws profile>]
 *   node scripts/save-secret.mjs session-log-writer --file <writer.txt> [--profile <aws profile>]
 *   node scripts/save-secret.mjs webhook-secret [--profile <aws profile>]
 *   node scripts/save-secret.mjs hook-secret [--profile <aws profile>]
 *
 * The App key and the drop-box writer are read from a file, and a second run
 * replaces the value, which is how one is rotated. The webhook key and the
 * hook secret take no file: the script makes each, 48 random characters, and
 * never shows it. Those two are written only where no parameter exists, so
 * a second run changes nothing and says so. A new hook secret would break
 * every hook's key, so rotating one is a step by hand (docs/hooks.md).
 *
 * The value is handed to the aws CLI as a file, so it never sits in an
 * argument list or the shell's history. The file the CLI reads is removed
 * whether the write succeeded or not. Node built-ins only.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs as nodeParseArgs } from 'node:util';
import { isCliEntry } from './lib/cli-entry.mjs';
import { PARAMETERS, putArgv } from './lib/parameter-store.mjs';
import { holdSignals, runStoppable } from './lib/stoppable.mjs';

/** Each parameter this script writes, by the name it is given on the command line. */
export const SECRETS = Object.freeze({
  'github-app': PARAMETERS['github-app'],
  'session-log-writer': PARAMETERS['session-log-writer'],
  'webhook-secret': PARAMETERS['webhook-secret'],
  'hook-secret': PARAMETERS['hook-secret'],
});

/** The two the script makes itself, and never replaces. */
const GENERATED = new Set(['webhook-secret', 'hook-secret']);

/** What the aws CLI's stderr holds when a write without `--overwrite` finds the parameter. */
const EXISTS = /ParameterAlreadyExists/;

/** @typedef {{ kind: keyof typeof SECRETS, file?: string, appId?: string, profile?: string }} Args */

/**
 * @param {string[]} argv
 * @returns {Args}
 */
export const parseArgs = (argv) => {
  const { values, positionals } = nodeParseArgs({
    args: argv,
    allowPositionals: true,
    options: { file: { type: 'string' }, 'app-id': { type: 'string' }, profile: { type: 'string' } },
  });
  const [name] = positionals;
  if (name === undefined || !Object.hasOwn(SECRETS, name)) throw new Error(`name the secret: ${Object.keys(SECRETS).join(', ')}`);
  const kind = /** @type {keyof typeof SECRETS} */ (name);
  if (GENERATED.has(kind)) {
    if (values.file !== undefined || values['app-id'] !== undefined) throw new Error(`${kind} takes no --file or --app-id: the script makes the value`);
    return { kind, ...(values.profile ? { profile: values.profile } : {}) };
  }
  if (!values.file) throw new Error('--file names the file holding the value');
  if (kind === 'github-app' && !/^[1-9][0-9]*$/.test(values['app-id'] ?? '')) throw new Error('--app-id is the App\'s numeric ID');
  return {
    kind,
    file: values.file,
    ...(kind === 'github-app' ? { appId: values['app-id'] } : {}),
    ...(values.profile ? { profile: values.profile } : {}),
  };
};

/**
 * @typedef {object} Io
 * @property {(path: string) => string} readFile
 * @property {(text: string) => string} writeTemp - Writes `text` to a file only this user reads, and returns its path.
 * @property {(path: string) => void} remove
 * @property {(bytes: number) => Buffer} random
 * @property {(argv: string[], profile: string | undefined) => { status: number | null, stderr?: unknown }} aws
 * @property {(line: string) => void} log
 */

/**
 * The parameter's text as its readers take it.
 *
 * @param {Args} args
 * @param {Io} io
 */
const secretString = (args, io) => {
  // 36 random bytes are 48 characters of letters, digits, `-` and `_`.
  if (GENERATED.has(args.kind)) return io.random(36).toString('base64url');
  const file = /** @type {string} */ (args.file);
  const text = io.readFile(file);
  if (args.kind === 'github-app') {
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) throw new Error(`${file} is not a PEM private key`);
    return JSON.stringify({ appId: args.appId, privateKey: text });
  }
  const writer = text.trim();
  if (!writer) throw new Error(`${file} is empty`);
  // The turn reads any other shape as no writer and ships nothing
  // (dispatch/real-deps.mjs, `transcript`).
  if (!/^[0-9a-f]{32,}$/.test(writer)) throw new Error(`${file} is not a drop-box writer: it holds 32 or more lowercase hex digits`);
  return writer;
};

/**
 * @param {Args} args
 * @param {Io} io
 */
export const saveSecret = (args, io) => {
  const name = SECRETS[args.kind];
  const made = GENERATED.has(args.kind);
  const file = io.writeTemp(secretString(args, io));
  try {
    const exit = io.aws(putArgv(name, file, { overwrite: !made }), args.profile);
    if (exit.status !== 0) {
      const stderr = String(exit.stderr ?? '').trim();
      if (made && EXISTS.test(stderr)) {
        io.log(`${name} already holds a value, which was left as it is.`);
        return;
      }
      throw new Error(`aws ssm put-parameter ${name} failed: ${stderr}`);
    }
  } finally {
    io.remove(file);
  }
  io.log(made ? `Made ${args.kind} and saved it into ${name}.` : `Saved ${args.kind} into ${name}.`);
};

if (isCliEntry(import.meta.url, process.argv[1])) {
  await runStoppable(() => {
    saveSecret(parseArgs(process.argv.slice(2)), {
      readFile: (path) => readFileSync(path, 'utf8'),
      writeTemp: (text) => {
        holdSignals();
        const path = join(mkdtempSync(join(tmpdir(), 'governor-secret-')), 'value');
        writeFileSync(path, text, { mode: 0o600 });
        return path;
      },
      remove: (path) => rmSync(join(path, '..'), { recursive: true, force: true }),
      random: (bytes) => randomBytes(bytes),
      aws: (argv, profile) => spawnSync('aws', [...argv, ...(profile ? ['--profile', profile] : [])], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] }),
      log: console.log,
    });
  });
}
