/**
 * The gate workflow, .github/workflows/gate.yml. It gates pull requests, not
 * branch pushes. A pull request from a branch here and a fork's pull request
 * are gated by the same run, and main is gated by the workflows that call it
 * before they publish, which gate.yml's comment names.
 *
 * It used to run on a push to a branch here as well, and skip its pull
 * request job for that branch so as not to gate a commit twice. GitHub
 * reports a skipped job as a passed check of the same name, so every pull
 * request carried a second `gate` check that read as passed while the real
 * one was still running. A reader of the head's checks could take it for a
 * finished gate.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO_ROOT } from './helpers/repo-model.ts';
import { loadWorkflow } from './helpers/workflow.ts';

const WORKFLOWS = resolve(REPO_ROOT, '.github/workflows');
const load = (file: string) => loadWorkflow(resolve(WORKFLOWS, file)).workflow;
const gate = () => load('gate.yml');

// The events a workflow's `on:` names, in any of the three shapes it takes.
function events(on: unknown): string[] {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.map(String);
  return Object.keys(on as Record<string, unknown>);
}

// Whether a workflow can run on a pull request's head: on a pull request, or
// on a push to any branch but main. Either run puts its checks on the head.
function runsOnPullRequestHead(on: unknown): boolean {
  const names = events(on);
  if (names.includes('pull_request') || names.includes('pull_request_target')) return true;
  if (!names.includes('push')) return false;
  const branches = typeof on === 'object' && !Array.isArray(on)
    ? (on as Record<string, { branches?: unknown } | null>).push?.branches
    : undefined;
  return !(Array.isArray(branches) && branches.length === 1 && branches[0] === 'main');
}

describe('the gate runs once per pull request', () => {
  test('it is triggered by a pull request and a call, not by a push', () => {
    assert.deepEqual(events(gate().on).sort(), ['pull_request', 'workflow_call']);
  });

  test('its jobs carry no condition, so none reports a skipped check', () => {
    for (const [id, job] of Object.entries(gate().jobs as Record<string, Record<string, unknown>>)) {
      assert.equal(job.if, undefined, `gate.yml job ${id} has an if:`);
    }
  });

  test('no other workflow that runs on a pull request head has a job whose check is named gate', () => {
    const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f) && f !== 'gate.yml');
    const clashes: string[] = [];
    for (const file of files) {
      const workflow = load(file);
      if (!runsOnPullRequestHead(workflow.on)) continue;
      for (const [id, job] of Object.entries(workflow.jobs as Record<string, Record<string, unknown>>)) {
        // A job's check is named by its `name:`, or by its id when it has
        // none. A job that calls a workflow names its checks `<id> / <name>`.
        if (job.uses === undefined && (job.name ?? id) === 'gate') clashes.push(`${file}: ${id}`);
      }
    }
    assert.deepEqual(clashes, []);
  });

  test('deploy.yml, pages.yml and release-alarm-hook.yml call it before they publish', () => {
    for (const file of ['deploy.yml', 'pages.yml', 'release-alarm-hook.yml']) {
      assert.equal(load(file).jobs.gate?.uses, './.github/workflows/gate.yml', `${file} calls the gate`);
    }
  });

  test('its header comment names every workflow that calls it', () => {
    // Whoever changes the gate's workflow_call shape reads this comment to
    // find the callers, so a caller it leaves out goes unchecked.
    // Only the comments above `jobs:`, where the list sits, and each name
    // matched whole, so a step's comment or a longer name holding this one
    // does not stand in for it.
    const lines = readFileSync(resolve(WORKFLOWS, 'gate.yml'), 'utf8').split('\n');
    assert.ok(lines.includes('jobs:'), 'gate.yml has a top-level jobs:');
    const comments = lines.slice(0, lines.indexOf('jobs:'))
      .filter((line) => line.trimStart().startsWith('#')).join(' ');
    const names = (f: string) => new RegExp(`(?<![\\w./-])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(comments);
    const callers = readdirSync(WORKFLOWS)
      .filter((f) => /\.ya?ml$/.test(f) && f !== 'gate.yml')
      .filter((f) => Object.values(load(f).jobs as Record<string, { uses?: unknown }>)
        .some((job) => job.uses === './.github/workflows/gate.yml'));
    assert.ok(callers.length > 0, 'some workflow calls the gate');
    assert.deepEqual(callers.filter((f) => !names(f)), []);
  });
});
