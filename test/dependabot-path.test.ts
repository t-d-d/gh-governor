/**
 * Governor keeps no review path of its own for Dependabot: a bot's pull
 * request is read by `trust.review` like any author's, so no dispatcher file
 * names it.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DISPATCH = join(import.meta.dirname, '..', 'dispatch');

describe('the dispatcher has no Dependabot path', () => {
  test('no file under dispatch/ names dependabot', () => {
    const naming = readdirSync(DISPATCH, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.includes('node_modules'))
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => /dependabot/i.test(readFileSync(path, 'utf8')));
    assert.deepEqual(naming, []);
  });
});
