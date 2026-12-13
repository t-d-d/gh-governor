/**
 * The directions an agent follows to set a repo up or add a loop
 * (examples/setup.md). The file is written to an agent working in the repo
 * being set up. It points at the starter kit and the loop folders, so every
 * path under `examples/` it names has to exist, and it maps the repo's labels
 * to the roles the ticket workflow's table names, so it names each of them.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import yaml from 'js-yaml';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const SETUP = 'examples/setup.md';
const text = () => read(SETUP);

/** The text after `marker`, up to `end` where given. */
const between = (body: string, marker: string, end?: string): string => {
  const at = body.indexOf(marker);
  assert.ok(at >= 0, `finds ${marker}`);
  const rest = body.slice(at + marker.length);
  return end === undefined ? rest : rest.split(end)[0] ?? '';
};

/** The first cell of each row in the ticket workflow's roles table, up to any colon. */
const roles = (): string[] => {
  const readme = read('examples/loops/ticket-workflow/README.md');
  const table = between(readme, '## The roles', '\n## ');
  return table
    .split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('| Role') && !line.startsWith('|---'))
    .map((line) => (line.split('|')[1] ?? '').trim().split(':')[0] ?? '');
};

describe('examples/setup.md', () => {
  test('exists', () => {
    assert.ok(existsSync(new URL(SETUP, root)), SETUP);
  });

  test('every path under examples/ it names exists', () => {
    const paths = [...text().matchAll(/examples\/[\w./-]*[\w/]/g)].map((m) => m[0]);
    assert.ok(paths.length > 0, 'names some path under examples/');
    for (const path of new Set(paths)) assert.ok(existsSync(new URL(path, root)), path);
  });

  test('every relative link it holds points at a file that exists', () => {
    const links = [...text().matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? '').filter((href) => !/^[a-z]+:/i.test(href));
    assert.ok(links.length > 0, 'holds some relative link');
    for (const href of new Set(links)) assert.ok(existsSync(new URL(href.split('#')[0] ?? '', new URL(SETUP, root))), href);
  });

  test('adding a loop turns on the sections the loop\'s README says it needs', () => {
    const addLoop = between(text(), '## Add one loop');
    assert.ok(addLoop.includes('"What it needs"'), 'points at the README\'s "What it needs" section');
    assert.ok(addLoop.includes('heartbeat'), 'names the heartbeat the backlog review needs');
  });

  test('names every role in the ticket workflow\'s table', () => {
    const names = roles();
    assert.equal(names.length, 6, `the table has six roles: ${names.join(', ')}`);
    for (const role of names) assert.ok(text().includes(role), role);
  });

  test('covers both jobs: setting a repo up and adding one loop', () => {
    const body = text();
    assert.match(body, /^## Set a repo up$/m);
    assert.match(body, /^## Add one loop$/m);
    const setUp = between(body, '## Set a repo up', '## Add one loop');
    for (const part of ['labels', 'default branch', 'pickup', 'prMessages', 'config-check.yml', 'runsOn.environment', 'pull request']) {
      assert.ok(setUp.includes(part), `setting a repo up names ${part}`);
    }
    const addLoop = between(body, '## Add one loop');
    for (const part of ['skill', 'entry.json', 'pull request']) {
      assert.ok(addLoop.includes(part), `adding a loop names ${part}`);
    }
  });

  test('setting a repo up opens the pull request with SET-ME, then asks for the environment and each new label, and acts on the answers', () => {
    const setUp = between(text(), '## Set a repo up', '## Add one loop');
    assert.ok(setUp.includes('`SET-ME`'), 'opens the pull request with SET-ME');
    const ask = between(setUp, '**Ask, in your reply.**');
    assert.match(ask, /which environment/, 'asks which environment to use');
    assert.match(ask, /lists? them by name/, 'lists the environments by name where it can');
    assert.match(ask, /whether to create each label/, 'asks whether to create each proposed label');
    assert.match(ask, /push(es)? the name to the pull request/i, 'says it pushes the name it is given');
    assert.match(ask, /On a yes, create/, 'says it creates a label on a yes');
    assert.match(ask, /governor creates/, 'leaves the claim label to governor');
    assert.doesNotMatch(text(), /cannot see/, 'no longer says the session cannot see the environments');
  });

  test('the README says, under the setup prompt, that the session asks which environment to use', () => {
    const readme = read('README.md');
    const after = between(readme, 'blob/main/examples/setup.md\n   ```').trimStart().split('\n\n')[0] ?? '';
    assert.match(after, /asks which environment to use/);
  });

  test('a copy credits its example in its front matter, with the url pinned to the commit copied from', () => {
    const credit = between(text(), '## Credit a copy', '\n## ');
    const block = /```yaml\n([\s\S]*?)```/.exec(credit)?.[1];
    assert.ok(block, 'gives the block');
    // The vendor-skills skill writes `metadata.credits` as a list, nearest upstream first, so a copy credited here reads the same way.
    const credits = (yaml.load(block) as { metadata?: { credits?: unknown } }).metadata?.credits;
    assert.ok(Array.isArray(credits), 'metadata.credits is a list');
    assert.equal(credits.length, 1, 'with one entry');
    const first = credits[0] as { skill?: unknown; url?: unknown };
    assert.equal(typeof first.skill, 'string', 'names the example');
    assert.match(String(first.url), /^https:\/\/github\.com\/t-d-d\/gh-governor\/blob\/<commit>\/examples\//, 'pinned to a commit');
    assert.match(credit, /put the new one above them and leave them as they are/, 'keeps a copy\'s existing credits below the new one');
    assert.match(credit, /prompt\.md/, 'says a prompt file\'s copy gets front matter for it');
    for (const job of ['## Add one loop', '## Add one skill']) {
      assert.ok(between(text(), job, '\n## ').includes('"Credit a copy"'), `${job} points at it`);
    }
  });

  test('updating a copy takes the example\'s diff from the pinned commit, keeps the repo\'s own lines, and moves the pin', () => {
    const update = between(text(), '## Update a copy', '\n## ');
    for (const part of ['git diff', 'main', 'Running it here', 'README', 'pull request']) assert.ok(update.includes(part), part);
    assert.match(update, /move the pin/i);
    // A fork's own clone would take the fork's main: the copy's url says which repo is upstream.
    assert.match(update, /clone of the repo the first credit's `url` names/, 'reads upstream from the first credit\'s url');
    assert.match(update, /Follow the first credit only/, 'follows the first credit only');
    assert.match(update, /`credits` is a mapping[^.]*list/, 'turns a copy credited before the list form into a list');
  });

  test('setup.md alone updates a copy of a governor example, and leaves a copy credited to another repo to that repo\'s vendor-skills', () => {
    const body = text();
    const credit = between(body, '## Credit a copy', '\n## ');
    const block = /```yaml\n([\s\S]*?)```/.exec(credit)?.[1] ?? '';
    const comment = '# A copy of a governor example. To update it, read https://github.com/t-d-d/gh-governor/blob/main/examples/setup.md';
    // A session that opens a copy reads this line, so it knows which procedure owns the copy before any other skill acts on it.
    assert.match(block, new RegExp(`^metadata:\\n  ${comment.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\n  credits:`), 'the comment line sits just above credits');

    const update = between(body, '## Update a copy', '\n## ');
    const find = between(update, '1. **Find the copies.**', '\n2. ');
    assert.doesNotMatch(find, /t-d-d\/skills\/blob/, 'claims no copy held in t-d-d/skills');
    assert.match(find, /first credit points into[^.]*`examples\/`/, 'finds only copies whose first credit points into examples/');
    assert.match(find, /first credit points into any other repo[^.]*`vendor-skills`[^.]*leave it/, 'leaves a copy credited to another repo to that repo\'s vendor-skills');
    assert.match(find, /no comment line[^.]*add/i, 'adds the comment line where a governor copy lacks one');

    // A loop's folder also holds README.md, prompt.md and entry.json, which go elsewhere or nowhere: the update diffs one file.
    const diff = between(update, '2. **Read what changed upstream.**', '\n3. ');
    assert.match(diff, /only the file the first credit names/, 'diffs only the file the first credit names');
    assert.match(diff, /never the rest of its folder/, 'never the rest of the example\'s folder');

    // vendor-skills lives in t-d-d/skills: setup.md names it only for a file held there.
    for (const section of body.split(/\n(?=## )/)) {
      if (!section.includes('vendor-skills')) continue;
      assert.ok(['## Add one skill', '## Credit a copy', '## Update a copy'].some((name) => section.startsWith(name)), `names vendor-skills only for another repo's files: ${section.split('\n')[0]}`);
    }
    // A copy of a skill from another repo gets that repo's comment line, not this one, so the two sections agree.
    assert.match(credit, /On a copy of a governor example, keep the comment line/, 'the comment line is for a governor copy');
    assert.match(credit, /first credit points into another repo takes the comment line[^.]*`vendor-skills`/, 'another repo\'s copy takes vendor-skills\' line');
    // An old fetch-ticket copy moves to t-d-d/skills in step 2, and the later steps would pin it to a commit of this repo.
    assert.match(diff, /stop there for that copy: skip steps 3 to 5/, 'a copy moved to another repo stops at step 2');
  });

  test('names no environment, account or session id', () => {
    const body = text();
    assert.doesNotMatch(body, /\benv_\w+/, 'an environment id');
    assert.doesNotMatch(body, /\bsession_\w+/, 'a session id');
    assert.doesNotMatch(body, /\b\d{12}\b/, 'an account id');
  });

  test('is short', () => {
    const lines = text().trimEnd().split('\n').length;
    assert.ok(lines <= 80, `${lines} lines`);
  });
});
