/**
 * The README's links. It is the page a reader lands on, and it points into
 * the docs, the examples and its own sections. A file that moves, or a
 * heading that is reworded, would leave a link that goes nowhere, so every
 * link that stays inside the repo has to resolve.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const readme = readFileSync(new URL('README.md', root), 'utf8');

/** The README with its fenced blocks taken out: a `#` line in one is no heading. */
const prose = readme.replace(/^ *```[\s\S]*?^ *```/gm, '');

/** Every link target in the README's prose, without its `<>` or title. */
const targets = [...prose.matchAll(/\]\(([^)\s]+)[^)]*\)/g)].map((match) => match[1] ?? '');

/** The anchor GitHub gives a heading: lower case, punctuation dropped, spaces to hyphens. */
const anchor = (heading: string): string =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .trim()
    .replace(/ /g, '-');

const anchors = new Set([...prose.matchAll(/^#{1,6} (.+)$/gm)].map((match) => anchor(match[1] ?? '')));

describe('README.md', () => {
  test('every relative link names a file or folder in the repo', () => {
    const relative = targets.filter((target) => !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('#'));
    assert.ok(relative.length > 0, 'finds relative links');
    const missing = relative.filter((target) => !existsSync(new URL(target.split('#')[0] ?? '', root)));
    assert.deepEqual(missing, []);
  });

  test('every link to one of its own sections names a heading', () => {
    const inPage = targets.filter((target) => target.startsWith('#')).map((target) => target.slice(1));
    assert.ok(inPage.length > 0, 'finds in-page links');
    assert.deepEqual(inPage.filter((name) => !anchors.has(name)), []);
  });
});
