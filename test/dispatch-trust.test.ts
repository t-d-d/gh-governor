/**
 * `trust.auto` (dispatch/trust.mjs): whose issues and PRs governor may set
 * going by itself, with no person choosing that ticket. Its routes are a
 * periodic's issue counts and listings, and the conflicts check. What each route does
 * with it is test/dispatch-turn.test.ts and
 * test/dispatch-periodics.test.ts; this pins the list as the file sets it.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG_PATH, readConfig } from '../dispatch/repo-config.mjs';
import * as trust from '../dispatch/trust.mjs';
import { AUTO, OWN_APP, RELAY, REVIEW, START, autoOf, fitsInside, lets, narrowedLists, relayOf, reviewOf, startNarrowed, startOf, taskOf, trustExposures } from '../dispatch/trust.mjs';
import { factoryFile } from './helpers/factory.ts';

const BASE = { runsOn: { environment: 'my-env' }, pickup: { ready: ['mode: afk'], claim: 'claimed' } };
const file = (over: Record<string, unknown>) => JSON.stringify({ ...BASE, ...over, pickup: { ...BASE.pickup, ...(over.pickup as Record<string, unknown> | undefined) } });
const config = (over: Record<string, unknown>) => {
  const read = readConfig(file(over));
  assert.ok(read.ok, JSON.stringify(read));
  return read.config;
};

describe('trust.auto in the config file', () => {
  test('unset, it is OWNER, MEMBER and COLLABORATOR', () => {
    assert.deepEqual([...AUTO], ['OWNER', 'MEMBER', 'COLLABORATOR']);
    for (const over of [{}, { trust: {} }, { pickup: { sweepHours: 3 } }]) assert.deepEqual(autoOf(config(over)), ['OWNER', 'MEMBER', 'COLLABORATOR'], JSON.stringify(over));
  });

  test('a file may set it, narrower or wider, by GitHub\'s author_association values', () => {
    assert.deepEqual(autoOf(config({ trust: { auto: ['OWNER'] } })), ['OWNER']);
    assert.deepEqual(autoOf(config({ trust: { auto: [] } })), [], 'an empty list: governor sets nothing going by itself');
    assert.deepEqual(autoOf(config({ trust: { auto: ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'], task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'] } })), ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);
    for (const auto of [['owner'], ['ANYONE'], 'OWNER', [1]]) assert.ok(!readConfig(file({ trust: { auto } })).ok, JSON.stringify(auto));
  });

  test('a bot\'s login in it passes the schema, with task naming it too', () => {
    assert.deepEqual(autoOf(config({ trust: { auto: ['OWNER', 'dependabot[bot]'], task: ['OWNER', 'dependabot[bot]'] } })), ['OWNER', 'dependabot[bot]']);
    assert.deepEqual(autoOf(config({ trust: { auto: ['OWNER', 'dependabot[bot]'] } })), ['OWNER', 'dependabot[bot]'], 'a bot\'s login is left aside by the chain');
  });

  test('a key trust does not know is refused', () => {
    assert.ok(!readConfig(file({ trust: { everyone: ['OWNER'] } })).ok);
  });

  test('set beside trust.task, it must sit inside it: auto ⊆ task', () => {
    const read = readConfig(file({ trust: { auto: ['OWNER', 'MEMBER'], task: ['OWNER'] } }));
    assert.ok(!read.ok);
    assert.match(read.fault, /trust\.auto/);
    assert.match(read.fault, /trust\.task/);
    assert.match(read.fault, /MEMBER/);
    assert.deepEqual(autoOf(config({ trust: { auto: ['OWNER'], task: ['OWNER', 'NONE'] } })), ['OWNER']);
  });

  test('unset, it is narrowed to fit a trust.task the file sets, never widened', () => {
    assert.deepEqual(autoOf(config({ trust: { task: ['OWNER'] } })), ['OWNER']);
    assert.deepEqual(narrowedLists(config({ trust: { task: ['OWNER'] } })), [{ list: 'auto', to: ['OWNER'] }]);
    assert.deepEqual(autoOf(config({ trust: { task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE'] } })), ['OWNER', 'MEMBER', 'COLLABORATOR'], 'a wider trust.task widens nothing');
    assert.deepEqual(narrowedLists(config({ trust: { task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE'] } })), []);
    assert.deepEqual(narrowedLists(config({ trust: { auto: ['OWNER'], task: ['OWNER'] } })), [], 'a list the file sets is not narrowed');
  });

  test('the factory is valid, and the retired pickup.by is refused as a key pickup does not know', () => {
    assert.ok(readConfig(factoryFile(CONFIG_PATH)).ok);
    for (const by of [['OWNER'], ['NONE']]) {
      const read = readConfig(file({ pickup: { by } }));
      assert.ok(!read.ok, JSON.stringify(by));
      assert.match(read.fault, /pickup: Unrecognized key: "by"/);
    }
  });
});

describe('whose issue or PR a list lets in', () => {
  test('by its author\'s association, NONE where none was read', () => {
    assert.equal(lets(AUTO, { association: 'OWNER' }), true);
    assert.equal(lets(AUTO, { association: 'NONE' }), false);
    assert.equal(lets(AUTO, {}), false);
    assert.equal(lets(['NONE'], {}), true);
  });

  test('a bot\'s is judged by its login, never by the association GitHub gave it', () => {
    assert.equal(lets(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'], { author: 'dependabot[bot]', association: 'CONTRIBUTOR' }), false);
    assert.equal(lets(['dependabot[bot]'], { author: 'dependabot[bot]', association: 'NONE' }), true);
    assert.equal(lets(['dependabot[bot]'], { author: 'renovate[bot]', association: 'NONE', bot: true }), false, 'another bot is not let in');
    assert.equal(lets(['NONE'], { author: 'renovate[bot]', association: 'NONE', bot: true }), false, 'nor is a bot let in by its association');
    assert.equal(lets(['NONE'], { author: 'mystery', association: 'NONE', bot: true }), false, 'a bot GitHub marks as one whose login lacks [bot] is no association either');
  });
});

describe('what a trust list the file widens exposes', () => {
  test('nothing at the defaults, nor where the file narrows', () => {
    assert.deepEqual(trustExposures(config({})), []);
    assert.deepEqual(trustExposures(config({ trust: { auto: ['OWNER'] } })), []);
  });

  test('auto beyond the three names the values and the routes it opens', () => {
    const [said, ...rest] = trustExposures(config({ trust: { auto: ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'NONE'], task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'NONE'] } }));
    // auto must sit inside task, so the task list the file widens says what it opens too.
    assert.equal(rest.length, 1);
    assert.match(String(rest[0]), /^trust\.task: /);
    assert.match(String(said), /^trust\.auto: /);
    assert.match(String(said), /CONTRIBUTOR and NONE/);
    for (const route of [/periodic/, /conflicts/]) assert.match(String(said), route);
    assert.doesNotMatch(String(said), /blocker closes/, 'a blocker\'s close sets nothing going by itself');
    assert.doesNotMatch(String(said), /cannot work/);
  });
});

describe('trust.relay in the config file', () => {
  test('unset, it is OWNER, MEMBER and COLLABORATOR, and lets no bot in', () => {
    assert.deepEqual([...RELAY], ['OWNER', 'MEMBER', 'COLLABORATOR']);
    for (const over of [{}, { trust: {} }, { trust: { auto: ['OWNER'] } }, { trust: { task: ['OWNER'] } }]) assert.deepEqual(relayOf(config(over)), ['OWNER', 'MEMBER', 'COLLABORATOR'], JSON.stringify(over));
    assert.equal(lets(relayOf(config({})), { author: 'coderabbitai[bot]', association: 'NONE', bot: true }), false);
  });

  test('a file may set it, narrower or wider, naming bots or not', () => {
    assert.deepEqual(relayOf(config({ trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR'] } })), ['OWNER', 'MEMBER', 'COLLABORATOR']);
    assert.deepEqual(relayOf(config({ trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'coderabbitai[bot]', 'NONE'] } })), ['OWNER', 'MEMBER', 'COLLABORATOR', 'coderabbitai[bot]', 'NONE']);
    for (const relay of [['owner'], ['ANYONE'], 'OWNER', [1]]) assert.ok(!readConfig(file({ trust: { relay } })).ok, JSON.stringify(relay));
  });

  test('auto and relay both set, auto wider, is refused, saying why', () => {
    const read = readConfig(file({ trust: { auto: ['OWNER', 'MEMBER', 'COLLABORATOR'], relay: ['OWNER', 'coderabbitai[bot]'] } }));
    assert.ok(!read.ok);
    assert.match(read.fault, /trust\.auto/);
    assert.match(read.fault, /trust\.relay/);
    assert.match(read.fault, /MEMBER, COLLABORATOR/);
  });

  test('task and relay both set, task wider, is refused: task within relay', () => {
    const read = readConfig(file({ trust: { relay: ['OWNER'], task: ['OWNER', 'NONE'] } }));
    assert.ok(!read.ok);
    assert.match(read.fault, /trust\.task/);
    assert.match(read.fault, /trust\.relay/);
    assert.match(read.fault, /NONE/);
  });

  test('a bot\'s login in relay breaks no chain: it is left aside', () => {
    assert.ok(readConfig(file({ trust: { auto: ['OWNER'], relay: ['OWNER', 'coderabbitai[bot]'], task: ['OWNER'] } })).ok);
  });

  test('auto set wider than an unset relay narrows nothing and is valid', () => {
    const wide = config({ trust: { auto: ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'], task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'] } });
    assert.deepEqual(relayOf(wide), [...RELAY]);
    assert.deepEqual(autoOf(wide), ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);
    assert.deepEqual(narrowedLists(wide), []);
  });

  test('a relay the file sets narrows an unset auto and an unset task, never widens them', () => {
    const narrow = config({ trust: { relay: ['OWNER', 'coderabbitai[bot]'] } });
    assert.deepEqual(autoOf(narrow), ['OWNER']);
    assert.deepEqual(taskOf(narrow), ['OWNER']);
    assert.deepEqual(narrowedLists(narrow), [{ list: 'auto', to: ['OWNER'] }, { list: 'task', to: ['OWNER'] }]);
    assert.deepEqual(fitsInside(narrow, 'auto'), ['trust.relay']);
    assert.deepEqual(fitsInside(narrow, 'task'), ['trust.relay']);
    const wide = config({ trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'coderabbitai[bot]', 'NONE'] } });
    assert.deepEqual(autoOf(wide), [...AUTO]);
    assert.deepEqual(taskOf(wide), ['OWNER', 'MEMBER', 'COLLABORATOR']);
    assert.deepEqual(narrowedLists(wide), []);
  });

  test('trust.task the file sets is the task list', () => {
    assert.deepEqual(taskOf(config({ trust: { task: ['OWNER', 'NONE'] } })), ['OWNER', 'NONE']);
    assert.deepEqual(taskOf(config({})), ['OWNER', 'MEMBER', 'COLLABORATOR']);
    assert.deepEqual(fitsInside(config({ trust: { task: ['OWNER'] } }), 'auto'), ['trust.task']);
  });

  test('a file valid before relay stays valid', () => {
    for (const over of [{}, { trust: { task: ['NONE'] } }, { trust: { auto: ['OWNER'], task: ['OWNER', 'CONTRIBUTOR'] } }]) assert.ok(readConfig(file(over)).ok, JSON.stringify(over));
  });
});

describe('governor\'s own App', () => {
  test('passes every list, whatever bots it names', () => {
    const own = { author: 'governor-app[bot]', association: 'NONE', bot: true, own: true };
    for (const list of [[], ['OWNER'], [...RELAY], [...AUTO]]) assert.equal(lets(list, own), true, JSON.stringify(list));
    assert.equal(lets(['OWNER'], { ...own, own: false }), false);
  });
});

describe('what a relay the file widens exposes', () => {
  test('nothing for the default, nor a narrower list', () => {
    assert.deepEqual(trustExposures(config({ trust: { relay: ['OWNER'] } })), []);
  });

  test('relay beyond the three says whose text reaches a running session', () => {
    const [said, ...rest] = trustExposures(config({ trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE'] } }));
    assert.deepEqual(rest, []);
    assert.match(String(said), /^trust\.relay: /);
    assert.match(String(said), /NONE/);
    assert.match(String(said), /running session/);
    assert.match(String(said), /session link/);
    assert.doesNotMatch(String(said), /cannot work/);
  });

  test('a bot a relay names gets a line of its own, warning of a bot that quotes strangers\' issues', () => {
    const said = trustExposures(config({ trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'coderabbitai[bot]', 'other[bot]'] } }));
    assert.equal(said.length, 2, JSON.stringify(said));
    assert.match(String(said[0]), /^trust\.relay: lets in coderabbitai\[bot\]/);
    assert.match(String(said[0]), /quotes? .*strangers?'? issues/i);
    assert.match(String(said[1]), /^trust\.relay: lets in other\[bot\]/);
  });

  test('each bot each list names gets its own line, saying what that list opens to it', () => {
    const said = trustExposures(config({ trust: { auto: ['OWNER', 'dependabot[bot]'], task: ['OWNER', 'dependabot[bot]'], relay: ['OWNER', 'dependabot[bot]'], review: ['OWNER', 'dependabot[bot]'] } }));
    assert.deepEqual(said.map((l) => l.split(':')[0]), ['trust.auto', 'trust.task', 'trust.relay', 'trust.review']);
    for (const line of said) assert.match(line, /lets in dependabot\[bot\]/);
    assert.match(String(said[0]), /periodic/);
    assert.match(String(said[1]), /ready label/);
    assert.match(String(said[3]), /merges/);
  });

  test('governor\'s own App is named as passing every list, and never listed', () => {
    assert.match(OWN_APP, /own App passes every list/);
  });
});

describe('trust.task in the config file', () => {
  test('unset, it is OWNER, MEMBER and COLLABORATOR', () => {
    for (const over of [{}, { trust: {} }, { trust: { auto: ['OWNER'] } }]) assert.deepEqual(taskOf(config(over)), ['OWNER', 'MEMBER', 'COLLABORATOR'], JSON.stringify(over));
  });

  test('a file may set it, narrower or wider', () => {
    assert.deepEqual(taskOf(config({ trust: { task: ['OWNER'] } })), ['OWNER']);
    assert.deepEqual(taskOf(config({ trust: { task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'] } })), ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);
    for (const task of [['owner'], ['ANYONE'], 'OWNER', [1]]) assert.ok(!readConfig(file({ trust: { task } })).ok, JSON.stringify(task));
  });

  test('a bot\'s login in it passes the schema', () => {
    assert.deepEqual(taskOf(config({ trust: { task: ['OWNER', 'dependabot[bot]'] } })), ['OWNER', 'dependabot[bot]']);
  });

  test('nothing reads pickup.by: the task list is trust.task alone', () => {
    assert.equal('taskSet' in trust, false);
    assert.equal('taskKey' in trust, false);
    const hand = { pickup: { by: ['OWNER', 'NONE'] } } as never;
    assert.deepEqual(taskOf(hand), ['OWNER', 'MEMBER', 'COLLABORATOR'], 'a pickup.by no file can hold is not read');
    assert.deepEqual(fitsInside(hand, 'auto'), []);
  });

  test('pickup.by, the retired name of trust.task, is refused, alone or beside it', () => {
    for (const over of [{ pickup: { by: ['OWNER'] } }, { trust: { task: ['OWNER'] }, pickup: { by: ['OWNER'] } }]) {
      const read = readConfig(file(over));
      assert.ok(!read.ok, JSON.stringify(over));
      assert.match(read.fault, /pickup: Unrecognized key: "by"/, JSON.stringify(over));
    }
  });

  test('a trust.task the file sets, wider or narrower, stays valid and fits auto inside it', () => {
    for (const task of [['OWNER', 'CONTRIBUTOR', 'NONE'], ['OWNER']]) {
      const read = config({ trust: { task } });
      assert.deepEqual(taskOf(read), task);
      assert.deepEqual(fitsInside(read, 'auto'), ['trust.task']);
    }
  });

  test('set beside auto and relay, it holds the chain auto ⊆ task ⊆ relay', () => {
    const wideAuto = readConfig(file({ trust: { auto: ['OWNER', 'MEMBER'], task: ['OWNER'] } }));
    assert.ok(!wideAuto.ok);
    assert.match(wideAuto.fault, /trust\.auto/);
    assert.match(wideAuto.fault, /trust\.task/);
    const wideTask = readConfig(file({ trust: { task: ['OWNER', 'NONE'], relay: ['OWNER', 'coderabbitai[bot]'] } }));
    assert.ok(!wideTask.ok);
    assert.match(wideTask.fault, /trust\.task/);
    assert.match(wideTask.fault, /trust\.relay/);
    assert.match(wideTask.fault, /NONE/);
    assert.ok(readConfig(file({ trust: { auto: ['OWNER'], task: ['OWNER', 'MEMBER'], relay: ['OWNER', 'MEMBER', 'coderabbitai[bot]'] } })).ok);
  });

  test('a task the file sets narrows an unset auto, and an unset task is narrowed to fit a set relay', () => {
    const narrow = config({ trust: { task: ['OWNER'] } });
    assert.deepEqual(autoOf(narrow), ['OWNER']);
    assert.deepEqual(fitsInside(narrow, 'auto'), ['trust.task']);
    assert.deepEqual(narrowedLists(narrow), [{ list: 'auto', to: ['OWNER'] }]);
    assert.deepEqual(narrowedLists(config({ trust: { task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE'] } })), [], 'a wider task widens nothing');
    assert.deepEqual(narrowedLists(config({ trust: { relay: ['OWNER'] } })).find((n) => n.list === 'task'), { list: 'task', to: ['OWNER'] });
  });
});

describe('what a task the file widens exposes', () => {
  test('nothing for the default nor a narrower list', () => {
    assert.deepEqual(trustExposures(config({ trust: { task: ['OWNER'] } })), []);
    assert.deepEqual(trustExposures(config({ trust: { task: ['OWNER', 'MEMBER', 'COLLABORATOR'] } })), []);
  });

  test('task beyond the three says whose issues and PRs work may be about', () => {
    const [said, ...rest] = trustExposures(config({ trust: { task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'] } }));
    assert.deepEqual(rest, []);
    assert.match(String(said), /^trust\.task: lets in CONTRIBUTOR authors/);
    assert.match(String(said), /ready/);
    assert.match(String(said), /@gov/);
    assert.doesNotMatch(String(said), /cannot work/);
  });
});

describe('trust.start in the config file', () => {
  test('unset, it is OWNER, MEMBER and COLLABORATOR, and not narrowed', () => {
    assert.deepEqual([...START], ['OWNER', 'MEMBER', 'COLLABORATOR']);
    for (const over of [{}, { trust: {} }, { trust: { relay: ['OWNER'] } }, { trust: { task: ['OWNER'] } }]) {
      assert.deepEqual(startOf(config(over)), ['OWNER', 'MEMBER', 'COLLABORATOR'], JSON.stringify(over));
      assert.equal(startNarrowed(config(over)), false, JSON.stringify(over));
    }
  });

  test('a file may narrow it', () => {
    assert.deepEqual(startOf(config({ trust: { start: ['OWNER'] } })), ['OWNER']);
    assert.equal(startNarrowed(config({ trust: { start: ['OWNER'] } })), true);
    assert.equal(startNarrowed(config({ trust: { start: ['COLLABORATOR', 'MEMBER', 'OWNER'] } })), false, 'the three in any order narrow nothing');
  });

  test('any value beyond the three is refused, saying why', () => {
    for (const value of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN', 'NONE', 'dependabot[bot]']) {
      const read = readConfig(file({ trust: { start: ['OWNER', value] } }));
      assert.ok(!read.ok, value);
      assert.match(read.fault, /trust\.start/, value);
      assert.match(read.fault, /OWNER, MEMBER and COLLABORATOR/, value);
    }
  });

  test('an empty start is refused: nobody could set work going', () => {
    assert.ok(!readConfig(file({ trust: { start: [] } })).ok);
  });

  test('start sits outside the chain: it narrows no other list, and the check warns of nothing', () => {
    const narrowed = config({ trust: { start: ['OWNER'] } });
    assert.deepEqual([autoOf(narrowed), taskOf(narrowed), relayOf(narrowed)], [['OWNER', 'MEMBER', 'COLLABORATOR'], ['OWNER', 'MEMBER', 'COLLABORATOR'], [...RELAY]]);
    assert.deepEqual(narrowedLists(narrowed), []);
    assert.deepEqual(trustExposures(narrowed), []);
  });
});

describe('trust.review in the config file', () => {
  test('unset, it is OWNER, MEMBER and COLLABORATOR, whatever the other lists say', () => {
    assert.deepEqual([...REVIEW], ['OWNER', 'MEMBER', 'COLLABORATOR']);
    for (const over of [{}, { trust: {} }, { trust: { relay: ['OWNER'] } }, { trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'coderabbitai[bot]', 'NONE'] } }, { trust: { task: ['OWNER', 'NONE'] } }]) {
      assert.deepEqual(reviewOf(config(over)), ['OWNER', 'MEMBER', 'COLLABORATOR'], JSON.stringify(over));
    }
  });

  test('a file may set it, narrower or wider, naming bots or not', () => {
    assert.deepEqual(reviewOf(config({ trust: { review: ['OWNER'] } })), ['OWNER']);
    assert.deepEqual(reviewOf(config({ trust: { review: ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE', 'dependabot[bot]'] } })), ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE', 'dependabot[bot]']);
    for (const review of [['owner'], ['ANYONE'], 'OWNER', [1]]) assert.ok(!readConfig(file({ trust: { review } })).ok, JSON.stringify(review));
  });

  test('relay and review both set, relay wider, is refused, saying why', () => {
    const read = readConfig(file({ trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'coderabbitai[bot]', 'NONE'], review: ['OWNER', 'MEMBER', 'COLLABORATOR'] } }));
    assert.ok(!read.ok);
    assert.match(read.fault, /trust\.relay/);
    assert.match(read.fault, /trust\.review/);
    assert.match(read.fault, /NONE/);
  });

  test('task or auto set wider than a set review is refused too: the chain runs to review', () => {
    for (const over of [{ trust: { task: ['OWNER', 'NONE'], review: ['OWNER'] } }, { trust: { task: ['OWNER', 'NONE'], review: ['OWNER'] } }, { trust: { auto: ['OWNER', 'MEMBER'], review: ['OWNER'] } }]) {
      const read = readConfig(file(over));
      assert.ok(!read.ok, JSON.stringify(over));
      assert.match(read.fault, /trust\.review/, JSON.stringify(over));
    }
  });

  test('a bot\'s login in relay breaks no chain with review: it is left aside', () => {
    assert.ok(readConfig(file({ trust: { relay: ['OWNER', 'coderabbitai[bot]'], review: ['OWNER'] } })).ok);
  });

  test('a review the file sets narrows an unset relay, task and auto, and never widens them', () => {
    const narrow = config({ trust: { review: ['OWNER'] } });
    assert.deepEqual(relayOf(narrow), ['OWNER']);
    assert.deepEqual(taskOf(narrow), ['OWNER']);
    assert.deepEqual(autoOf(narrow), ['OWNER']);
    assert.deepEqual(narrowedLists(narrow), [{ list: 'auto', to: ['OWNER'] }, { list: 'task', to: ['OWNER'] }, { list: 'relay', to: ['OWNER'] }]);
    assert.deepEqual(fitsInside(narrow, 'relay'), ['trust.review']);
    assert.deepEqual(fitsInside(narrow, 'task'), ['trust.review']);
    assert.deepEqual(fitsInside(narrow, 'auto'), ['trust.review']);
    const wide = config({ trust: { review: ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE'] } });
    assert.deepEqual(relayOf(wide), [...RELAY]);
    assert.deepEqual(taskOf(wide), ['OWNER', 'MEMBER', 'COLLABORATOR']);
    assert.deepEqual(autoOf(wide), [...AUTO]);
    assert.deepEqual(narrowedLists(wide), []);
  });

  test('a relay set wider than an unset review narrows nothing and is valid', () => {
    const wide = config({ trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'coderabbitai[bot]', 'NONE'] } });
    assert.deepEqual(reviewOf(wide), [...REVIEW]);
    assert.deepEqual(narrowedLists(wide), []);
  });

  test('a file valid before review stays valid', () => {
    for (const over of [{}, { trust: { task: ['NONE'] } }, { trust: { auto: ['OWNER'], task: ['OWNER', 'CONTRIBUTOR'], relay: ['OWNER', 'CONTRIBUTOR', 'NONE'] } }, { trust: { start: ['OWNER'] } }]) {
      assert.ok(readConfig(file(over)).ok, JSON.stringify(over));
    }
  });
});

describe('what a review the file widens exposes', () => {
  test('nothing for the default nor a narrower list', () => {
    assert.deepEqual(trustExposures(config({ trust: { review: ['OWNER'] } })), []);
    assert.deepEqual(trustExposures(config({ trust: { review: ['OWNER', 'MEMBER', 'COLLABORATOR'] } })), []);
  });

  test('review beyond the three says whose pull requests the PR review reads, and that a pass may merge them', () => {
    const [said, ...rest] = trustExposures(config({ trust: { review: ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE'] } }));
    assert.deepEqual(rest, []);
    assert.match(String(said), /^trust\.review: lets in NONE authors/);
    assert.match(String(said), /PR review/);
    assert.match(String(said), /merge/);
    assert.doesNotMatch(String(said), /cannot work/);
  });
});

describe('fitness: a trust list names each bot it lets in by login, and BOT is no value (trust.md)', () => {
  const LISTS = ['start', 'auto', 'task', 'relay', 'review'];

  test('BOT in any list fails the schema, and the fault says to name the bot', () => {
    for (const list of LISTS) {
      const read = readConfig(file({ trust: { [list]: ['OWNER', 'BOT'] } }));
      assert.ok(!read.ok, list);
      assert.match(read.fault, new RegExp(`trust\\.${list}`), list);
      assert.match(read.fault, /name each bot by its login/, list);
    }
  });

  test('a value that is neither a kind of author nor a bot\'s login fails the schema', () => {
    for (const list of LISTS) {
      for (const value of ['octocat', 'owner', '[bot]', 'two words[bot]', 'dependabot[bot] ']) {
        assert.ok(!readConfig(file({ trust: { [list]: ['OWNER', value] } })).ok, `${list}: ${value}`);
      }
    }
  });

  test('a bot\'s login is lower case, as GitHub matches logins in any case, and a bot is judged by its login in lower case', () => {
    assert.ok(!readConfig(file({ trust: { relay: ['OWNER', 'CodeRabbitAI[bot]'] } })).ok);
    assert.equal(lets(['coderabbitai[bot]'], { author: 'CodeRabbitAI[bot]', association: 'NONE', bot: true }), true);
    assert.equal(lets(['copilot[bot]'], { author: 'Copilot', association: 'NONE', bot: true }), true);
  });

  test('a bot\'s login passes in every list but start', () => {
    for (const list of ['auto', 'task', 'relay', 'review']) assert.ok(readConfig(file({ trust: { [list]: ['OWNER', 'dependabot[bot]'] } })).ok, list);
    assert.ok(!readConfig(file({ trust: { start: ['OWNER', 'dependabot[bot]'] } })).ok);
  });
});
