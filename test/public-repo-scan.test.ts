/**
 * The public-repo scan (scripts/public-repo-scan.mjs): what it refuses in a
 * file's text and in its path. The fitness test that runs it over every
 * tracked file is test/public-repo-fitness.test.ts.
 *
 * A word or an id this file must spell to test the scan is built from parts,
 * so the scan of this file passes with no exemption.
 */

import './helpers/git-env.ts';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanRepo, scanText, trackedFiles } from '../scripts/public-repo-scan.mjs';

const OLD_HOME = ['pod', 'stow'].join('');
const kinds = (text: string, path = 'a.txt') => scanText(path, text).map((f) => f.kind);

describe('scanText', () => {
  test('refuses the old home\'s name, in any case, in the text or the path of a file that is not a doc', () => {
    assert.deepEqual(kinds(`the ${OLD_HOME} dispatcher`), ['name']);
    assert.deepEqual(kinds(`${OLD_HOME.toUpperCase()}_LABELS`), ['name']);
    assert.deepEqual(kinds(`<!-- ${OLD_HOME[0]!.toUpperCase()}${OLD_HOME.slice(1)}:subscribe -->`), ['name']);
    assert.deepEqual(kinds(`the ${OLD_HOME} dispatcher`, 'scripts/x.mjs'), ['name']);
    assert.deepEqual(kinds(`the ${OLD_HOME} dispatcher`, '.claude/skills/x/SKILL.md'), ['name']);
    assert.deepEqual(kinds('nothing here', `docs/${OLD_HOME}.md`), ['name']);
  });

  test('passes the service\'s bare name and its site in a doc: the README or Markdown under docs/', () => {
    assert.deepEqual(kinds(`Distilled from ${OLD_HOME[0]!.toUpperCase()}${OLD_HOME.slice(1)}, <https://${OLD_HOME}.com>.`, 'README.md'), []);
    assert.deepEqual(kinds(`made while building ${OLD_HOME}`, 'docs/serving-a-repo.md'), []);
    assert.deepEqual(kinds(`made while building ${OLD_HOME}`, 'docs/constraints/public-repo.md'), []);
    assert.deepEqual(kinds(`made while building ${OLD_HOME}`, 'docs/pages/x.html'), ['name']);
  });

  test('refuses the old home\'s name in a doc when it is not bare: a variable, a marker, an issue or a longer name', () => {
    assert.deepEqual(kinds(`${OLD_HOME.toUpperCase()}_LABELS`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`<!-- ${OLD_HOME}:subscribe -->`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see ${OLD_HOME}#12`, 'docs/serving-a-repo.md'), ['name']);
    assert.deepEqual(kinds(`see acme/${OLD_HOME}-infra`, 'docs/serving-a-repo.md'), ['name']);
    assert.deepEqual(kinds(`the old-${OLD_HOME} setup`, 'README.md'), ['name']);
  });

  test('refuses the old home\'s name in a doc right after a colon or a hash, and still passes the bare name and its site', () => {
    assert.deepEqual(kinds(`<!-- x:${OLD_HOME} -->`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see #${OLD_HOME}`, 'docs/serving-a-repo.md'), ['name']);
    assert.deepEqual(kinds(`the service: ${OLD_HOME}`, 'README.md'), []);
    assert.deepEqual(kinds(`# ${OLD_HOME}`, 'docs/serving-a-repo.md'), []);
    assert.deepEqual(kinds(`the site: https://${OLD_HOME}.com`, 'README.md'), []);
    assert.deepEqual(kinds(`the site:${OLD_HOME}.com`, 'README.md'), []);
    assert.deepEqual(kinds(`x:${OLD_HOME}.yml`, 'README.md'), ['name']);
  });

  test('refuses the old home\'s name in a doc when a path follows it, and still passes the bare name and its site', () => {
    assert.deepEqual(kinds(`see ${OLD_HOME}/infra/stack.yml`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see ${OLD_HOME}/infra/stack.yml`, 'docs/serving-a-repo.md'), ['name']);
    assert.deepEqual(kinds(`made while building ${OLD_HOME}/`, 'docs/serving-a-repo.md'), ['name']);
    assert.deepEqual(kinds(`made while building ${OLD_HOME}.`, 'docs/serving-a-repo.md'), []);
    assert.deepEqual(kinds(`see <https://${OLD_HOME}.com/about>`, 'README.md'), []);
  });

  test('refuses the old home\'s name in a doc at the end of a path, and still passes its site and an owner/name repo once', () => {
    assert.deepEqual(kinds(`cd ~/${OLD_HOME}`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`/${OLD_HOME} holds the stack`, 'docs/serving-a-repo.md'), ['name']);
    assert.deepEqual(kinds(`see the ${OLD_HOME[0]!.toUpperCase()}${OLD_HOME.slice(1)} at <https://${OLD_HOME}.com>`, 'README.md'), []);
    assert.deepEqual(kinds(`see owner/${OLD_HOME}`, 'README.md'), ['repo']);
  });

  test('refuses the old home\'s name in a doc when a backslash path follows it', () => {
    assert.deepEqual(kinds(`see ${OLD_HOME}\\infra\\stack.yml`, 'README.md'), ['name']);
  });

  test('refuses the old home\'s name in a doc at the end of a backslash path, a dotfile path or a file URL', () => {
    assert.deepEqual(kinds(`cd C:\\code\\${OLD_HOME}`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`cd ~/.${OLD_HOME}`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`open file:///${OLD_HOME}`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see https://www.${OLD_HOME}.com and https://${OLD_HOME}.com.`, 'README.md'), []);
  });

  test('passes only the site\'s .com after the old home\'s name in a doc, and refuses a file extension or another domain', () => {
    assert.deepEqual(kinds(`see ${OLD_HOME}.yml`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see ${OLD_HOME}.ts`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see ${OLD_HOME}.config.js`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see ${OLD_HOME}.io`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see ${OLD_HOME}.community`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see ${OLD_HOME}.com.au`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see ${OLD_HOME}.com.json`, 'README.md'), ['name']);
    assert.deepEqual(kinds(`see ${OLD_HOME}.com.`, 'README.md'), []);
    assert.deepEqual(kinds(`see ${OLD_HOME}.com, the site`, 'README.md'), []);
    assert.deepEqual(kinds(`made while building ${OLD_HOME}. Then`, 'README.md'), []);
  });

  test('refuses the private repo\'s owner/name path and its GitHub URL, in any case, in every file', () => {
    for (const path of ['README.md', 'docs/serving-a-repo.md', 'scripts/x.mjs']) {
      assert.deepEqual(kinds(`see owner/${OLD_HOME}`, path).filter((k) => k !== 'name'), ['repo'], path);
      assert.deepEqual(kinds(`see Owner/${OLD_HOME.toUpperCase()}.git`, path).filter((k) => k !== 'name'), ['repo'], path);
      assert.deepEqual(kinds(`https://github.com/owner/${OLD_HOME}/pull/12`, path).filter((k) => k !== 'name'), ['repo'], path);
      assert.deepEqual(kinds(`https://GitHub.com/owner/${OLD_HOME}`, path).filter((k) => k !== 'name'), ['repo'], path);
    }
  });

  test('refuses a twelve-digit AWS account id, but not AWS\'s documented example or a longer number', () => {
    assert.deepEqual(kinds(`arn:aws:iam::${'3422'}${'06308824'}:user/x`), ['account']);
    assert.deepEqual(kinds('arn:aws:iam::123456789012:role/x'), []);
    assert.deepEqual(kinds('expiresAt: 1790400000000'), [], 'a thirteen-digit epoch is no account');
  });

  describe('a twelve-digit run inside a long hex string', () => {
    // A fake id built from parts, so this file holds no twelve-digit run.
    const id = ['4821', '0937', '5566'].join('');
    const hex = (length: number) => 'abcdef'.repeat(20).slice(0, length);
    const around = (left: number, right: number) => `${hex(left)}${id}${hex(right)}`;

    test('passes a 64-character hash and a 40-character commit id, in lower and upper case', () => {
      const hash = around(26, 26);
      const commit = around(14, 14);
      const shortest = around(10, 10);
      assert.equal(shortest.length, 32);
      assert.deepEqual(kinds(shortest), [], 'a run of exactly 32 passes');
      assert.equal(hash.length, 64);
      assert.equal(commit.length, 40);
      for (const value of [hash, hash.toUpperCase(), commit, commit.toUpperCase()]) {
        assert.deepEqual(kinds(`"inputHash": "${value}"`), [], value);
        assert.deepEqual(kinds(`uses: actions/checkout@${value} # v4`), [], value);
      }
    });

    test('refuses twelve digits inside a run of 31 hex characters, or beside a single hex letter', () => {
      const short = around(10, 9);
      assert.equal(short.length, 31);
      assert.deepEqual(kinds(short), ['account']);
      assert.deepEqual(kinds(short.toUpperCase()), ['account']);
      assert.deepEqual(kinds(`a${id}`), ['account']);
      assert.deepEqual(kinds(`${id}F`), ['account']);
      assert.deepEqual(kinds(`b${id}c`), ['account']);
    });

    test('still refuses an id on its own, in an ARN, in a registry host and in a URL', () => {
      assert.deepEqual(kinds(id), ['account']);
      assert.deepEqual(kinds(`arn:aws:iam::${id}:role/deploy`), ['account']);
      assert.deepEqual(kinds(`${id}.dkr.ecr.us-east-1.amazonaws.com/governor:latest`), ['account']);
      assert.deepEqual(kinds(`https://${id}.signin.aws.amazon.com/console`), ['account']);
    });

    test('takes the hex run around the id, not one elsewhere on the line', () => {
      assert.deepEqual(kinds(`${hex(40)} ${id}`), ['account']);
    });
  });

  test('refuses a claude.ai environment or session id, and passes a short fake', () => {
    assert.deepEqual(kinds(`env_${'01G8qtjDbkXH'}${'ByysyphAikoG'}`), ['claude-id']);
    assert.deepEqual(kinds(`https://claude.ai/code/session_${'0123Nq9iniLQ'}${'CthXv43hDTRp'}`), ['claude-id']);
    assert.deepEqual(kinds(`cse_${'01ABCDEFGHIJ'}${'KLMNOPQRSTUV'}`), ['claude-id']);
    assert.deepEqual(kinds('session_01OWNER env_fakefactory cse_01ELSE'), []);
  });

  test('refuses a GitHub installation id, and passes a small fake one', () => {
    assert.deepEqual(kinds(`"installation": { "id": ${'9123'}${'4567'} }`), ['installation']);
    assert.deepEqual(kinds(`/app/installations/${'9123'}${'4567'}/access_tokens`), ['installation']);
    assert.deepEqual(kinds('installation: { id: 42 }'), []);
  });

  test('refuses an issue or pull request reference of four or more digits', () => {
    assert.deepEqual(kinds(`Closes #${'53'}${'82'}`), ['issue-number']);
    assert.deepEqual(kinds(`https://github.com/acme/factory/pull/${'42'}${'71'}`), ['issue-number']);
    assert.deepEqual(kinds(`https://api.github.com/repos/acme/factory/issues/${'10'}${'00'}/comments`), ['issue-number']);
    assert.deepEqual(kinds('Closes #412, see #7 and https://github.com/acme/factory/pull/123'), []);
  });

  test('passes a hex colour with a letter after four or more digits, and still refuses a bare four-digit reference', () => {
    assert.deepEqual(kinds('color: #59' + '636e;'), []);
    assert.deepEqual(kinds('background: #12' + '34ab'), []);
    assert.deepEqual(kinds(`see #${'12'}${'34'}.`), ['issue-number']);
    assert.deepEqual(kinds(`_see #${'12'}${'34'}_`), ['issue-number']);
    assert.deepEqual(kinds(`/issues/${'12'}${'34'}`), ['issue-number']);
  });

  test('passes a full link to this repo\'s own issue or pull request of four or more digits', () => {
    const own = 'https://github.com/t-d-d/gh-governor';
    assert.deepEqual(kinds(`History: agreed in ${own}/issues/${'10'}${'17'}.`), []);
    assert.deepEqual(kinds(`see ${own}/pull/${'10'}${'16'}`), []);
    assert.deepEqual(kinds(`(${own}/issues/${'12'}${'345'}#issuecomment-1)`), []);
  });

  test('still refuses a bare four-digit reference, and a four-digit link to any other repo or to no repo', () => {
    assert.deepEqual(kinds(`Closes #${'10'}${'17'}`), ['issue-number']);
    assert.deepEqual(kinds(`https://github.com/acme/factory/issues/${'10'}${'17'}`), ['issue-number']);
    assert.deepEqual(kinds(`https://github.com/t-d-d/gh-governor-fork/pull/${'10'}${'17'}`), ['issue-number']);
    assert.deepEqual(kinds(`https://github.com/x/t-d-d/gh-governor/issues/${'10'}${'17'}`), ['issue-number']);
    assert.deepEqual(kinds(`https://api.github.com/repos/t-d-d/gh-governor/issues/${'10'}${'17'}`), ['issue-number']);
    assert.deepEqual(kinds(`/issues/${'10'}${'17'}`), ['issue-number']);
  });

  test('reports each finding with its line', () => {
    assert.deepEqual(scanText('a.md', `one\ntwo #${'12'}${'34'}\n`), [{ path: 'a.md', line: 2, kind: 'issue-number', text: `#${'12'}${'34'}` }]);
  });
});

describe('trackedFiles', () => {
  test('lists committed and new files, and skips a tracked file deleted but not yet staged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir });
      git('init', '-q');
      writeFileSync(join(dir, 'kept.txt'), 'kept');
      writeFileSync(join(dir, 'gone.txt'), 'gone');
      git('add', '.');
      git('commit', '-qm', 'one');
      rmSync(join(dir, 'gone.txt'));
      writeFileSync(join(dir, 'new.txt'), 'new');
      assert.deepEqual(trackedFiles(dir).sort(), ['kept.txt', 'new.txt']);
      assert.deepEqual(scanRepo({ files: trackedFiles(dir), read: () => '' }), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
