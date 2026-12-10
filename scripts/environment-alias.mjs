#!/usr/bin/env node
/**
 * Change the operator's environment aliases, the String parameter
 * /governor/environment-aliases (scripts/lib/environment-aliases.mjs), one
 * alias at a time. The parameter is the only record: each change reads the
 * map, changes one alias and writes the map back.
 *
 *   node scripts/environment-alias.mjs add <owner/name> <alias> <environment> [--profile <aws profile>]
 *   node scripts/environment-alias.mjs remove <owner/name> <alias> [--profile <aws profile>]
 *   node scripts/environment-alias.mjs list [--profile <aws profile>]
 *
 * `<alias>` is the name a repo's file gives after its `~`, and may be given
 * with the `~`. `<environment>` is a cloud environment's name as
 * `/remote-env` lists it, or its ID. Removing a repo's last alias drops the
 * repo. A malformed alias, repo or environment, or a map not in the
 * parameter's shape, is refused, and nothing is written.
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
import { ALIAS_NAME, ENVIRONMENT_ALIASES, REPO_NAME, aliasMapOf } from './lib/environment-aliases.mjs';
import { NOT_FOUND, getArgv } from './lib/parameter-store.mjs';

/**
 * @typedef {{ profile?: string } & (
 *   { command: 'list' }
 *   | { command: 'add', repo: string, alias: string, environment: string }
 *   | { command: 'remove', repo: string, alias: string }
 * )} Args
 */

const USAGE = 'add <owner/name> <alias> <environment>, remove <owner/name> <alias>, or list';

/**
 * @param {string[]} argv
 * @returns {Args}
 */
export const parseArgs = (argv) => {
  const { values, positionals } = nodeParseArgs({ args: argv, allowPositionals: true, options: { profile: { type: 'string' } } });
  const profile = values.profile ? { profile: values.profile } : {};
  const [command, repo, given, environment, ...rest] = positionals;
  if (command === 'list' && positionals.length === 1) return { command, ...profile };
  if ((command !== 'add' && command !== 'remove') || rest.length > 0) throw new Error(`give ${USAGE}`);
  if (repo === undefined || !REPO_NAME.test(repo)) throw new Error(`${command} takes a repo's owner/name first: ${USAGE}`);
  const alias = given?.replace(/^~/, '');
  if (alias === undefined || !ALIAS_NAME.test(alias)) throw new Error('an alias is letters, digits, - or _, with or without its ~');
  if (command === 'remove') {
    if (environment !== undefined) throw new Error(`remove takes no environment: ${USAGE}`);
    return { command, repo, alias, ...profile };
  }
  if (environment === undefined || environment.trim() === '' || environment.trim().startsWith('~')) throw new Error('add takes the environment\'s name as /remote-env lists it, or its ID, not another alias');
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
 * @param {Args} args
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

if (isCliEntry(import.meta.url, process.argv[1])) {
  try {
    environmentAlias(parseArgs(process.argv.slice(2)), {
      aws: (argv, profile) => spawnSync('aws', [...argv, ...(profile ? ['--profile', profile] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
      writeTemp: (text) => {
        const path = join(mkdtempSync(join(tmpdir(), 'governor-aliases-')), 'value.json');
        writeFileSync(path, text, { mode: 0o600 });
        return path;
      },
      remove: (path) => rmSync(join(path, '..'), { recursive: true, force: true }),
      log: console.log,
    });
  } catch (error) {
    console.error(/** @type {Error} */ (error).message);
    process.exit(1);
  }
}
