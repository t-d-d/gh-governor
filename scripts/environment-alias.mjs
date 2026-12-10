#!/usr/bin/env node
/**
 * Change the operator's environment aliases, the String parameter
 * /governor/environment-aliases (scripts/lib/environment-aliases.mjs), one
 * alias at a time. The parameter is the only record: each change reads the
 * map, changes one alias and writes the map back.
 *
 *   node scripts/environment-alias.mjs add <owner/name> <alias> [<environment>] [--profile <aws profile>]
 *   node scripts/environment-alias.mjs remove <owner/name> <alias> [--profile <aws profile>]
 *   node scripts/environment-alias.mjs list [--profile <aws profile>]
 *   node scripts/environment-alias.mjs bridges [--profile <aws profile>]
 *
 * `<alias>` is the name a repo's file gives after its `~`, and may be given
 * with the `~`. `<environment>` is a cloud environment's name as
 * `/remote-env` lists it, or its ID. Removing a repo's last alias drops the
 * repo. A malformed alias, repo or environment, or a map not in the
 * parameter's shape, is refused, and nothing is written.
 *
 * `bridges` lists the login's Remote Control bridges, each with the aliases
 * that map it, by name or ID, or `unmapped`. `add` with no environment, run
 * in a terminal, offers the unmapped bridges to pick with the arrow keys
 * and Return. Both read the list governor resolves names against
 * (scripts/lib/environment-aliases.mjs) under governor's own login, the
 * SecureString /governor/claude-login. The script uses that login's access
 * token as it is and never refreshes or writes it: the dispatcher owns the
 * login and stores it back after each refresh, so a refresh here would
 * leave the stored copy dead. An expired token stops the script before any
 * request.
 *
 * The value is handed to the aws CLI as a file, as scripts/save-secret.mjs
 * hands a secret, and the file is removed whether the write succeeded or
 * not. Node built-ins only.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs as nodeParseArgs } from 'node:util';
import { isCliEntry } from './lib/cli-entry.mjs';
import { ALIAS_NAME, BRIDGE_KIND, ENVIRONMENTS_API, ENVIRONMENT_ALIASES, REPO_NAME, aliasMapOf, environmentHeaders } from './lib/environment-aliases.mjs';
import { NOT_FOUND, PARAMETERS, getArgv } from './lib/parameter-store.mjs';
import { parseLogin, readStoredLogin } from './lib/claude-login.mjs';

/**
 * The commands that change or show the map alone.
 *
 * @typedef {{ profile?: string } & (
 *   { command: 'list' }
 *   | { command: 'add', repo: string, alias: string, environment: string }
 *   | { command: 'remove', repo: string, alias: string }
 * )} MapArgs
 *
 * Every command: the two that read the login's list besides.
 *
 * @typedef {MapArgs | { profile?: string } & (
 *   { command: 'bridges' }
 *   | { command: 'add', repo: string, alias: string, environment?: undefined }
 * )} Args
 */

const USAGE = 'add <owner/name> <alias> [<environment>], remove <owner/name> <alias>, list, or bridges';

/**
 * @param {string[]} argv
 * @returns {Args}
 */
export const parseArgs = (argv) => {
  const { values, positionals } = nodeParseArgs({ args: argv, allowPositionals: true, options: { profile: { type: 'string' } } });
  const profile = values.profile ? { profile: values.profile } : {};
  const [command, repo, given, environment, ...rest] = positionals;
  if ((command === 'list' || command === 'bridges') && positionals.length === 1) return { command, ...profile };
  if ((command !== 'add' && command !== 'remove') || rest.length > 0) throw new Error(`give ${USAGE}`);
  if (repo === undefined || !REPO_NAME.test(repo)) throw new Error(`${command} takes a repo's owner/name first: ${USAGE}`);
  const alias = given?.replace(/^~/, '');
  if (alias === undefined || !ALIAS_NAME.test(alias)) throw new Error('an alias is letters, digits, - or _, with or without its ~');
  if (command === 'remove') {
    if (environment !== undefined) throw new Error(`remove takes no environment: ${USAGE}`);
    return { command, repo, alias, ...profile };
  }
  if (environment === undefined) return { command, repo, alias, ...profile };
  if (environment.trim() === '' || environment.trim().startsWith('~')) throw new Error('add takes the environment\'s name as /remote-env lists it, or its ID, not another alias');
  return { command, repo, alias, environment: environment.trim(), ...profile };
};

/**
 * @typedef {object} Io
 * @property {(argv: string[], profile: string | undefined) => { status: number | null, stdout?: unknown, stderr?: unknown }} aws
 * @property {(text: string) => string} writeTemp - Writes `text` to a file only this user reads, and returns its path.
 * @property {(path: string) => void} remove
 * @property {(line: string) => void} log
 */

/**
 * @typedef {object} Terminal
 * @property {{ setRawMode: (on: boolean) => unknown, resume: () => unknown, pause: () => unknown, on: (event: 'data', listener: (chunk: Buffer | string) => void) => unknown, off: (event: 'data', listener: (chunk: Buffer | string) => void) => unknown }} input
 * @property {{ write: (text: string) => unknown, columns?: number | undefined }} output
 */

/**
 * @typedef {Io & {
 *   fetch: (url: string, init: { headers: Record<string, string>, signal?: AbortSignal }) => Promise<{ ok: boolean, status: number, json: () => Promise<unknown> }>,
 *   now: () => number,
 *   terminal: Terminal | null,
 * }} BridgeIo
 *   `terminal`: the operator's terminal, null where stdin or stdout is not one.
 */

/**
 * The map the parameter holds, empty where there is none. A read that fails
 * for any other reason, or a value not in the parameter's shape, throws.
 *
 * @param {Args} args
 * @param {Io} io
 * @returns {import('./lib/environment-aliases.mjs').AliasMap}
 */
const readMap = (args, io) => {
  const read = io.aws(getArgv(ENVIRONMENT_ALIASES), args.profile);
  if (read.status !== 0) {
    const stderr = String(read.stderr ?? '').trim();
    if (NOT_FOUND.test(stderr)) return {};
    throw new Error(`aws ssm get-parameter ${ENVIRONMENT_ALIASES} failed: ${stderr}`);
  }
  const map = aliasMapOf(String(read.stdout ?? ''));
  if ('fault' in map) throw new Error(`${map.fault}. Fix it with aws ssm put-parameter --overwrite, then run this again.`);
  return map.map;
};

/**
 * @param {import('./lib/environment-aliases.mjs').AliasMap} map
 * @param {Args} args
 * @param {Io} io
 */
const writeMap = (map, args, io) => {
  const file = io.writeTemp(`${JSON.stringify(map, null, 2)}\n`);
  try {
    const put = io.aws(['ssm', 'put-parameter', '--name', ENVIRONMENT_ALIASES, '--type', 'String', '--value', `file://${file}`, '--overwrite'], args.profile);
    if (put.status !== 0) throw new Error(`aws ssm put-parameter ${ENVIRONMENT_ALIASES} failed: ${String(put.stderr ?? '').trim()}`);
  } finally {
    io.remove(file);
  }
};

/**
 * @param {MapArgs} args
 * @param {Io} io
 */
export const environmentAlias = (args, io) => {
  const map = readMap(args, io);
  if (args.command === 'list') {
    const lines = Object.entries(map).flatMap(([repo, aliases]) => Object.entries(aliases).map(([alias, environment]) => `${repo}  ~${alias}  ${environment}`));
    io.log(lines.length === 0 ? `${ENVIRONMENT_ALIASES} maps no alias.` : lines.join('\n'));
    return;
  }
  // The key the map already holds for the repo, in whatever case it holds it.
  const key = Object.keys(map).find((k) => k.toLowerCase() === args.repo.toLowerCase()) ?? args.repo;
  const own = { ...map[key] };
  if (args.command === 'add') {
    writeMap({ ...map, [key]: { ...own, [args.alias]: args.environment } }, args, io);
    io.log(`${key}: ~${args.alias} now maps to ${args.environment}.`);
    return;
  }
  if (!Object.hasOwn(own, args.alias)) {
    io.log(`${key} has no alias "${args.alias}": nothing was written.`);
    return;
  }
  delete own[args.alias];
  const rest = Object.fromEntries(Object.entries(map).filter(([repo]) => repo !== key));
  writeMap(Object.keys(own).length === 0 ? rest : { ...rest, [key]: own }, args, io);
  io.log(`${key}: ~${args.alias} removed.`);
};

/** How long the list's read may take. */
const LIST_TIMEOUT_MS = 10_000;

/**
 * A token this close to its expiry is taken as expired, as the dispatcher
 * takes it (scripts/lib/session-signoff.mjs), so it never lapses mid-read.
 */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * The access token and organization of governor's stored login, read and
 * never written. A value that is not a login, or a token that has expired,
 * throws before any request.
 *
 * @param {Args} args
 * @param {BridgeIo} io
 */
const storedToken = (args, io) => {
  const name = PARAMETERS['claude-login'];
  const read = io.aws(getArgv(name), args.profile);
  if (read.status !== 0) throw new Error(`aws ssm get-parameter ${name} failed: ${String(read.stderr ?? '').trim()}`);
  const stored = readStoredLogin(String(read.stdout ?? '').trim());
  const parsed = parseLogin(stored.credentials);
  if (!parsed.ok) throw new Error(`${name} is not a login: ${parsed.reason}`);
  const { accessToken, expiresAt } = parsed.login.claudeAiOauth;
  if (typeof expiresAt === 'number' && expiresAt - EXPIRY_MARGIN_MS <= io.now()) {
    throw new Error(`the access token has expired in ${name}, or expires within a minute (${new Date(expiresAt).toISOString()}). This script never refreshes governor's login; its next turn that runs the CLI does. Run this again after that.`);
  }
  return { token: accessToken, organization: stored.account?.organizationUuid ?? null };
};

/**
 * The login's bridges, each by ID and name, in the order the list gives them.
 * `shared` marks a name the list holds more than once, bridge or not, which
 * governor refuses to resolve (dispatch/repo-config.mjs).
 *
 * @param {Args} args
 * @param {BridgeIo} io
 * @returns {Promise<Array<{ id: string, name: string, shared: boolean }>>}
 */
const loginBridges = async (args, io) => {
  const { token, organization } = storedToken(args, io);
  const response = await io.fetch(ENVIRONMENTS_API, { headers: environmentHeaders(token, organization), signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`GET /v1/environment_providers: ${response.status}`);
  const listed = /** @type {{ environments?: unknown }} */ (await response.json());
  const entries = listed && typeof listed === 'object' ? listed.environments : undefined;
  if (!Array.isArray(entries)) throw new Error('the login\'s environment list holds no `environments` array');
  const fields = entries.map((entry) => /** @type {Record<string, unknown>} */ (entry ?? {}));
  return fields.flatMap(({ environment_id: id, name, kind }) =>
    kind === BRIDGE_KIND && typeof id === 'string' && typeof name === 'string'
      ? [{ id, name, shared: fields.filter((other) => other.name === name).length > 1 }]
      : []);
};

/**
 * Each `owner/name ~alias` that maps the bridge, by its name or its ID.
 *
 * @param {import('./lib/environment-aliases.mjs').AliasMap} map
 * @param {{ id: string, name: string }} bridge
 */
const mappingsOf = (map, bridge) => Object.entries(map).flatMap(([repo, aliases]) =>
  Object.entries(aliases).filter(([, environment]) => environment === bridge.name || environment === bridge.id).map(([alias]) => `${repo} ~${alias}`));

/** The keys the picker reads, as a terminal in raw mode sends them. */
const KEYS = Object.freeze({ up: ['\x1b[A', '\x1bOA'], down: ['\x1b[B', '\x1bOB'], pick: ['\r\n', '\r', '\n'], quit: ['\x1b', '\x03', '\x04', 'q'] });

/** The keys that take more than one character, longest first, so `\r\n` is one Return. */
const SEQUENCES = [...KEYS.up, ...KEYS.down, '\r\n'];

/**
 * The keys in one chunk of input: a held arrow key or fast typing sends
 * several at once.
 *
 * @param {string} text
 */
const keysOf = (text) => {
  /** @type {string[]} */
  const keys = [];
  for (let i = 0; i < text.length;) {
    const key = SEQUENCES.find((sequence) => text.startsWith(sequence, i)) ?? text.charAt(i);
    keys.push(key);
    i += key.length;
  }
  return keys;
};

/**
 * Offer `choices` in the terminal, one a line with a marker on the current
 * one, moved with the arrow keys. Return picks it; Escape, `q`, Ctrl-C or
 * Ctrl-D picks none. Raw mode is turned off again either way. A choice is
 * shown without its control characters, since it comes from claude.ai's
 * list, and cut to the terminal's width, and returned as it is.
 *
 * @param {string[]} choices
 * @param {Terminal} terminal
 * @returns {Promise<string | null>}
 */
export const pick = (choices, { input, output }) => new Promise((resolve) => {
  let at = 0;
  // One row a choice, or the redraw's move up lands below where it began.
  const width = Math.max((output.columns ?? Infinity) - 3, 1);
  const shown = choices.map((c) => {
    const plain = c.replace(/\p{Cc}/gu, '');
    return plain.length > width ? `${plain.slice(0, width - 1)}…` : plain;
  });
  const draw = (/** @type {boolean} */ again) => {
    output.write(`${again ? `\x1b[${choices.length}A\x1b[J` : ''}${shown.map((c, i) => `${i === at ? '> ' : '  '}${c}`).join('\n')}\n`);
  };
  /** @param {string | null} chosen */
  const done = (chosen) => {
    input.off('data', onData);
    input.setRawMode(false);
    input.pause();
    resolve(chosen);
  };
  /** @param {Buffer | string} chunk */
  const onData = (chunk) => {
    let moved = false;
    for (const key of keysOf(String(chunk))) {
      if (KEYS.up.includes(key)) at = (at + choices.length - 1) % choices.length;
      else if (KEYS.down.includes(key)) at = (at + 1) % choices.length;
      else if (KEYS.pick.includes(key)) return done(choices[at] ?? null);
      else if (KEYS.quit.includes(key)) return done(null);
      else continue;
      moved = true;
    }
    return moved ? draw(true) : undefined;
  };
  output.write('Pick the bridge with the arrow keys and Return, or Escape to stop:\n');
  draw(false);
  input.setRawMode(true);
  input.on('data', onData);
  input.resume();
});

/**
 * Every command: `bridges` and `add` with no environment read the login's
 * list, and the rest change or show the map alone (`environmentAlias`).
 *
 * @param {Args} args
 * @param {BridgeIo} io
 */
export const aliasCommand = async (args, io) => {
  if (args.command === 'bridges') {
    const map = readMap(args, io);
    const bridges = await loginBridges(args, io);
    if (bridges.length === 0) {
      io.log('The login\'s environment list holds no Remote Control bridge.');
      return;
    }
    io.log(bridges.map((bridge) => {
      const mappings = mappingsOf(map, bridge);
      return `${bridge.name}  ${mappings.length === 0 ? 'unmapped' : mappings.join(', ')}`;
    }).join('\n'));
    return;
  }
  if (args.command !== 'add' || args.environment !== undefined) {
    environmentAlias(/** @type {MapArgs} */ (args), io);
    return;
  }
  if (io.terminal === null) throw new Error(`add ${args.repo} ${args.alias} takes <environment> when not run in a terminal: nothing was written. \`bridges\` lists the names.`);
  const map = readMap(args, io);
  const unmapped = (await loginBridges(args, io)).filter((bridge) => mappingsOf(map, bridge).length === 0);
  if (unmapped.length === 0) throw new Error('The login has no unmapped bridge to offer: nothing was written. `bridges` shows what maps each one.');
  const chosen = await pick(unmapped.map((bridge) => bridge.name), io.terminal);
  if (chosen === null) throw new Error('No bridge was picked: nothing was written.');
  if (unmapped.find((bridge) => bridge.name === chosen)?.shared) {
    throw new Error(`The login's list holds more than one environment named ${chosen}, so governor cannot resolve that name: nothing was written. Stop the server that is no longer used, or give add the environment's ID.`);
  }
  environmentAlias({ ...args, environment: chosen }, io);
};

if (isCliEntry(import.meta.url, process.argv[1])) {
  const { stdin, stdout } = process;
  try {
    await aliasCommand(parseArgs(process.argv.slice(2)), {
      aws: (argv, profile) => spawnSync('aws', [...argv, ...(profile ? ['--profile', profile] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
      writeTemp: (text) => {
        const path = join(mkdtempSync(join(tmpdir(), 'governor-aliases-')), 'value.json');
        writeFileSync(path, text, { mode: 0o600 });
        return path;
      },
      remove: (path) => rmSync(join(path, '..'), { recursive: true, force: true }),
      log: console.log,
      fetch: (url, init) => fetch(url, init),
      now: Date.now,
      terminal: stdin.isTTY && stdout.isTTY ? { input: stdin, output: stdout } : null,
    });
  } catch (error) {
    console.error(/** @type {Error} */ (error).message);
    process.exit(1);
  }
}
