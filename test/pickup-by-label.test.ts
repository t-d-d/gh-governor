/**
 * Pickup's `byLabel`: entries matched by label give a ready ticket its own
 * `model`, `effort` and `environment` (dispatch/repo-config.mjs). These
 * tests hold the file's shape and which setting a ticket's labels choose.
 * The claim that reads who added an entry's label is in
 * test/launch-plan.test.ts, and the three paths that pick a ticket up are
 * in test/dispatch-turn.test.ts.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readConfig, routedRunOf } from '../dispatch/repo-config.mjs';
import { repoServed } from '../dispatch/repos.mjs';
import { CONFIG_PATH } from '../dispatch/repo-config.mjs';

const LABELS = { ready: ['mode: afk'], claim: 'claimed', exclude: ['mode: human'] };
const HARD = { labels: ['size: hard'], runsOn: { model: 'claude-fable-5-2', effort: 'high' } };
const MAC = { labels: ['needs: mac'], runsOn: { environment: 'env_01MAC' } };

/** A file whose pickup holds the labels, `pickup` laid over them, and the rest of `over` at the top. */
const file = ({ pickup = {}, runsOn = {}, ...over }: Record<string, unknown> = {}) => JSON.stringify({
  runsOn: { environment: 'env_01ASK', ...(runsOn as object) },
  pickup: { ...LABELS, ...(pickup as object) },
  ...over,
});

const configOf = (text: string) => {
  const read = readConfig(text);
  assert.ok(read.ok, JSON.stringify(read));
  return read.config;
};

describe('pickup\'s byLabel in the config file', () => {
  test('a file may list entries, each with labels and a runsOn of model, effort and environment', () => {
    const config = configOf(file({ pickup: { byLabel: [HARD, MAC] } }));
    assert.deepEqual(config.pickup?.byLabel, [
      { labels: ['size: hard'], model: 'claude-fable-5-2', effort: 'high' },
      { labels: ['needs: mac'], environment: 'env_01MAC' },
    ]);
  });

  test('an entry naming a ready label, the claim label or an excluded label, in any case, makes the file invalid', () => {
    for (const named of ['mode: afk', 'MODE: AFK', 'claimed', 'Mode: Human']) {
      const read = readConfig(file({ pickup: { byLabel: [{ labels: [named], runsOn: { model: 'm' } }] } }));
      assert.ok(!read.ok, named);
      assert.match(read.fault, /pickup\.byLabel\.0\.labels/, named);
    }
  });

  test('an entry with no runsOn, or an empty one, makes the file invalid', () => {
    for (const entry of [{ labels: ['size: hard'] }, { labels: ['size: hard'], runsOn: {} }]) {
      const read = readConfig(file({ pickup: { byLabel: [entry] } }));
      assert.ok(!read.ok, JSON.stringify(entry));
      assert.match(read.fault, /pickup\.byLabel\.0/, JSON.stringify(entry));
    }
  });

  test('an entry takes no key beyond labels and runsOn, and its runsOn none beyond model, effort and environment', () => {
    assert.ok(!readConfig(file({ pickup: { byLabel: [{ ...HARD, prompt: 'x' }] } })).ok);
    assert.ok(!readConfig(file({ pickup: { byLabel: [{ labels: ['size: hard'], runsOn: { connectors: ['feed'] } }] } })).ok);
  });

  test('a file with no byLabel has none in its config', () => {
    assert.equal(configOf(file()).pickup?.byLabel, undefined);
  });
});

describe('routedRunOf: the run a ready ticket\'s labels choose', () => {
  const tuned = configOf(file({
    runsOn: { model: 'file-model', effort: 'medium' },
    pickup: { runsOn: { model: 'pickup-model' }, byLabel: [HARD, MAC] },
  }));

  test('a ticket matching an entry takes its model, its effort and its environment', () => {
    assert.equal(routedRunOf(tuned, ['size: hard']).model, 'claude-fable-5-2');
    assert.equal(routedRunOf(tuned, ['size: hard']).effort, 'high');
    assert.equal(routedRunOf(tuned, ['needs: mac']).environment, 'env_01MAC');
  });

  test('a key no matching entry names falls back to pickup\'s runsOn, then to the file\'s', () => {
    assert.deepEqual(routedRunOf(tuned, ['needs: mac']), { model: 'pickup-model', effort: 'medium', environment: 'env_01MAC' });
  });

  test('a ticket matching two entries takes each setting from the first that names it', () => {
    assert.deepEqual(routedRunOf(tuned, ['needs: mac', 'size: hard']), { model: 'claude-fable-5-2', effort: 'high', environment: 'env_01MAC' });
    const both = configOf(file({ pickup: { byLabel: [{ labels: ['a'], runsOn: { model: 'first' } }, { labels: ['b'], runsOn: { model: 'second', effort: 'low' } }] } }));
    assert.deepEqual(routedRunOf(both, ['b', 'a']), { model: 'first', effort: 'low' });
  });

  test('an entry\'s label matches in any case', () => {
    assert.equal(routedRunOf(tuned, ['SIZE: Hard']).model, 'claude-fable-5-2');
  });

  test('a ticket matching no entry, and a file with no byLabel, run on pickup\'s and the file\'s settings with no environment of their own', () => {
    assert.deepEqual(routedRunOf(tuned, ['enhancement']), { model: 'pickup-model', effort: 'medium' });
    assert.deepEqual(routedRunOf(configOf(file()), ['size: hard']), { model: 'claude-opus-5-5' });
  });
});

describe('an entry naming its environment', () => {
  const ENVIRONMENTS = JSON.parse(readFileSync('test/fixtures/environment-providers.json', 'utf8'));
  const reads = (text: string, logged: Array<Record<string, unknown>> = []) => ({
    owners: ['t-d-d'],
    repo: 't-d-d/a',
    log: (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); },
    token: async () => 'ghs_x',
    config: async (_repo: string, _token: string, path = CONFIG_PATH) => (path === CONFIG_PATH ? text : null),
    environments: async () => ENVIRONMENTS,
    environmentAliases: async () => '',
  });

  test('is served with the ID of the environment of that name', async () => {
    const served = await repoServed(reads(file({ pickup: { byLabel: [{ labels: ['needs: mac'], runsOn: { environment: 'acme' } }] } })));
    assert.equal(served?.config.pickup?.byLabel?.[0]?.environment, 'env_01FACTORY');
    assert.equal(served?.config.environment, 'env_01ASK');
  });

  test('a name matching nothing drops that entry and serves the repo with the rest of its file, naming the entry at error', async () => {
    const logged: Array<Record<string, unknown>> = [];
    const served = await repoServed(reads(file({ pickup: { byLabel: [HARD, { labels: ['needs: mac'], runsOn: { environment: 'nowhere' } }, { labels: ['needs: cloud'], runsOn: { environment: 'acme' } }] } }), logged));
    assert.ok(served, JSON.stringify(logged));
    assert.equal(served.config.environment, 'env_01ASK');
    assert.deepEqual(served.config.pickup?.byLabel, [
      { labels: ['size: hard'], model: 'claude-fable-5-2', effort: 'high' },
      { labels: ['needs: cloud'], environment: 'env_01FACTORY' },
    ]);
    assert.deepEqual(served.config.pickup?.dropped, [{ labels: ['needs: mac'], path: 'pickup.byLabel.1.runsOn.environment' }]);
    const invalid = logged.filter((l) => l.event === 'dispatch-config-invalid');
    assert.equal(invalid.length, 1);
    assert.equal(invalid[0]!.level, 'error');
    assert.match(String(invalid[0]!.fault), /^pickup\.byLabel\.1\.runsOn\.environment: no cloud environment is named "nowhere"/);
  });

  test('a bridge entry after a dropped one keeps its bridge mark', async () => {
    const served = await repoServed(reads(file({ pickup: { byLabel: [{ labels: ['needs: gone'], runsOn: { environment: 'nowhere' } }, { labels: ['needs: mac'], runsOn: { environment: 'my-mac' } }] } })));
    assert.deepEqual(served?.config.pickup?.byLabel, [{ labels: ['needs: mac'], environment: 'env_01MAC', bridge: true }]);
  });

  test('a file whose own environment matches nothing is still unserved', async () => {
    const logged: Array<Record<string, unknown>> = [];
    const served = await repoServed(reads(file({ runsOn: { environment: 'nowhere' }, pickup: { byLabel: [MAC] } }), logged));
    assert.equal(served, null);
    assert.match(String(logged.find((l) => l.event === 'dispatch-config-invalid')?.fault), /^environment: no cloud environment is named "nowhere"/);
  });
});

// A bridge's entry counts only where a repo admin added its label
// (`pickupRun`, dispatch/pickup.mjs), so the repo's read marks each entry
// whose environment the login's list gives `kind: bridge`.
describe('fitness: trust.md, an entry whose environment is a bridge is marked from the environment list', () => {
  const ENVIRONMENTS = JSON.parse(readFileSync('test/fixtures/environment-providers.json', 'utf8'));
  const reads = (text: string, environments: () => Promise<unknown> = async () => ENVIRONMENTS) => {
    const asked: string[] = [];
    return {
      asked,
      owners: ['t-d-d'],
      repo: 't-d-d/a',
      log: () => {},
      token: async () => 'ghs_x',
      config: async (_repo: string, _token: string, path = CONFIG_PATH) => (path === CONFIG_PATH ? text : null),
      environments: async () => { asked.push('environments'); return environments(); },
      environmentAliases: async () => '',
    };
  };
  const entries = (...environments: string[]) => file({ pickup: { byLabel: environments.map((environment, i) => ({ labels: [`route: ${i}`], runsOn: { environment } })) } });

  test('an entry giving a bridge\'s ID reads the list, and is marked a bridge', async () => {
    const r = reads(entries('env_01MAC'));
    const served = await repoServed(r);
    assert.deepEqual(r.asked, ['environments']);
    assert.deepEqual(served?.config.pickup?.byLabel?.[0], { labels: ['route: 0'], environment: 'env_01MAC', bridge: true });
  });

  test('an entry naming a bridge is marked one, and a cloud entry is not', async () => {
    const served = await repoServed(reads(entries('my-mac', 'acme', 'env_01ASKME')));
    assert.deepEqual(served?.config.pickup?.byLabel, [
      { labels: ['route: 0'], environment: 'env_01MAC', bridge: true },
      { labels: ['route: 1'], environment: 'env_01FACTORY' },
      { labels: ['route: 2'], environment: 'env_01ASKME' },
    ]);
  });

  // A session-create whose environment ID is not in the list falls back to
  // the list's first entry (dispatch/environment-list.mjs), which may be a
  // bridge, so an ID the list does not hold is judged as one.
  test('an entry giving an ID the list does not hold is marked a bridge', async () => {
    const served = await repoServed(reads(entries('env_01GONE')));
    assert.deepEqual(served?.config.pickup?.byLabel?.[0], { labels: ['route: 0'], environment: 'env_01GONE', bridge: true });
  });

  test('a failed list read refuses the repo for the turn, so none of its tickets is claimed', async () => {
    await assert.rejects(repoServed(reads(entries('env_01MAC'), async () => { throw new Error('GET /v1/environment_providers: 503'); })), /environment list/);
  });

  test('a file whose entries name no environment does not read the list', async () => {
    const r = reads(file({ pickup: { byLabel: [HARD] } }));
    await repoServed(r);
    assert.deepEqual(r.asked, []);
  });
});
