import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { conflictMessage } from '../dispatch/conflicts.mjs';

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('the conflicts message', () => {
  test('the fallback session\'s name is cut on a character: an emoji at the cut is dropped whole, not split', () => {
    // "Conflicts #1 " is 13 units, so a title of of emoji puts unit 100 between the two halves of a pair.
    const title = '😀'.repeat(60);
    const { fallback } = conflictMessage({ pr: { number: 1, title, html_url: 'u1' }, base: 'main', head: 'c'.repeat(40), merged: { pr: 2, sha: 'd'.repeat(40) } });
    assert.ok(fallback.sessionName.length <= 100, `${fallback.sessionName.length} units`);
    assert.doesNotMatch(fallback.sessionName, LONE, 'no lone surrogate');
    assert.ok(fallback.sessionName.startsWith('Conflicts #1 😀'), fallback.sessionName);
  });
});
