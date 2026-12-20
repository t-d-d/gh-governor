#!/usr/bin/env node
/**
 * Remove a governor deployment from its AWS account: the three stacks, the
 * wake schedule the task sets, every parameter under /governor/, and the
 * ECR repository and build bucket the deploy makes outside the stacks. The
 * operator wrote the parameters, and the task the schedule, so no stack
 * owns them.
 *
 *   node scripts/remove-governor.mjs [--profile <aws profile>] [--remove]
 *
 * Run plain, it lists what it found and removes nothing. With `--remove` it
 * removes each in turn: the stacks one at a time, waiting on each, then the
 * schedule, the parameters, the ECR repository and the bucket. It stops at the first that fails,
 * and a second run removes what is left. It acts on the account and region
 * the aws CLI reaches with the profile, and names both first. It reads no
 * parameter's value. Its last lines name what it cannot reach. Node
 * built-ins only.
 */

import { spawnSync } from 'node:child_process';
import { parseArgs as nodeParseArgs } from 'node:util';
import { describedStatus } from './cfn-continue-stalled-rollback.mjs';
import { isCliEntry } from './lib/cli-entry.mjs';

/** In the order they are removed: the alarm hook subscribes to the main stack's topic, and the bootstrap stack holds the deploy's role. */
export const STACKS = Object.freeze(['governor-alarm-hook', 'governor', 'governor-bootstrap']);
export const PARAMETER_PATH = '/governor';
/**
 * The wake at the login's reset, which the task sets outside every stack
 * (dispatch/wake.mjs). Removed after the stacks, so no task still running
 * sets it again.
 */
export const WAKE_SCHEDULE = 'governor-wake';
/** The deploy's image action makes it. */
export const ECR_REPOSITORY = 'governor';
/** As the deploy names it. */
export const BUILD_BUCKET = (/** @type {string} */ account, /** @type {string} */ region) => `governor-build-${account}-${region}`;

const BY_HAND = [
  'Remove these by hand, since this script cannot reach them:',
  '  - The GitHub App. Deleting it uninstalls it everywhere.',
  '  - The repo\'s Actions secrets and variables: AWS_DEPLOY_ROLE_ARN, DROP_BOX_URL, AWS_REGION, GOVERNOR_OWNERS, APP_ID and APP_SLUG.',
  '  - The claude.ai sign-in the stored login came from. Removing its parameter does not sign it out.',
];

/** @typedef {{ profile?: string, remove: boolean }} Args */

/**
 * @param {string[]} argv
 * @returns {Args}
 */
export const parseArgs = (argv) => {
  const { values } = nodeParseArgs({ args: argv, options: { profile: { type: 'string' }, remove: { type: 'boolean' } } });
  return { ...(values.profile ? { profile: values.profile } : {}), remove: values.remove === true };
};

/**
 * @typedef {{ status: number | null, stdout?: unknown, stderr?: unknown }} Exit
 * @typedef {object} Io
 * @property {(argv: string[], profile: string | undefined) => Exit} aws
 * @property {(line: string) => void} log
 */

/**
 * @typedef {{ kind: 'stack', name: string }
 *   | { kind: 'schedule', name: string }
 *   | { kind: 'parameter', name: string }
 *   | { kind: 'repository', name: string }
 *   | { kind: 'bucket', name: string }} Item
 */

const LABEL = { stack: 'stack', schedule: 'schedule', parameter: 'parameter', repository: 'ECR repository', bucket: 'bucket' };

/** @param {Exit} exit */
const stderrOf = (exit) => String(exit.stderr ?? '').trim() || `aws exited ${exit.status}`;

/**
 * @param {Args} args
 * @param {Io} io
 */
export const removeGovernor = (args, io) => {
  /** The call's stdout, trimmed; a failed call throws with its stderr. */
  const read = (/** @type {string[]} */ argv) => {
    const exit = io.aws(argv, args.profile);
    if (exit.status !== 0) throw new Error(`aws ${argv.slice(0, 2).join(' ')} failed, so nothing was removed: ${stderrOf(exit)}`);
    return String(exit.stdout ?? '').trim();
  };
  /** Whether a call found its target, where `absent` matches the stderr of one that is not there. */
  const exists = (/** @type {string[]} */ argv, /** @type {RegExp} */ absent) => {
    const exit = io.aws(argv, args.profile);
    if (exit.status === 0) return true;
    if (absent.test(String(exit.stderr ?? ''))) return false;
    throw new Error(`aws ${argv.slice(0, 2).join(' ')} failed, so nothing was removed: ${stderrOf(exit)}`);
  };

  const account = read(['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']);
  // The region the CLI sends its calls to. `aws configure get region` reads
  // the profile's file alone, and AWS_REGION overrides that.
  const region = read(['ec2', 'describe-availability-zones', '--query', 'AvailabilityZones[0].RegionName', '--output', 'text']);
  io.log(`Account ${account}, region ${region}.`);

  /** @type {Item[]} */
  const found = [];
  for (const name of STACKS) {
    const argv = ['cloudformation', 'describe-stacks', '--stack-name', name, '--query', 'Stacks[0].StackStatus', '--output', 'text'];
    const exit = io.aws(argv, args.profile);
    const described = describedStatus({ status: exit.status ?? 1, stdout: String(exit.stdout ?? '').trim(), stderr: String(exit.stderr ?? '') });
    if (described.kind === 'unreadable') throw new Error(`aws cloudformation describe-stacks failed, so nothing was removed: ${stderrOf(exit)}`);
    if (described.kind === 'status') found.push({ kind: 'stack', name });
  }
  if (exists(['scheduler', 'get-schedule', '--name', WAKE_SCHEDULE, '--query', 'Name', '--output', 'text'], /ResourceNotFoundException/)) {
    found.push({ kind: 'schedule', name: WAKE_SCHEDULE });
  }
  // Names only: describe-parameters returns no value.
  const names = /** @type {unknown} */ (JSON.parse(read([
    'ssm', 'describe-parameters', '--parameter-filters', `Key=Path,Option=Recursive,Values=${PARAMETER_PATH}`,
    '--query', 'Parameters[].Name', '--output', 'json',
  ]) || '[]'));
  if (!Array.isArray(names)) throw new Error('aws ssm describe-parameters returned no list of names, so nothing was removed');
  for (const name of names) found.push({ kind: 'parameter', name: String(name) });
  if (exists(['ecr', 'describe-repositories', '--repository-names', ECR_REPOSITORY, '--query', 'repositories[0].repositoryName', '--output', 'text'], /RepositoryNotFoundException/)) {
    found.push({ kind: 'repository', name: ECR_REPOSITORY });
  }
  const bucket = BUILD_BUCKET(account, region);
  if (exists(['s3api', 'head-bucket', '--bucket', bucket], /\(404\)|Not Found/)) found.push({ kind: 'bucket', name: bucket });

  if (found.length === 0) {
    io.log('Nothing of governor\'s is left in this account and region.');
  } else if (!args.remove) {
    io.log('This account and region hold:');
    for (const item of found) io.log(`  ${LABEL[item.kind]} ${item.name}`);
    io.log('Nothing was removed. Run again with --remove to remove them.');
  } else {
    for (const item of found) remove(item, args, io);
  }
  io.log('');
  for (const line of BY_HAND) io.log(line);
};

/**
 * @param {Item} item
 * @param {Args} args
 * @param {Io} io
 */
const remove = (item, args, io) => {
  const run = (/** @type {string[]} */ argv, /** @type {RegExp} */ gone = /$^/) => {
    const exit = io.aws(argv, args.profile);
    if (exit.status === 0 || gone.test(String(exit.stderr ?? ''))) return;
    throw new Error(`${LABEL[item.kind]} ${item.name} was not removed: ${stderrOf(exit)}. Fix that and run this again, which removes what is left.`);
  };
  switch (item.kind) {
    case 'stack': {
      io.log(`Removing stack ${item.name}, which can take some minutes.`);
      run(['cloudformation', 'delete-stack', '--stack-name', item.name]);
      const waited = io.aws(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', item.name], args.profile);
      if (waited.status !== 0) {
        // The waiter gives up after an hour, so the stack may still be deleting.
        const why = io.aws(['cloudformation', 'describe-stacks', '--stack-name', item.name, '--query', 'Stacks[0].[StackStatus,StackStatusReason]', '--output', 'text'], args.profile);
        const [status = '', reason = ''] = why.status === 0 ? String(why.stdout ?? '').trim().split('\t') : [];
        const said = status ? `it is ${status}${reason && reason !== 'None' ? `: ${reason}` : ''}` : stderrOf(waited);
        throw new Error(`stack ${item.name} was not removed: ${said.replace(/\.?\s*$/, '.')} Its events in the CloudFormation console say more. Fix that and run this again, which removes what is left.`);
      }
      break;
    }
    case 'schedule':
      // It deletes itself once it has fired.
      run(['scheduler', 'delete-schedule', '--name', item.name], /ResourceNotFoundException/);
      break;
    case 'parameter':
      run(['ssm', 'delete-parameter', '--name', item.name], /ParameterNotFound/);
      break;
    case 'repository':
      // --force deletes the images with it.
      run(['ecr', 'delete-repository', '--repository-name', item.name, '--force'], /RepositoryNotFoundException/);
      break;
    case 'bucket':
      run(['s3', 'rm', `s3://${item.name}`, '--recursive', '--quiet']);
      run(['s3api', 'delete-bucket', '--bucket', item.name], /NoSuchBucket/);
      break;
  }
  io.log(`Removed ${LABEL[item.kind]} ${item.name}.`);
};

if (isCliEntry(import.meta.url, process.argv[1])) {
  try {
    removeGovernor(parseArgs(process.argv.slice(2)), {
      aws: (argv, profile) => {
        const exit = spawnSync('aws', [...argv, ...(profile ? ['--profile', profile] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        if (exit.error) throw exit.error;
        return exit;
      },
      log: console.log,
    });
  } catch (error) {
    console.error(/** @type {Error} */ (error).message);
    process.exit(1);
  }
}
