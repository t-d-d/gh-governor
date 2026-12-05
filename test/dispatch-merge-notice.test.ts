/**
 * What a session told its PR merged hears about the deploys: the repo's own
 * deploy targets, read from its workflows' shipping jobs, and only where
 * the repo turns deploy messages on (dispatch/merge-notice.mjs).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { deployNote, deployTargets } from '../dispatch/merge-notice.mjs';

const MERGE = 'c'.repeat(40);

const deliver = `name: Deliver
on:
  push:
    branches: [main]
env:
  TICKET_LABEL_PATHS: all
jobs:
  dev:
    name: "Deploy dev at \${{ github.sha }} · deployed: dev"
    runs-on: ubuntu-latest
    steps: []
  prod:
    uses: ./.github/workflows/stage.yml
    with:
      target: prod
`;

const stage = `name: Stage
on:
  workflow_call:
    inputs:
      target:
        type: string
jobs:
  ship:
    name: "Deploy \${{ inputs.target }} at \${{ github.sha }} · deployed: \${{ inputs.target }}"
    runs-on: ubuntu-latest
    steps: []
`;

const ci = 'name: CI\non: [push]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps: []\n';

/** A reader over `files`, by name under .github/workflows, recording the refs it read at. */
const readerOver = (files: Record<string, string>) => {
  const refs: string[] = [];
  return {
    refs,
    reader: {
      workflowFiles: async (ref: string) => {
        refs.push(ref);
        return Object.keys(files);
      },
      fileAt: async (path: string, ref: string) => {
        refs.push(ref);
        const name = path.replace('.github/workflows/', '');
        const text = files[name];
        if (text === undefined) throw new Error(`GET /contents/${path} failed: 404`);
        return text;
      },
    },
  };
};

describe('deployTargets', () => {
  test('lists the targets of the shipping jobs in the repo\'s workflows at the merge, each once, a called file\'s with its inputs', async () => {
    const { reader, refs } = readerOver({ 'ci.yml': ci, 'deliver.yml': deliver, 'stage.yml': stage });
    assert.deepEqual(await deployTargets(reader, MERGE), ['dev', 'prod']);
    assert.ok(refs.every((r) => r === MERGE), 'every file read at the merge');
  });

  test('reads each file once, a called file listed in the folder too', async () => {
    const { reader, refs } = readerOver({ 'deliver.yml': deliver, 'stage.yml': stage });
    const paths: string[] = [];
    const fileAt = reader.fileAt;
    reader.fileAt = async (path: string, ref: string) => {
      paths.push(path);
      return fileAt(path, ref);
    };
    assert.deepEqual(await deployTargets(reader, MERGE), ['dev', 'prod']);
    assert.deepEqual([...paths].sort(), ['.github/workflows/deliver.yml', '.github/workflows/stage.yml']);
    assert.ok(refs.every((r) => r === MERGE));
  });

  test('a repo with one shipping job lists that one target', async () => {
    const own = 'name: Deploy\non:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    name: "Deploy at ${{ github.sha }} · deployed: governor"\n    runs-on: ubuntu-latest\n    steps: []\n';
    assert.deepEqual(await deployTargets(readerOver({ 'ci.yml': ci, 'deploy.yml': own }).reader, MERGE), ['governor']);
  });

  test('a repo whose workflows ship nothing lists none', async () => {
    assert.deepEqual(await deployTargets(readerOver({ 'ci.yml': ci }).reader, MERGE), []);
  });

  // A target whose workflow runs only by hand or on a tag may never ship
  // this merge, so the merge names only those a push to the default branch
  // starts.
  test('lists no target whose workflow a push to the default branch does not start', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'hand.yml': `name: Hand\non: workflow_dispatch\n${job('hand')}`,
      'tag.yml': `name: Tag\non:\n  push:\n    tags: ['v*']\n${job('tag')}`,
      'other.yml': `name: Other\non:\n  push:\n    branches: [release]\n${job('other')}`,
      'ignored.yml': `name: Ignored\non:\n  push:\n    branches-ignore: [trunk]\n${job('ignored')}`,
      'negated.yml': `name: Negated\non:\n  push:\n    branches: ['**', '!trunk']\n${job('negated')}`,
      'push.yml': `name: Push\non:\n  push:\n    branches: [trunk]\n${job('push')}`,
      'glob.yml': `name: Glob\non:\n  push:\n    branches: ['tr*']\n${job('glob')}`,
      'bare.yml': `name: Bare\non: [push, workflow_dispatch]\n${job('bare')}`,
      'after.yml': `name: After\non:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]\n${job('after')}`,
    };
    assert.deepEqual(await deployTargets(readerOver(files).reader, MERGE, 'trunk'), ['push', 'glob', 'bare', 'after']);
  });

  // A fire queued before it carried the branch names none: a branch filter
  // then counts, as a push to some branch starts it.
  test('without the default branch, a branch filter still counts, and a tag-only push does not', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'tag.yml': `name: Tag\non:\n  push:\n    tags: ['v*']\n${job('tag')}`,
      'other.yml': `name: Other\non:\n  push:\n    branches: [release]\n${job('other')}`,
    };
    assert.deepEqual(await deployTargets(readerOver(files).reader, MERGE), ['other']);
  });

  // GitHub's filter reads `?` as zero or one of the character before it,
  // `+` as one or more of it, and `[]` as one character of a set or range.
  test('reads a branch filter by GitHub\'s pattern syntax', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'optional.yml': `name: Optional\non:\n  push:\n    branches: ['trunks?']\n${job('optional')}`,
      'anyone.yml': `name: Anyone\non:\n  push:\n    branches: ['trun?']\n${job('anyone')}`,
      'repeat.yml': `name: Repeat\non:\n  push:\n    branches: ['tr+unk']\n${job('repeat')}`,
      'set.yml': `name: Set\non:\n  push:\n    branches: ['[st]runk']\n${job('set')}`,
      'range.yml': `name: Range\non:\n  push:\n    branches: ['[a-m]runk']\n${job('range')}`,
    };
    assert.deepEqual(await deployTargets(readerOver(files).reader, MERGE, 'trunk'), ['optional', 'repeat', 'set']);
  });

  // A filter of one branch may be written as a string, and a workflow run
  // after another reads its own branch filter.
  test('reads a single-branch filter and a workflow_run\'s branch filter', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'scalar.yml': `name: Scalar\non:\n  push:\n    branches: release\n${job('scalar')}`,
      'scalar-ignored.yml': `name: ScalarIgnored\non:\n  push:\n    branches-ignore: trunk\n${job('scalar-ignored')}`,
      'after-release.yml': `name: AfterRelease\non:\n  workflow_run:\n    workflows: [CI]\n    branches: [release]\n${job('after-release')}`,
      'after-ignored.yml': `name: AfterIgnored\non:\n  workflow_run:\n    workflows: [CI]\n    branches-ignore: [trunk]\n${job('after-ignored')}`,
      'after-trunk.yml': `name: AfterTrunk\non:\n  workflow_run:\n    workflows: [CI]\n    branches: [trunk]\n${job('after-trunk')}`,
      'scalar-trunk.yml': `name: ScalarTrunk\non:\n  push:\n    branches: trunk\n${job('scalar-trunk')}`,
    };
    assert.deepEqual(await deployTargets(readerOver(files).reader, MERGE, 'trunk'), ['after-trunk', 'scalar-trunk']);
  });

  // A push filtered by paths starts its workflow only where a changed file
  // passes the filter: a merge of docs alone never ships a target filtered
  // to infra.
  test('lists no target whose push paths or paths-ignore leave out every file the merge changed', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'infra.yml': `name: Infra\non:\n  push:\n    branches: [trunk]\n    paths: ['infra/**']\n${job('infra')}`,
      'docs.yml': `name: Docs\non:\n  push:\n    paths: ['docs/**']\n${job('docs')}`,
      'not-docs.yml': `name: NotDocs\non:\n  push:\n    paths-ignore: ['docs/**']\n${job('not-docs')}`,
      'negated.yml': `name: Negated\non:\n  push:\n    paths: ['**', '!docs/**']\n${job('negated')}`,
      'scalar.yml': `name: Scalar\non:\n  push:\n    paths: 'docs/**'\n${job('scalar')}`,
      'bare.yml': `name: Bare\non:\n  push:\n    branches: [trunk]\n${job('bare')}`,
      'after.yml': `name: After\non:\n  workflow_run:\n    workflows: [CI]\n${job('after')}`,
    };
    const { reader } = readerOver(files);
    assert.deepEqual(await deployTargets(reader, MERGE, 'trunk', ['docs/a.md', 'docs/b/c.md']), ['docs', 'scalar', 'bare', 'after']);
    assert.deepEqual(await deployTargets(reader, MERGE, 'trunk', ['docs/a.md', 'infra/stack.yml']), ['infra', 'docs', 'not-docs', 'negated', 'scalar', 'bare', 'after']);
  });

  // A merge whose changed files governor could not read, or read only up to
  // GitHub's cap, may touch a filtered path: the filter then counts.
  test('without the changed files, or with as many as GitHub lists, a paths filter still counts', async () => {
    const files = { 'infra.yml': `name: Infra\non:\n  push:\n    paths: ['infra/**']\njobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: infra"\n    runs-on: ubuntu-latest\n    steps: []\n` };
    const { reader } = readerOver(files);
    assert.deepEqual(await deployTargets(reader, MERGE, 'trunk'), ['infra']);
    assert.deepEqual(await deployTargets(reader, MERGE, 'trunk', Array.from({ length: 3000 }, (_, i) => `docs/${i}.md`)), ['infra']);
  });

  // GitHub's filter reads `?`, `+` and `[]` as pattern characters, which
  // globMatches takes literally: a filter using them cannot rule a target out.
  test('a paths filter using ?, + or [] still counts, as governor cannot read that grammar', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'class.yml': `name: Class\non:\n  push:\n    paths: ['src/**/*.[jt]s']\n${job('class')}`,
      'optional.yml': `name: Optional\non:\n  push:\n    paths: ['srcs?/**']\n${job('optional')}`,
      'ignored.yml': `name: Ignored\non:\n  push:\n    paths-ignore: ['[Ss]rc/**']\n${job('ignored')}`,
    };
    const { reader } = readerOver(files);
    assert.deepEqual(await deployTargets(reader, MERGE, 'trunk', ['src/a.ts']), ['class', 'optional', 'ignored']);
  });

  // A deploy run on workflow_run waits on the workflows it names: where the
  // merge starts none of them, by their push branch or path filters, the
  // deploy never runs, and the merge names no target for it.
  test('lists no workflow_run target whose upstream workflows the merge does not start', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'ci.yml': `name: CI\non:\n  push:\n    paths-ignore: ['docs/**']\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps: []\n`,
      'release.yml': `name: Release\non:\n  push:\n    branches: [release]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps: []\n`,
      'site.yml': `on:\n  push:\n    paths: ['docs/**']\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps: []\n`,
      'deploy.yml': `name: Deploy\non:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]\n${job('deploy')}`,
      'later.yml': `name: Later\non:\n  workflow_run:\n    workflows: [Deploy]\n${job('later')}`,
      'after-release.yml': `name: AfterRelease\non:\n  workflow_run:\n    workflows: [Release]\n${job('after-release')}`,
      'either.yml': `name: Either\non:\n  workflow_run:\n    workflows: [CI, Release]\n${job('either')}`,
      'pages.yml': `name: Pages\non:\n  workflow_run:\n    workflows: [.github/workflows/site.yml]\n${job('pages')}`,
    };
    const { reader } = readerOver(files);
    assert.deepEqual(await deployTargets(reader, MERGE, 'trunk', ['docs/a.md']), ['pages']);
    assert.deepEqual(await deployTargets(reader, MERGE, 'trunk', ['src/a.ts']), ['deploy', 'later', 'either']);
    assert.deepEqual(await deployTargets(reader, MERGE, 'trunk', ['src/a.ts', 'docs/a.md']), ['deploy', 'later', 'either', 'pages']);
  });

  // A loop of workflow_run workflows, none started by a push, never runs.
  test('a loop of workflow_run workflows names no target', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'a.yml': `name: A\non:\n  workflow_run:\n    workflows: [B]\n${job('a')}`,
      'b.yml': `name: B\non:\n  workflow_run:\n    workflows: [A]\n${job('b')}`,
    };
    assert.deepEqual(await deployTargets(readerOver(files).reader, MERGE, 'trunk', ['src/a.ts']), []);
  });

  // GitHub runs a workflow_run after any workflow of the name it waits on,
  // so where two workflows share it, either one the merge starts counts.
  test('a workflow_run target counts where any workflow of the name it waits on starts', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'ci-release.yml': `name: CI\non:\n  push:\n    branches: [release]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps: []\n`,
      'ci.yml': `name: CI\non:\n  push:\n    branches: [trunk]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps: []\n`,
      'deploy.yml': `name: Deploy\non:\n  workflow_run:\n    workflows: [CI]\n${job('deploy')}`,
    };
    assert.deepEqual(await deployTargets(readerOver(files).reader, MERGE, 'trunk', ['src/a.ts']), ['deploy']);
  });

  // A merge closes its pull request, so a workflow run on a closed pull
  // request into the default branch runs after the merge, and so does one
  // that waits on it.
  test('a workflow_run target counts where it waits on a workflow run on a closed pull request', async () => {
    const job = (target: string) => `jobs:\n  ship:\n    name: "Deploy at \${{ github.sha }} · deployed: ${target}"\n    runs-on: ubuntu-latest\n    steps: []\n`;
    const files = {
      'merged.yml': `name: Merged\non:\n  pull_request:\n    types: [closed]\n    branches: [trunk]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps: []\n`,
      'other.yml': `name: Other\non:\n  pull_request_target:\n    types: closed\n    branches: [release]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps: []\n`,
      'opened.yml': `name: Opened\non: [pull_request]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps: []\n`,
      'deploy.yml': `name: Deploy\non:\n  workflow_run:\n    workflows: [Merged]\n${job('deploy')}`,
      'after-other.yml': `name: AfterOther\non:\n  workflow_run:\n    workflows: [Other]\n${job('after-other')}`,
      'after-opened.yml': `name: AfterOpened\non:\n  workflow_run:\n    workflows: [Opened]\n${job('after-opened')}`,
    };
    assert.deepEqual(await deployTargets(readerOver(files).reader, MERGE, 'trunk', ['src/a.ts']), ['deploy']);
  });

  test('a read that fails throws, so no list read short names the wrong targets', async () => {
    await assert.rejects(deployTargets(readerOver({ 'deliver.yml': deliver }).reader, MERGE), /404/);
  });
});

describe('deployNote', () => {
  test('with deployed labels on, it names each target\'s label and says the session is told as each is applied', () => {
    const note = deployNote({ deployedLabels: true, targets: ['dev', 'prod'] });
    assert.match(note, /`deployed: dev` and `deployed: prod`/);
    assert.match(note, /tells you as each label is applied/);
  });

  test('with deployed labels off, it names the targets and says the session is told as each deploy finishes', () => {
    const note = deployNote({ deployedLabels: false, targets: ['governor'] });
    assert.match(note, /deploys to governor/);
    assert.match(note, /tells you as each deploy finishes/);
    assert.doesNotMatch(note, /deployed: /);
  });

  test('three targets read as a list', () => {
    assert.match(deployNote({ deployedLabels: false, targets: ['dev', 'staging', 'prod'] }), /dev, staging and prod/);
  });

  test('where governor cannot read the targets, it names none', () => {
    for (const deployedLabels of [true, false]) {
      const note = deployNote({ deployedLabels, targets: null });
      assert.doesNotMatch(note, /dev|prod|deployed: /, note);
      assert.match(note, /tells you as each/);
    }
    assert.doesNotMatch(deployNote({ deployedLabels: false, targets: [] }), /deploys to/);
  });
});
