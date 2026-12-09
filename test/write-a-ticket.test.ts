/**
 * The issue templates (.github/ISSUE_TEMPLATE/) and the `write-a-ticket`
 * skill that reads them. The skill holds no copy of a template: it pulls both
 * in with one command when it loads, the way `constraints` pulls in its
 * catalogue, so a template edited in the browser's chooser and the skill a
 * session runs cannot drift.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

const SKILL = '.claude/skills/write-a-ticket/SKILL.md';
const TEMPLATES: Record<string, string> = {
  '.github/ISSUE_TEMPLATE/bug.md': 'type: bug',
  '.github/ISSUE_TEMPLATE/enhancement.md': 'type: enhancement',
};
const SECTIONS = ['## Why', '## Change', '## Acceptance criteria'];

/** The front matter between the opening `---` lines, or undefined. */
const frontOf = (text: string) => /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];

/** The commands a skill runs when it loads: each line that is `!` and a backquoted command. */
const commandsOf = (text: string) => [...text.matchAll(/^!`(.+)`$/gm)].map((m) => m[1] ?? '');

/** The repo paths a command names. */
const pathsIn = (command: string) => command.split(/\s+/).filter((word) => /^[\w.-]+(\/[\w.-]+)+$/.test(word));

describe('the issue templates', () => {
  for (const [path, label] of Object.entries(TEMPLATES)) {
    test(`${path} applies ${label} and holds Parent PRD, Found while building, Why, Change and Acceptance criteria, in order`, () => {
      const text = read(path);
      const front = frontOf(text);
      assert.ok(front, 'opens with front matter');
      assert.match(front, /^name: .+/m);
      assert.match(front, /^about: .+/m);
      assert.match(front, new RegExp(`^labels: '${label}'$`, 'm'));
      const body = text.slice(text.indexOf('\n---\n') + 5);
      const order = ['Parent PRD:', 'Found while building:', ...SECTIONS].map((mark) => {
        const at = body.search(new RegExp(`^${mark}`, 'm'));
        assert.ok(at >= 0, `holds ${mark}`);
        return at;
      });
      assert.deepEqual(order, [...order].sort((a, b) => a - b), 'in order');
      assert.deepEqual([...body.matchAll(/^## (.+)$/gm)].map((m) => `## ${m[1]}`), SECTIONS, 'no other section');
      assert.doesNotMatch(body, /block/i, 'no section or line for blockers: a blocker is a native link');
    });
  }

  test('the bug template\'s Why asks what goes wrong, for whom, and where it was seen', () => {
    const body = read('.github/ISSUE_TEMPLATE/bug.md');
    const why = /^## Why\n([\s\S]*?)^## /m.exec(body)?.[1] ?? '';
    assert.match(why, /goes wrong/);
    assert.match(why, /whom/);
    assert.match(why, /seen/);
  });
});

describe('the write-a-ticket skill', () => {
  test('pulls both templates in with one command, allows exactly that command, and says what to do when it did not run', () => {
    const text = read(SKILL);
    const front = frontOf(text);
    assert.ok(front, 'opens with front matter');
    assert.match(front, /^name: write-a-ticket$/m);
    assert.match(front, /^description: .+/m);
    const commands = commandsOf(text);
    assert.equal(commands.length, 1, 'one command');
    assert.deepEqual(pathsIn(commands[0] ?? '').sort(), Object.keys(TEMPLATES).sort(), 'the command reads both templates');
    const allowed = /^allowed-tools: (.+)$/m.exec(front)?.[1] ?? '';
    assert.equal(allowed, `Bash(${commands[0]})`, 'allows the exact command and nothing else');
    assert.match(text, /the command did not run/);
  });

  test('holds no copy of a template', () => {
    const text = read(SKILL);
    assert.doesNotMatch(text, /^(Parent PRD|Found while building):/m);
    assert.doesNotMatch(text, /^## (Why|Change|Acceptance criteria)$/m);
  });

  test('every file the command reads exists, and run from the repo root it prints each template whole', () => {
    const command = commandsOf(read(SKILL))[0] ?? '';
    for (const path of pathsIn(command)) assert.ok(existsSync(new URL(path, root)), `${path} exists`);
    const out = execFileSync('bash', ['-c', command], { cwd: fileURLToPath(root), encoding: 'utf8' });
    for (const path of Object.keys(TEMPLATES)) assert.ok(out.includes(read(path).trim()), `prints ${path}`);
  });

  test('tells a session to fill every section, strip the comments, link a blocker natively, and sign the body', () => {
    const text = read(SKILL);
    assert.match(text, /every section/);
    assert.match(text, /comment/);
    assert.match(text, /blocked-by link/);
    assert.match(text, /claude\.ai\/code\/session_/);
  });
});

describe('who runs it, and what the ready review makes of it', () => {
  test('CLAUDE.md tells a session to run write-a-ticket before it raises an issue', () => {
    const issues = /^## Issues\n([\s\S]*?)^## /m.exec(read('CLAUDE.md'))?.[1] ?? '';
    assert.match(issues, /`write-a-ticket`/);
  });

  test('the ready review leaves for a person a ticket whose Found while building line names three or more tickets', () => {
    const mode = read('.github/issue-review/mode.md');
    const waits = /^## A ticket that waits for a person\n([\s\S]*?)^## /m.exec(mode)?.[1] ?? '';
    assert.match(waits, /`Found while building:` line names three or more tickets/);
  });
});
