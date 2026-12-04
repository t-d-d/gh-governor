/**
 * What a session told its PR merged hears about the deploys to come.
 *
 * The receiver builds the merge's message from the payload, and cannot read
 * the repo's file or workflows, so its text says nothing of deploys. The
 * task reads the repo's switches: where `deployMessages` is off, no deploy
 * message will come, and the merge asks the session to sign off as a close
 * does. Where it is on, the message names the repo's own deploy targets,
 * the `deployed:` labels its shipping jobs earn (`shippingLabelsOf`,
 * dispatch/labels.mjs), read from its workflows at the merge, and says the
 * session is told as each deploy finishes (docs/constraints/dispatcher-workflows.md).
 * It names only the targets whose workflow a push to the default branch
 * starts: one run only by hand or on a tag may never ship the merge.
 */

import yaml from 'js-yaml';
import { shippingLabelsOf } from './labels.mjs';
import { listed } from './roles.mjs';
import { LABEL_PREFIX } from './webhook/fire.mjs';

/**
 * @typedef {{
 *   workflowFiles: (ref: string) => Promise<string[]>,
 *   fileAt: (path: string, ref: string) => Promise<string>,
 * }} WorkflowReader
 */

/**
 * A branch filter's pattern as a regular expression, by GitHub's filter
 * syntax: `**` matches any run of characters, `*` any but `/`, `?` zero or
 * one of the character before it, `+` one or more of it, `[…]` one
 * character of a set or range, and `\` makes the next character plain.
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
const branchPattern = (pattern) => {
  /** @type {string[]} */
  const tokens = [];
  const plain = (/** @type {string} */ c) => c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern.charAt(i);
    const close = c === '[' ? pattern.indexOf(']', i + 2) : -1;
    if (c === '*' && pattern[i + 1] === '*') {
      tokens.push('.*');
      i += 1;
    } else if (c === '*') tokens.push('[^/]*');
    else if ((c === '?' || c === '+') && tokens.length > 0) tokens[tokens.length - 1] = `(?:${tokens[tokens.length - 1]})${c}`;
    else if (c === '\\' && i + 1 < pattern.length) {
      tokens.push(plain(pattern.charAt(i + 1)));
      i += 1;
    } else if (close !== -1) {
      tokens.push(`[${pattern.slice(i + 1, close).replace(/[\\^\]]/g, '\\$&')}]`);
      i = close;
    } else tokens.push(plain(c));
  }
  try {
    return new RegExp(`^${tokens.join('')}$`);
  } catch {
    // A set GitHub would refuse, such as a range written backwards, matches nothing.
    return /(?!)/;
  }
};

/**
 * Whether `branch` passes a list of branch patterns: the last pattern that
 * matches decides, and a `!` before one excludes what it matches.
 *
 * @param {unknown[]} patterns
 * @param {string} branch
 * @returns {boolean}
 */
const passes = (patterns, branch) => {
  let passed = false;
  for (const p of patterns) {
    if (typeof p !== 'string') continue;
    const negated = p.startsWith('!');
    if (branchPattern(negated ? p.slice(1) : p).test(branch)) passed = !negated;
  }
  return passed;
};

/**
 * A filter's list of branches: GitHub takes one branch written as a string.
 *
 * @param {unknown} value
 * @returns {unknown[] | null}
 */
const listOf = (value) => (typeof value === 'string' ? [value] : Array.isArray(value) ? value : null);

/**
 * Whether an event's branch filter lets `branch` through, or null where the
 * event has none. Without `branch`, a filter counts.
 *
 * @param {any} filter
 * @param {string | undefined} branch
 * @returns {boolean | null}
 */
const branchesLet = (filter, branch) => {
  if (filter === null || typeof filter !== 'object') return null;
  const only = listOf(filter.branches);
  if (only !== null) return branch === undefined || passes(only, branch);
  const ignored = listOf(filter['branches-ignore']);
  if (ignored !== null) return branch === undefined || !passes(ignored, branch);
  return null;
};

/**
 * Whether a push to the default branch starts a workflow: its `on` names
 * `push` with no filter that leaves the branch out, or `workflow_run`,
 * which runs after another workflow does, with no branch filter that
 * leaves it out. A push filtered by tags alone starts it on a tag and
 * never on a branch. `branch`: the default branch, from the merge's
 * payload; without it, a branch filter counts.
 *
 * @param {string} text
 * @param {string | undefined} branch
 * @returns {boolean}
 */
export const pushStarts = (text, branch) => {
  /** @type {any} */
  let doc;
  try {
    doc = yaml.load(text);
  } catch {
    return false;
  }
  // `on` is a map of events, a list of them, or one event's name.
  const on = doc?.on;
  if (typeof on === 'string') return on === 'push' || on === 'workflow_run';
  if (Array.isArray(on)) return on.includes('push') || on.includes('workflow_run');
  if (on === null || typeof on !== 'object') return false;
  if ('workflow_run' in on && branchesLet(on.workflow_run, branch) !== false) return true;
  if (!('push' in on)) return false;
  const push = on.push;
  const byBranch = branchesLet(push, branch);
  if (byBranch !== null) return byBranch;
  return push === null || typeof push !== 'object' || !('tags' in push || 'tags-ignore' in push);
};

/**
 * The repo's deploy targets: the target of each shipping job in its
 * workflow files at `ref` that a push to the default branch starts
 * ({@link pushStarts}), each once, in the order the files and their jobs
 * list them. A job that calls a reusable workflow names the called file's
 * jobs, with its inputs put in. A read that fails throws, so a list read
 * short never names the wrong targets.
 *
 * @param {WorkflowReader} reader
 * @param {string} ref
 * @param {string} [branch] The default branch, as the merge's payload names it.
 * @returns {Promise<string[]>}
 */
export const deployTargets = async (reader, ref, branch) => {
  // One read per file: a called file is listed in the folder as well.
  /** @type {Map<string, Promise<string>>} */
  const texts = new Map();
  /** @param {string} file */
  const read = (file) => {
    let text = texts.get(file);
    if (text === undefined) texts.set(file, text = reader.fileAt(`.github/workflows/${file}`, ref));
    return text;
  };
  /** @type {string[]} */
  const targets = [];
  for (const file of await reader.workflowFiles(ref)) {
    const text = await read(file);
    if (!pushStarts(text, branch)) continue;
    for (const label of await shippingLabelsOf(text, read)) {
      const target = label.slice(LABEL_PREFIX.length);
      if (!targets.includes(target)) targets.push(target);
    }
  }
  return targets;
};

/**
 * The paragraph a merge's message gains in a repo with deploy messages on.
 * `targets`: the repo's deploy targets, or null where governor could not
 * read them; none read names none. `subscribed`: the session hears the PR
 * as a subscriber, and only the PR's subscribers to deploys hear them, so
 * the note says those are told rather than the session.
 *
 * @param {{ deployedLabels: boolean, targets: readonly string[] | null, subscribed?: boolean }} options
 * @returns {string}
 */
export const deployNote = ({ deployedLabels, targets, subscribed = false }) => {
  const known = targets ?? [];
  const tells = subscribed ? 'tells its subscribers to deploys' : 'tells you';
  if (deployedLabels) {
    const labels = known.length === 0 ? '' : ` ${listed(known.map((t) => `\`${LABEL_PREFIX}${t}\``))}`;
    return `As its change deploys, governor labels the tickets it closes${labels}, and ${tells} as each label is applied.`;
  }
  if (known.length === 0) return `Governor ${tells} as each deploy of its change finishes.`;
  return `Its change deploys to ${listed(known)}, and governor ${tells} as each deploy finishes.`;
};
