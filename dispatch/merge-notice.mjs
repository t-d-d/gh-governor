/**
 * What a session told its PR merged hears about the deploys to come.
 *
 * The receiver cannot read the repo's file or workflows, so its fire says
 * only where the merge landed, and the task writes the merge's message
 * (dispatch/message-text.mjs). The task reads the repo's switches: where
 * `deployMessages` is off, no deploy
 * message will come, and the merge asks the session to sign off as a close
 * does. Where it is on, the message names the repo's own deploy targets,
 * the `deployed:` labels its shipping jobs earn (`shippingLabelsOf`,
 * dispatch/labels.mjs), read from its workflows at the merge, and says the
 * session is told as each deploy finishes (docs/constraints/dispatcher-workflows.md).
 * It names only the targets whose workflow a push to the default branch
 * starts: one run only by hand or on a tag may never ship the merge, nor
 * one whose push paths the merge's changed files leave out, nor one run on
 * `workflow_run` after workflows the merge starts none of.
 */

import yaml from 'js-yaml';
import { pathsMatch, shippingLabelsOf } from './labels.mjs';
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
 * The most files GitHub lists for a pull request: a list that long may be
 * cut short, so it cannot show that the merge left a path untouched.
 */
const FILES_CAP = 3000;

/**
 * Pattern characters GitHub's path filter reads and `globMatches` takes
 * literally: `?`, `+`, a bracketed set, and the backslash that escapes one.
 */
const UNREAD_GLOB = /[?+[\]\\]/;

/**
 * Whether a push's path filter lets a change of `files` through, or null
 * where the push has none, `files` is unknown, or a glob uses a pattern
 * character governor does not read. `paths` runs the workflow where any
 * file passes it; `paths-ignore` where any file does not.
 *
 * @param {any} filter
 * @param {readonly string[] | undefined} files
 * @returns {boolean | null}
 */
const pathsLet = (filter, files) => {
  if (files === undefined || files.length >= FILES_CAP || filter === null || typeof filter !== 'object') return null;
  const globs = (/** @type {unknown} */ value) => (listOf(value) ?? []).filter((g) => typeof g === 'string');
  if ('paths' in filter) {
    const only = globs(filter.paths);
    if (only.some((g) => UNREAD_GLOB.test(g))) return null;
    return files.some((f) => pathsMatch(only, f));
  }
  if ('paths-ignore' in filter) {
    const ignored = globs(filter['paths-ignore']);
    if (ignored.some((g) => UNREAD_GLOB.test(g))) return null;
    return files.some((f) => !pathsMatch(ignored, f));
  }
  return null;
};

/**
 * Whether a push to the default branch starts a workflow: its `on` names
 * `push` with no filter that leaves the branch out, or `workflow_run`,
 * which runs after another workflow does, with no branch filter that
 * leaves it out. A push filtered by tags alone starts it on a tag and
 * never on a branch. `branch`: the default branch, from the merge's
 * payload; without it, a branch filter counts. `files`: the paths the
 * merge changed, a rename's old path among them; a push whose `paths` or
 * `paths-ignore` leaves every one out does not start it. Without them,
 * a path filter counts.
 *
 * `named`: the texts of the repo's workflows GitHub knows by a name, its
 * `name:` or, without one, its path. Given it, a `workflow_run` starts the
 * workflow only where the merge starts one of the workflows it waits on:
 * by the same test, or as one run on its closed pull request. A name no
 * workflow has counts, as governor may not read the name GitHub does.
 * Without `named`, a `workflow_run` counts.
 *
 * @param {string} text
 * @param {string | undefined} branch
 * @param {readonly string[]} [files]
 * @param {(name: string) => readonly string[] | undefined} [named]
 * @returns {boolean}
 */
export const pushStarts = (text, branch, files, named) => starts(text, branch, files, named, new Set());

/**
 * {@link pushStarts}, with the workflow names already followed, so a loop
 * of `workflow_run` workflows ends, and starts nothing.
 *
 * @param {string} text
 * @param {string | undefined} branch
 * @param {readonly string[] | undefined} files
 * @param {((name: string) => readonly string[] | undefined) | undefined} named
 * @param {Set<string>} seen
 * @returns {boolean}
 */
const starts = (text, branch, files, named, seen) => {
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
  if ('workflow_run' in on && branchesLet(on.workflow_run, branch) !== false
    && upstreamLets(on.workflow_run, branch, files, named, seen)) return true;
  if (!('push' in on)) return false;
  const push = on.push;
  if (pathsLet(push, files) === false) return false;
  const byBranch = branchesLet(push, branch);
  if (byBranch !== null) return byBranch;
  return push === null || typeof push !== 'object' || !('tags' in push || 'tags-ignore' in push);
};

/**
 * Whether a merge into `branch` starts a workflow as it closes its pull
 * request: its `on` names `pull_request` or `pull_request_target` with
 * `closed` among its types, and no branch or path filter leaves the merge
 * out. Without `types`, an event never runs on a close.
 *
 * @param {string} text
 * @param {string | undefined} branch
 * @param {readonly string[] | undefined} files
 * @returns {boolean}
 */
const closeStarts = (text, branch, files) => {
  /** @type {any} */
  let doc;
  try {
    doc = yaml.load(text);
  } catch {
    return false;
  }
  const on = doc?.on;
  if (on === null || typeof on !== 'object' || Array.isArray(on)) return false;
  return ['pull_request', 'pull_request_target'].some((event) => {
    const filter = on[event];
    if (filter === null || typeof filter !== 'object') return false;
    if (!(listOf(filter.types) ?? []).includes('closed')) return false;
    return branchesLet(filter, branch) !== false && pathsLet(filter, files) !== false;
  });
};

/**
 * Whether the merge starts a workflow a `workflow_run` waits on: any of
 * those GitHub knows by one of its names. Without `named`, or a list of
 * names, it counts; a name no workflow has counts.
 *
 * @param {any} filter
 * @param {string | undefined} branch
 * @param {readonly string[] | undefined} files
 * @param {((name: string) => readonly string[] | undefined) | undefined} named
 * @param {Set<string>} seen
 * @returns {boolean}
 */
const upstreamLets = (filter, branch, files, named, seen) => {
  const names = (listOf(filter?.workflows) ?? []).filter((n) => typeof n === 'string');
  if (named === undefined || names.length === 0) return true;
  return names.some((name) => {
    if (seen.has(name)) return false;
    const texts = named(name);
    if (texts === undefined) return true;
    const followed = new Set([...seen, name]);
    return texts.some((text) => closeStarts(text, branch, files) || starts(text, branch, files, named, followed));
  });
};

/**
 * A workflow's `name:`, or undefined where it has none or will not parse.
 *
 * @param {string} text
 * @returns {string | undefined}
 */
const nameOf = (text) => {
  try {
    /** @type {any} */
    const doc = yaml.load(text);
    return typeof doc?.name === 'string' ? doc.name : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The repo's deploy targets: the target of each shipping job in its
 * workflow files at `ref` that a push to the default branch starts
 * ({@link pushStarts}), each once, in the order the files and their jobs
 * list them. A job that calls a reusable workflow names the called file's
 * jobs, with its inputs put in. A `workflow_run` target counts only where
 * the merge starts a workflow it waits on. A read that fails throws, so a list read
 * short never names the wrong targets.
 *
 * @param {WorkflowReader} reader
 * @param {string} ref
 * @param {string} [branch] The default branch, as the merge's payload names it.
 * @param {readonly string[]} [files] The paths the merge changed, where governor read them.
 * @returns {Promise<string[]>}
 */
export const deployTargets = async (reader, ref, branch, files) => {
  // One read per file: a called file is listed in the folder as well.
  /** @type {Map<string, Promise<string>>} */
  const texts = new Map();
  /** @param {string} file */
  const read = (file) => {
    let text = texts.get(file);
    if (text === undefined) texts.set(file, text = reader.fileAt(`.github/workflows/${file}`, ref));
    return text;
  };
  const list = await reader.workflowFiles(ref);
  const all = await Promise.all(list.map(read));
  // GitHub knows a workflow by its `name:`, or by its path without one.
  // Two workflows may share a name, and a run of either starts a `workflow_run`.
  /** @type {Map<string, string[]>} */
  const byName = new Map();
  for (const [i, text] of all.entries()) {
    const name = nameOf(text) ?? `.github/workflows/${list[i]}`;
    byName.set(name, [...(byName.get(name) ?? []), text]);
  }
  /** @type {string[]} */
  const targets = [];
  for (const text of all) {
    if (!pushStarts(text, branch, files, (name) => byName.get(name))) continue;
    for (const label of await shippingLabelsOf(text, read)) {
      const target = label.slice(LABEL_PREFIX.length);
      if (!targets.includes(target)) targets.push(target);
    }
  }
  return targets;
};

/**
 * The paragraph a merge's message ends with in a repo with deploy messages on.
 * `targets`: the repo's deploy targets, or null where governor could not
 * read them; none read names none.
 *
 * @param {{ deployedLabels: boolean, targets: readonly string[] | null }} options
 * @returns {string}
 */
export const deployNote = ({ deployedLabels, targets }) => {
  const known = targets ?? [];
  if (deployedLabels) {
    const labels = known.length === 0 ? '' : ` ${listed(known.map((t) => `\`${LABEL_PREFIX}${t}\``))}`;
    return `As its change deploys, governor labels the tickets it closes${labels}, and tells you as each label is applied.`;
  }
  if (known.length === 0) return 'Governor tells you as each deploy of its change finishes.';
  return `Its change deploys to ${listed(known)}, and governor tells you as each deploy finishes.`;
};
