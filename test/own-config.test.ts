/**
 * This repo's own config file, `.github/governor.json`, as governor reads
 * it: the file a pull request here changes is the one the deployed task
 * serves this repo by, so a fault in it stops every session here.
 *
 * Its `mode` issue review readies a ticket with no person reading it, so
 * its labels are held to pickup's: a `success` readies, no other conclusion
 * does, and a ticket a person holds is never read.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { CONFIG_PATH, readConfig, resolveFiles, turnsOn } from '../dispatch/repo-config.mjs';

const root = new URL('../', import.meta.url);
const text = (path: string) => (existsSync(new URL(path, root)) ? readFileSync(new URL(path, root), 'utf8') : null);
const raw = JSON.parse(text(CONFIG_PATH) ?? '{}');
const lower = (labels: string[]) => labels.map((label) => label.toLowerCase()).sort();

describe('this repo\'s own config file', () => {
  test('reads under the schema, and every prompt file it names resolves', async () => {
    const read = readConfig(text(CONFIG_PATH) ?? '');
    assert.ok(read.ok, read.ok ? '' : read.fault);
    const resolved = await resolveFiles(read.config, async (path) => text(path));
    assert.ok(resolved.ok, resolved.ok ? '' : resolved.fault);
  });

  test('turns the issue reviews on, with one review named mode and its own checklist', () => {
    const read = readConfig(text(CONFIG_PATH) ?? '');
    assert.ok(read.ok);
    assert.ok(turnsOn(read.config, 'issueReviews'));
    assert.deepEqual(Object.keys(raw.issueReviews.reviews), ['mode']);
    assert.deepEqual(raw.issueReviews.reviews.mode.prompt, { file: '.github/issue-review/mode.md' });
  });

  test('a success adds exactly pickup\'s ready labels, and no other conclusion names one', () => {
    const { conclusions } = raw.issueReviews.reviews.mode;
    const ready = lower(raw.pickup.ready);
    assert.deepEqual(lower(conclusions.success), ready);
    for (const label of lower([...conclusions.failure, ...conclusions.neutral])) assert.ok(!ready.includes(label), `${label} is a ready label`);
    assert.ok(conclusions.failure.length > 0 && conclusions.neutral.length > 0, 'a ticket that waits says for whom');
  });

  test('the review skips a claimed ticket and every ticket pickup excludes', () => {
    const skipped = lower(raw.issueReviews.reviews.mode.when.exclude);
    for (const label of lower([raw.pickup.claim, ...raw.pickup.exclude])) assert.ok(skipped.includes(label), `the review reads a ticket labelled ${label}`);
  });

  test('the review reads only tickets by authors governor sets going by itself', () => {
    assert.equal(raw.issueReviews.reviews.mode.when.by, undefined);
    assert.equal(raw.trust, undefined);
  });
});
