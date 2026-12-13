#!/usr/bin/env node
/**
 * Checks the setup eval's report, evals/setup/report.json, and exits 0 only
 * where it holds for the tree as it stands. The `setup-eval` task in
 * stamp.config.json runs it, so a stamp is written only for a report that
 * holds, and `stamp check` then says whether the report still does.
 *
 * A report holds where:
 * - each case in cases.json has three runs or more, and each run answers
 *   every check: `pass` or `fail` for a check its case covers, `n/a` for one
 *   it does not;
 * - no check fails in two or more runs of a case;
 * - no input of the task has changed since the commit the runs read. The
 *   sessions under test read this repo from GitHub at that commit, so a
 *   report says nothing about an input that changed after it;
 * - each input of the task matches a file, and is written in a form git and
 *   the stamp read alike.
 *
 * Run it from anywhere in this repo: `node evals/setup/check-report.mjs`. It
 * names each fault on stderr and exits 1.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPORT = 'evals/setup/report.json';
const SELF = 'evals/setup/check-report.mjs';
const CASES = 'evals/setup/cases.json';
const CONFIG = 'stamp.config.json';
const TASK = 'setup-eval';
/** A case's runs, at least. One run of an agent proves little. */
const MIN_RUNS = 3;
/** A check fails a case where this many of the case's runs fail it. */
const FAILING_RUNS = 2;

/**
 * @param {string[]} faults
 * @returns {never}
 */
function stop(faults) {
  for (const fault of faults) process.stderr.write(`check-report: ${fault}\n`);
  process.exit(1);
}

const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
if (top.error !== undefined) stop([`git did not run: ${top.error.message}`]);
if (top.status !== 0) stop(['this folder is in no git repo']);
const root = top.stdout.trim();

/** @param {string[]} args */
const git = (args) => spawnSync('git', ['-C', root, '-c', 'core.quotePath=false', ...args], { encoding: 'utf8' });

/**
 * @param {string} path
 * @returns {any}
 */
function readJson(path) {
  if (!existsSync(join(root, path))) stop([`${path} is missing${path === REPORT ? ': no report is recorded' : ''}`]);
  try {
    return JSON.parse(readFileSync(join(root, path), 'utf8'));
  } catch (error) {
    return stop([`${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`]);
  }
}

const report = readJson(REPORT);
/** @type {{ cases: Array<{ name: string }>, checks: Array<{ name: string, cases?: string[] }> }} */
const { cases, checks } = readJson(CASES);
/** @type {string[] | undefined} */
const inputs = readJson(CONFIG).tasks?.[TASK]?.inputs;
if (!Array.isArray(inputs)) stop([`${CONFIG} has no ${TASK} task with inputs`]);

if (report === null || typeof report !== 'object' || Array.isArray(report)) stop([`${REPORT} is not an object`]);

/** @type {string[]} */
const faults = [];
if (typeof report.finished !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(report.finished)) faults.push('finished is not a date, as in 2026-12-10');
const commitOk = typeof report.commit === 'string' && /^[0-9a-f]{40}$/.test(report.commit);
if (!commitOk) faults.push('commit is not a full commit id, 40 hex digits');
/** @type {Array<{ case?: unknown, model?: unknown, effort?: unknown, checks?: Record<string, unknown> }>} */
const runs = (Array.isArray(report.runs) ? report.runs : []).filter((/** @type {unknown} */ run) => run !== null && typeof run === 'object');
if (!Array.isArray(report.runs)) faults.push('runs is not a list');
else if (runs.length < report.runs.length) faults.push('a run is not an object');

const caseNames = new Set(cases.map((c) => c.name));
const checkNames = new Set(checks.map((c) => c.name));
for (const run of runs) {
  if (typeof run.case !== 'string' || !caseNames.has(run.case)) faults.push(`a run names the case ${JSON.stringify(run.case)}, which ${CASES} does not hold`);
}

for (const { name } of cases) {
  const mine = runs.filter((run) => run.case === name);
  if (mine.length < MIN_RUNS) faults.push(`${name}: ${mine.length} runs, and a case needs ${MIN_RUNS}`);
  mine.forEach((run, index) => {
    const where = `${name}, run ${index + 1}`;
    for (const field of /** @type {const} */ (['model', 'effort'])) {
      if (typeof run[field] !== 'string' || run[field] === '') faults.push(`${where}: no ${field}`);
    }
    const results = run.checks ?? {};
    for (const check of checks) {
      const covered = check.cases === undefined || check.cases.includes(name);
      const result = results[check.name];
      if (covered && result !== 'pass' && result !== 'fail') faults.push(`${where}: ${check.name} is ${JSON.stringify(result)}, and its case covers it, so it is pass or fail`);
      if (!covered && result !== 'n/a') faults.push(`${where}: ${check.name} is ${JSON.stringify(result)}, and its case does not cover it, so it is n/a`);
    }
    for (const key of Object.keys(results)) {
      if (!checkNames.has(key)) faults.push(`${where}: ${key} is not a check ${CASES} names`);
    }
  });
  for (const check of checks) {
    const failed = mine.filter((run) => run.checks?.[check.name] === 'fail').length;
    if (failed >= FAILING_RUNS) faults.push(`${name}: ${check.name} failed in ${failed} of ${mine.length} runs`);
  }
}

// git and the stamp each match the inputs with a matcher of their own. They agree on the forms below, so an input
// in another form fails here. So does one that matches no file: it would guard nothing, and nobody would see.
/** @type {string[]} */
const inputFaults = [];
for (const input of inputs) {
  const glob = input.replace(/^!/, '');
  const named = `input ${JSON.stringify(input)}`;
  const plain = glob.split('/').every((part) => /^[\w.*-]+$/.test(part) && part !== '.' && part !== '..' && (part === '**' || !part.includes('**')));
  if (!plain) {
    inputFaults.push(`${named} is in a form git and the stamp read differently: write a path from the repo's root, with * inside a name and ** as a whole name`);
  } else if (!input.startsWith('!')) {
    const files = git(['ls-files', '--', `:(glob)${glob}`]).stdout.split('\n').filter(Boolean);
    if (files.length === 0) inputFaults.push(`${named} matches no file, so it guards nothing`);
    else if (!glob.includes('*') && files[0] !== glob) inputFaults.push(`${named} names a folder: write ${glob}/**`);
  }
}
faults.push(...inputFaults);

if (commitOk && inputFaults.length === 0) {
  if (git(['cat-file', '-e', `${report.commit}^{commit}`]).status !== 0) {
    faults.push(`commit ${report.commit} is not in this clone. A shallow clone lacks it: git fetch --unshallow`);
  } else {
    // The report is written after the runs, and this script is run on it later, so neither counts as a change.
    const paths = [...inputs.map((glob) => (glob.startsWith('!') ? `:(exclude,glob)${glob.slice(1)}` : `:(glob)${glob}`)), `:(exclude)${REPORT}`, `:(exclude)${SELF}`];
    const lines = (/** @type {string[]} */ args) => {
      const out = git([...args, '--', ...paths]);
      if (out.status !== 0) stop([`git ${args[0]} failed: ${out.stderr.trim()}`]);
      return out.stdout.split('\n').filter(Boolean);
    };
    // diff-index reads no file outside the inputs, where `git diff` refreshes the whole index and may read any
    // tracked file, which an enforced stamp run refuses as an undeclared read. It names a file that was only
    // touched, so each one's content is compared with the commit's.
    const same = (/** @type {string} */ path) => existsSync(join(root, path))
      && git(['rev-parse', '--verify', '-q', `${report.commit}:${path}`]).stdout === git(['hash-object', '--', path]).stdout;
    const changed = new Set([...lines(['diff-index', '--name-only', report.commit]).filter((path) => !same(path)), ...lines(['ls-files', '--others', '--exclude-standard'])]);
    for (const path of [...changed].sort()) faults.push(`${path} changed since the runs read ${report.commit.slice(0, 12)}, so the report does not cover it`);
  }
}

if (faults.length > 0) stop(faults);
process.stdout.write(`check-report: the report of ${report.finished} holds: ${runs.length} runs of ${cases.length} cases at ${report.commit.slice(0, 12)}\n`);
