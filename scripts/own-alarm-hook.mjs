#!/usr/bin/env node
/**
 * What the deploy hands the alarm hook's action for governor's own alarms
 * (.github/workflows/deploy.yml, .github/actions/alarm-hook): the `operator`
 * hook's key and URL, and the alerts topic's ARN.
 *
 *   node scripts/own-alarm-hook.mjs
 *
 * It reads the hook's `keyVersion` from the checked-out config file, derives
 * the key from the stack's `governor/hook-secret` as the key script does
 * (`keyLine`, scripts/hook-key.mjs), and builds the URL from the stack's
 * `WebhookUrl` output. Nobody mints governor's key: raising `keyVersion` in
 * the file is the whole rotation.
 *
 * A public repo's run log is public, so its first two lines mask the key and
 * the URL, before it writes anything else. The runner prints the action's
 * inputs before the action's own mask, so this step's mask is the one that
 * holds. It then writes `apply`, `hook-key`, `hook-url` and `topic-arn` to
 * GITHUB_OUTPUT. A file that lists no `operator` hook, or turns hooks off,
 * calls nothing, writes `apply=false` and passes, so a fork that serves no
 * repo of its own still deploys.
 *
 * GITHUB_REPOSITORY names the repo the key is for; GOVERNOR_STACK names the
 * stack, `governor` by default.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { CONFIG_PATH, readConfig } from '../dispatch/repo-config.mjs';
import { DEFAULT_STACK, hookUrl, keyLine } from './hook-key.mjs';
import { URL_OUTPUT, readWebhookUrl } from './lib/conformance-webhook-url.mjs';
import { isCliEntry } from './lib/cli-entry.mjs';

/** The hook governor's own alarms fire. */
export const OPERATOR_HOOK = 'operator';

/**
 * @typedef {{
 *   config: string,
 *   repo: string,
 *   stack: string,
 *   aws: (argv: string[]) => string,
 *   out: (line: string) => void,
 *   output: (name: string, value: string) => void,
 * }} Io
 */

/**
 * One run, as described above.
 *
 * @param {Io} io
 */
export const run = ({ config, repo, stack, aws, out, output }) => {
  const read = readConfig(config);
  if (!read.ok) throw new Error(`${CONFIG_PATH} is invalid (${read.fault}), so the alarm hook's key cannot be read`);
  const hook = read.config.features.hooks === true ? read.config.hooks.find((h) => h.name === OPERATOR_HOOK) : undefined;
  if (hook === undefined) {
    output('apply', 'false');
    out(`${CONFIG_PATH} lists no ${OPERATOR_HOOK} hook, so governor's alarms only email.`);
    return;
  }
  const key = keyLine({ repo, hook: OPERATOR_HOOK, version: hook.keyVersion }, (secretId) => aws([
    'secretsmanager', 'get-secret-value', '--secret-id', secretId, '--query', 'SecretString', '--output', 'text',
  ]));
  const base = readWebhookUrl(stack, undefined, aws);
  if (base === undefined) throw new Error(`stack ${stack} has no ${URL_OUTPUT} output, so there is no URL for the ${OPERATOR_HOOK} hook`);
  const url = hookUrl(base, repo, OPERATOR_HOOK);
  out(`::add-mask::${key}`);
  out(`::add-mask::${url}`);
  const topic = aws([
    'cloudformation', 'describe-stack-resource', '--stack-name', stack, '--logical-resource-id', 'AlertsTopic',
    '--query', 'StackResourceDetail.PhysicalResourceId', '--output', 'text',
  ]).trim();
  if (topic === '') throw new Error(`stack ${stack} has no AlertsTopic`);
  output('apply', 'true');
  output('hook-key', key);
  output('hook-url', url);
  output('topic-arn', topic);
  out(`Governor's alarms fire the ${OPERATOR_HOOK} hook at key version ${hook.keyVersion}, and still email.`);
};

if (isCliEntry(import.meta.url, process.argv[1])) {
  try {
    const repo = process.env.GITHUB_REPOSITORY ?? '';
    const file = process.env.GITHUB_OUTPUT ?? '';
    if (repo === '' || file === '') throw new Error('GITHUB_REPOSITORY and GITHUB_OUTPUT are set on a runner; this script runs in the deploy');
    run({
      config: readFileSync(CONFIG_PATH, 'utf8'),
      repo,
      stack: process.env.GOVERNOR_STACK || DEFAULT_STACK,
      aws: (argv) => execFileSync('aws', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
      out: (line) => console.log(line),
      output: (name, value) => appendFileSync(file, `${name}=${value}\n`),
    });
  } catch (error) {
    console.error(/** @type {Error} */ (error).message);
    process.exit(1);
  }
}
