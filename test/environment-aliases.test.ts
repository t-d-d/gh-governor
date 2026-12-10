/**
 * Environment aliases: a repo's file may give `~name` in place of an
 * environment's name or ID, and the operator maps each repo's aliases in
 * the String parameter /governor/environment-aliases, so a public repo's
 * file need not show a machine's name (docs/serving-from-a-machine.md).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CONFIG_PATH, readConfig } from '../dispatch/repo-config.mjs';
import { repoServed } from '../dispatch/repos.mjs';
import { ENVIRONMENT_ALIASES, aliasMapOf } from '../scripts/lib/environment-aliases.mjs';

const ENVIRONMENTS = JSON.parse(readFileSync('test/fixtures/environment-providers.json', 'utf8'));
const LABELS = { ready: ['mode: afk'], claim: 'claimed' };

/** A file whose own environment is `environment`, with one `needs: mac` entry naming `routed` where given. */
const file = (environment: string, routed?: string) => JSON.stringify({
  runsOn: { environment },
  pickup: { ...LABELS, ...(routed === undefined ? {} : { byLabel: [{ labels: ['needs: mac'], runsOn: { environment: routed } }] }) },
});

type Logged = { event: string; [key: string]: unknown };

/** One repo's reads, its file `text`, and the parameter's text, `''` where the operator wrote none. */
const reads = (text: string, aliases: string | (() => Promise<string>) = '', repo = 't-d-d/a') => {
  const asked: string[] = [];
  const logged: Logged[] = [];
  return {
    asked,
    logged,
    repo,
    owners: ['t-d-d'],
    log: (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); },
    token: async () => 'ghs_x',
    config: async (_repo: string, _token: string, path = CONFIG_PATH) => (path === CONFIG_PATH ? text : null),
    environments: async () => { asked.push('environments'); return ENVIRONMENTS; },
    environmentAliases: async () => { asked.push('aliases'); return typeof aliases === 'string' ? aliases : aliases(); },
  };
};

/** The parameter's text, mapping `mac` for t-d-d/a to the fixture's bridge by name. */
const MAPPED = JSON.stringify({ 't-d-d/a': { mac: 'my-mac', cloud: 'env_01ASKME' } });

const invalidOf = (logged: Logged[]) => logged.find((l) => l.event === 'dispatch-config-invalid');

describe('the schema takes an environment alias', () => {
  test('`~` and a name of letters, digits, - and _, in the file\'s environment and in a byLabel entry\'s', () => {
    for (const alias of ['~mac', '~my-mac_2']) {
      assert.ok(readConfig(file(alias)).ok, alias);
      assert.ok(readConfig(file('env_01ASK', alias)).ok, alias);
    }
  });

  test('`~` alone, or with any other character, makes the file invalid, naming the key', () => {
    for (const alias of ['~', '~ma c', '~mac!', '~~mac']) {
      const own = readConfig(file(alias));
      assert.ok(!own.ok, alias);
      assert.match(own.fault, /^runsOn\.environment: an environment alias is ~ followed by letters, digits, - or _/, alias);
      const routed = readConfig(file('env_01ASK', alias));
      assert.ok(!routed.ok, alias);
      assert.match(routed.fault, /^pickup\.byLabel\.0\.runsOn\.environment: an environment alias/, alias);
    }
  });

  test('a name or an ID still reads as it did', () => {
    for (const environment of ['askme', 'env_01ASK', 'Mac: work ~ 2']) assert.ok(readConfig(file(environment)).ok, environment);
  });
});

describe('fitness: public-repo.md, a repo names its environment by an alias the operator maps', () => {
  test('an entry giving an alias mapped to a bridge launches on the bridge\'s ID, and is marked a bridge', async () => {
    const r = reads(file('env_01ASK', '~mac'), MAPPED);
    const served = await repoServed(r);
    assert.deepEqual(served?.config.pickup?.byLabel, [{ labels: ['needs: mac'], environment: 'env_01MAC', bridge: true }], JSON.stringify(r.logged));
  });

  test('the file\'s own environment may be an alias, mapped to a name or to an ID', async () => {
    assert.equal((await repoServed(reads(file('~cloud'), MAPPED)))?.config.environment, 'env_01ASKME');
    const byName = JSON.stringify({ 't-d-d/a': { home: 'acme' } });
    assert.equal((await repoServed(reads(file('~home'), byName)))?.config.environment, 'env_01FACTORY');
  });

  test('the parameter\'s repo key matches the repo in any case', async () => {
    const upper = JSON.stringify({ 'T-D-D/A': { mac: 'my-mac' } });
    assert.equal((await repoServed(reads(file('~mac'), upper)))?.config.environment, 'env_01MAC');
  });

  test('an entry\'s alias the parameter does not map for the repo drops that entry and serves the repo, naming the alias and no mapped value', async () => {
    const r = reads(file('env_01ASK', '~mac'), MAPPED, 't-d-d/b');
    const served = await repoServed(r);
    assert.ok(served, JSON.stringify(r.logged));
    assert.equal(served.config.environment, 'env_01ASK');
    assert.equal(served.config.pickup?.byLabel, undefined);
    assert.deepEqual(served.config.pickup?.dropped, [{ labels: ['needs: mac'], path: 'pickup.byLabel.0.runsOn.environment' }]);
    const invalid = invalidOf(r.logged);
    assert.equal(invalid?.repo, 't-d-d/b');
    assert.equal(invalid?.level, 'error');
    assert.match(String(invalid?.fault), /^pickup\.byLabel\.0\.runsOn\.environment: the environment alias "~mac" is not mapped for t-d-d\/b in \/governor\/environment-aliases/);
    assert.doesNotMatch(JSON.stringify(r.logged), /my-mac|env_01MAC/);
  });

  test('the file\'s own alias the parameter does not map leaves the repo unserved', async () => {
    const r = reads(file('~mac', 'env_01MAC'), MAPPED, 't-d-d/b');
    assert.equal(await repoServed(r), null);
    assert.match(String(invalidOf(r.logged)?.fault), /^environment: the environment alias "~mac" is not mapped for t-d-d\/b/);
  });

  test('an entry\'s alias with no parameter, or a parameter not in its shape, drops that entry with the alarm, and serves the repo', async () => {
    for (const text of ['', 'not json']) {
      const r = reads(file('env_01ASK', '~mac'), text);
      const served = await repoServed(r);
      assert.ok(served, text);
      assert.deepEqual(served.config.pickup?.dropped?.map((d) => d.labels), [['needs: mac']], text);
      const invalid = invalidOf(r.logged);
      assert.equal(invalid?.level, 'error', text);
      assert.match(String(invalid?.fault), /^pickup\.byLabel\.0\.runsOn\.environment: the environment alias "~mac"/, text);
    }
  });

  test('an alias mapped to a name the login\'s list does not hold leaves the repo unserved, never showing the name', async () => {
    const r = reads(file('~gone'), JSON.stringify({ 't-d-d/a': { gone: 'old-mac:a:0f0f' } }));
    assert.equal(await repoServed(r), null);
    assert.match(String(invalidOf(r.logged)?.fault), /^environment: the environment alias "~gone" names no one cloud environment in the login's list/);
    assert.doesNotMatch(JSON.stringify(r.logged), /old-mac/);
  });

  test('an alias with no parameter, or a parameter not in its shape, leaves the repo unserved with the same alarm', async () => {
    for (const [text, fault] of [
      ['', /no environment aliases are set: the operator writes \/governor\/environment-aliases/],
      ['not json', /\/governor\/environment-aliases is not JSON/],
      ['["t-d-d/a"]', /\/governor\/environment-aliases is not an object of repos/],
      [JSON.stringify({ 't-d-d/a': { mac: '' } }), /\/governor\/environment-aliases: t-d-d\/a's alias "mac" maps to no environment/],
      [JSON.stringify({ 't-d-d/a': { '~mac': 'my-mac' } }), /\/governor\/environment-aliases: t-d-d\/a's alias "~mac" is not letters, digits, - or _/],
      [JSON.stringify({ 't-d-d/a': { mac: '~other' } }), /t-d-d\/a's alias "mac" maps to another alias/],
      [JSON.stringify({ 't-d-d/a': { mac: 'my-mac' }, 'T-D-D/A': { mac: 'my-mac' } }), /T-D-D\/A is given twice, in different cases/],
    ] as const) {
      const r = reads(file('~mac'), text);
      assert.equal(await repoServed(r), null, text);
      assert.match(String(invalidOf(r.logged)?.fault), fault, text);
      assert.doesNotMatch(String(invalidOf(r.logged)?.fault), /my-mac/, text);
    }
  });

  test('a name without the ~ is a name, even where the parameter maps it as an alias', async () => {
    const r = reads(file('acme'), JSON.stringify({ 't-d-d/a': { acme: 'askme' } }));
    assert.equal((await repoServed(r))?.config.environment, 'env_01FACTORY');
    assert.ok(!r.asked.includes('aliases'), 'a file giving no alias never reads the parameter');
  });

  test('a file giving no alias is served without reading the parameter, even where that read would fail', async () => {
    const r = reads(file('askme', 'my-mac'), async () => { throw new Error('GetParameter: 500'); });
    assert.ok(await repoServed(r));
    assert.ok(!r.asked.includes('aliases'));
  });

  test('a failed read of the parameter leaves the repo unread that turn, never read as no parameter', async () => {
    const r = reads(file('~mac'), async () => { throw new Error('GetParameter: ThrottlingException'); });
    await assert.rejects(repoServed(r), (error: Error) => {
      assert.match(error.message, /environment aliases.*ThrottlingException/);
      return true;
    });
    assert.equal(invalidOf(r.logged), undefined);
    assert.ok(r.logged.some((l) => l.event === 'dispatch-environment-aliases-unread' && l.level === 'error'));
  });
});

describe('the parameter\'s shape', () => {
  test('an object of repos, each an object of aliases, each a name or an ID', () => {
    assert.deepEqual(aliasMapOf(MAPPED), { map: { 't-d-d/a': { mac: 'my-mac', cloud: 'env_01ASKME' } } });
    assert.deepEqual(aliasMapOf('{}'), { map: {} });
  });

  test('a repo key that is not owner/name is refused', () => {
    assert.match((aliasMapOf(JSON.stringify({ a: { mac: 'my-mac' } })) as { fault: string }).fault, /"a" is not a repo's owner\/name/);
  });

  test('is a String parameter under /governor/', () => {
    assert.equal(ENVIRONMENT_ALIASES, '/governor/environment-aliases');
  });
});

describe('an alias named as an object\'s own key', () => {
  test('`constructor` and `__proto__` map only where the parameter maps them', async () => {
    for (const alias of ['constructor', '__proto__', 'toString']) {
      const r = reads(file(`~${alias}`), JSON.stringify({ 't-d-d/a': { mac: 'my-mac' } }));
      assert.equal(await repoServed(r), null, alias);
      assert.match(String(invalidOf(r.logged)?.fault), /is not mapped for t-d-d\/a/, alias);
    }
    const proto = '{"t-d-d/a": {"__proto__": "my-mac"}}';
    assert.equal((await repoServed(reads(file('~__proto__'), proto)))?.config.environment, 'env_01MAC');
  });
});
