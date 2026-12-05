/**
 * The receiver passes the task facts, and the task writes what a session
 * reads (#893). This holds that over every module the receiver loads: none
 * holds a run of words from what a session is told, so a sentence cannot
 * drift back into the receiver and be patched by the task again.
 *
 * What a session reads is sampled from the task's writers, one text for
 * each kind of message, prompt and notice. A post's own words, quoted, and
 * the values a text names are no sentence of governor's, so only runs of
 * {@link RUN} plain words count, and only from lines that are not quotes.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as acorn from 'acorn';
import { importClosure } from './helpers/imports.ts';
import { messageText, summonsText, takeoverPrompt, ticketText } from '../dispatch/message-text.mjs';
import { dispatchPrompt, ownerText, roleNotice } from '../dispatch/dispatch-fire.mjs';
import { EDIT_BUILDER, EDIT_SPEC_OWNER, HANDOFF, SIGN_POSTS, UNATTENDED, UNSIGNED, editClosedBuilder } from '../dispatch/session-lines.mjs';
import { rolesText } from '../dispatch/webhook/roles-text.mjs';
import { SESSION_RULES } from '../dispatch/session-rules.mjs';
import type { About, Summons } from '../dispatch/webhook/fire.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

/** The receiver's entry: the Lambda handler (infra/governor.cfn.yml). */
const RECEIVER = 'dispatch/webhook/handler.mjs';

/** How many words in a row make a sentence of governor's. */
const RUN = 6;

const URL_7 = 'https://github.com/acme/factory/issues/7';
const PR_9 = 'https://github.com/acme/factory/pull/9';
const ref = { number: 7, title: 'A ticket', url: URL_7 };
const pr = { number: 9, title: 'A change', url: PR_9 };
const author = { login: 't-d-d', kind: 'MEMBER' };

const ABOUTS: About[] = [
  { what: 'comment', ref, pr: false, open: true, url: `${URL_7}#c1`, author, excerpt: 'Hello.' },
  { what: 'comment', ref: pr, pr: true, open: true, url: `${PR_9}#c2`, author, excerpt: 'Hello.' },
  { what: 'review comment', ref: pr, head: 'b', url: `${PR_9}#r1`, author, path: 'a.mjs', line: 3, excerpt: 'Hello.' },
  { what: 'review', ref: pr, head: 'b', url: `${PR_9}#v1`, author, state: 'approved', excerpt: 'Hello.' },
  { what: 'push', ref: pr, head: 'b', by: 't-d-d', compare: `${PR_9}/compare` },
  { what: 'close', ref: pr, merged: true, by: 't-d-d' },
  { what: 'close', ref: pr, merged: false, by: 't-d-d' },
  { what: 'issue', ref, action: 'closed', by: 't-d-d', open: false },
  { what: 'edit', ref, by: 't-d-d' },
];

const SUMMONSES: Summons[] = [
  { what: 'comment', ref, pr: false, open: true, url: `${URL_7}#c1`, author, excerpt: 'Hello.' },
  { what: 'comment', ref: pr, pr: true, open: true, url: `${PR_9}#c2`, author, excerpt: 'Hello.' },
  { what: 'review comment', ref: pr, head: 'b', url: `${PR_9}#r1`, author, path: 'a.mjs', line: 3, excerpt: 'Hello.' },
  { what: 'review', ref: pr, head: 'b', url: `${PR_9}#v1`, author, state: 'approved', excerpt: 'Hello.' },
  { what: 'body', ref, labels: ['x'], author, excerpt: 'Hello.' },
];

const roles = { issue: 7, owner: 'https://claude.ai/code/session_01A', builders: ['https://claude.ai/code/session_01B'] };

/** One of each text a session reads, as the task writes it. */
const SAID: string[] = [
  UNATTENDED, SIGN_POSTS, UNSIGNED, HANDOFF, EDIT_SPEC_OWNER, EDIT_BUILDER, editClosedBuilder(7), SESSION_RULES,
  ...ABOUTS.map((about) => messageText(about, { deploys: { deployedLabels: true, targets: ['prod'] } })),
  ...ABOUTS.filter((a) => a.what === 'comment' && a.pr).map((about) => takeoverPrompt(about)),
  ...SUMMONSES.map((summons) => dispatchPrompt({ kind: 'dispatch', summons, on: 7, ticket: { state: 'open', labels: ['x'] } })),
  ...SUMMONSES.map((summons) => ownerText(summonsText(summons))),
  roleNotice({ issue: 7, assigner: 't-d-d', remark: null }),
  roleNotice({ issue: 7, remark: null }),
  dispatchPrompt({ kind: 'dispatch', scheduled: { workflowId: 1, runId: 2, branch: 'main', name: 'CI', conclusion: 'failure', url: 'https://github.com/acme/factory/actions/runs/2', commit: 'abcdef123456', path: '.github/workflows/ci.yml' } }),
  ...(['spec owner', 'builder', 'spec owner and builder'] as const).map((role) => rolesText(roles, { role, merged: false }, { duty: true })),
  ticketText({ what: 'edit', ref, by: 't-d-d' }, { roles, holder: { role: 'builder', merged: false }, state: 'open' }),
];

/** A text's runs of {@link RUN} words, outside quoted lines and away from links. */
const runsOf = (text: string): string[] => {
  const runs: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('>')) continue;
    // A link, a path or a number is a value the text names, and breaks a run.
    const words = line.split(/\s+/).map((w) => (/^[A-Za-z][A-Za-z'’,.:;-]*$/.test(w) && !/[/#]/.test(w) ? w : null));
    for (let i = 0; i + RUN <= words.length; i += 1) {
      const run = words.slice(i, i + RUN);
      if (run.every((w) => w !== null)) runs.push(run.join(' '));
    }
  }
  return runs;
};

/** Every string a module's code holds, each with its spaces folded: its literals and its template parts. */
const stringsOf = (path: string): string[] => {
  const strings: string[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as { type?: string, value?: unknown, cooked?: unknown };
    if (n.type === 'Literal' && typeof n.value === 'string') strings.push(n.value);
    if (n.type === 'TemplateElement') strings.push(String((n.value as { cooked?: string } | undefined)?.cooked ?? ''));
    for (const value of Object.values(node)) for (const child of Array.isArray(value) ? value : [value]) walk(child);
  };
  walk(acorn.parse(readFileSync(`${ROOT}${path}`, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' }));
  return strings.map((s) => s.replace(/\s+/g, ' '));
};

/** The runs of what a session reads that a module's strings hold. */
const heldIn = (path: string): string[] => {
  const strings = stringsOf(path);
  return [...new Set(SAID.flatMap(runsOf))].filter((run) => strings.some((s) => s.includes(run)));
};

describe('fitness: no module the receiver loads holds a sentence a session reads (ticket-roles.md)', () => {
  test('the sample finds the task\'s own sentences where the task writes them', () => {
    assert.ok(heldIn('dispatch/message-text.mjs').length > 10, 'the scan sees sentences in the task\'s writer');
    assert.ok(heldIn('dispatch/session-lines.mjs').length > 5, 'and in the fixed lines');
  });

  test('every module the receiver loads holds none', () => {
    const modules = [...importClosure(ROOT, RECEIVER)].filter((path) => path.endsWith('.mjs'));
    assert.ok(modules.includes('dispatch/webhook/route.mjs') && modules.includes('dispatch/webhook/fire.mjs'), modules.join(', '));
    for (const path of modules) assert.deepEqual(heldIn(path), [], `${path} holds what a session reads`);
  });
});
