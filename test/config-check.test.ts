/**
 * The config check (checker/config-check.mjs): the reusable workflow a
 * served repo calls on its pull requests, pinned to a commit of this repo,
 * to read the pull request's `.github/governor.json` and the prompt files it
 * names with governor's own `readConfig` and `resolveFiles`. It fails on a
 * file governor would refuse, and warns on one that is valid but cannot
 * work. It runs in the served repo, on that repo's own token, never in
 * governor.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { check, restReads, run } from '../checker/config-check.mjs';
import { HEARTBEAT_MARKER } from '../dispatch/heartbeat.mjs';
import { readConfig } from '../dispatch/repo-config.mjs';
import { SESSION_RULES_BLOCK } from '../dispatch/session-rules.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORKFLOW_PATH = join(ROOT, '.github/workflows/config-check.yml');

/** Every file under `dir`, as a path from it. */
const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const full = join(dir, name);
  return statSync(full).isDirectory() ? walk(full).map((p) => `${name}/${p}`) : [name];
});

type Files = Record<string, string>;
type Reads = Parameters<typeof check>[0];

/**
 * The reads over an in-memory repo: its files at the pull request's head,
 * its labels and its issues' bodies.
 */
const reads = (files: Files, { labels = [] as string[], issues = {} as Record<number, string> } = {}): Reads => ({
  read: async (path) => files[path] ?? null,
  paths: async () => ({ paths: Object.keys(files), truncated: false }),
  labels: async () => labels,
  issueBody: async (n) => issues[n] ?? null,
});

/** A repo on disk, every file it holds at the head. */
const onDisk = (dir: string, more: Partial<Reads> = {}): Reads => ({
  read: async (path) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : null),
  paths: async () => ({ paths: walk(dir), truncated: false }),
  labels: async () => [],
  issueBody: async () => null,
  ...more,
});

const base = (): Record<string, any> => ({
  runsOn: { environment: 'my-env' },
  pickup: { ready: ['mode: afk'], claim: 'claimed' },
});
const file = (config: unknown) => JSON.stringify(config, null, 2);

describe('the check fails on a file governor refuses', () => {
  test('a file that is not JSON gives readConfig\'s fault', async () => {
    const got = await check(reads({ '.github/governor.json': '{ nope' }));
    assert.equal(got.errors.length, 1);
    assert.match(String(got.errors[0]), /not JSON/);
  });

  test('a schema fault gives readConfig\'s text, a refine among them', async () => {
    const text = file({ ...base(), pickup: { ready: ['mode: afk'], claim: 'mode: afk' } });
    const fault = readConfig(text);
    assert.ok(!fault.ok);
    const got = await check(reads({ '.github/governor.json': text }));
    assert.deepEqual(got.errors, [fault.fault]);
  });

  test('a periodic whose when holds no limit, or both days and hours, is refused, naming the key', async () => {
    const empty = await check(reads({ '.github/governor.json': file({ ...base(), periodics: { sessions: { R: { prompt: 'p', when: {} } } } }) }));
    assert.match(String(empty.errors[0]), /periodics\.sessions\.R\.when: .*at least one limit/);
    const both = await check(reads({ '.github/governor.json': file({ ...base(), periodics: { sessions: { R: { prompt: 'p', when: { days: 1, hours: 6 } } } } }) }));
    assert.match(String(both.errors[0]), /periodics\.sessions\.R\.when\.hours: /);
    const counts = await check(reads({ '.github/governor.json': file({ ...base(), periodics: { sessions: { R: { prompt: 'p', when: { merges: 1 } } } } }) }));
    assert.deepEqual(counts.errors, [], 'counts alone are a valid when');
  });

  test('a wait label an issue review adds is refused, naming both', async () => {
    const text = file({ ...base(), issueReviews: { reviews: { triage: { conclusions: { neutral: ['triage: hold'] } } } }, waits: { label: 'triage: hold' } });
    const got = await check(reads({ '.github/governor.json': text }));
    assert.match(String(got.errors[0]), /waits\.label.*"triage: hold".*triage review.*neutral/);
  });

  test('prReview on with no prompt is refused', async () => {
    const got = await check(reads({ '.github/governor.json': file({ ...base(), prReview: {} }) }));
    assert.match(String(got.errors[0]), /prReview\.prompt: prReview is on, so its section needs a prompt/);
  });

  test('a prompt file that is missing, empty, or names a fact its kind lacks gives resolveFiles\'s fault', async () => {
    const config = { ...base(), signOff: { prompt: { file: 'prompts/sign-off.md' } }, ciMessages: { prompts: { breaker: { file: 'prompts/ci.md' } } }, periodics: { sessions: { Weekly: { prompt: { file: 'prompts/weekly.md' }, when: { days: 7 } } } } };
    const got = await check(reads({
      '.github/governor.json': file(config),
      'prompts/sign-off.md': 'Sign off on {pr}.',
      'prompts/ci.md': '---\nname: ci\n---\n',
    }));
    assert.equal(got.errors.length, 1);
    const fault = String(got.errors[0]);
    assert.match(fault, /signOff\.prompt: signOff has no fact \{pr\}/);
    assert.match(fault, /ciMessages\.prompts\.breaker: prompts\/ci\.md is empty/);
    assert.match(fault, /periodics\.sessions\.Weekly\.prompt: prompts\/weekly\.md is not on the default branch/);
  });

  test('a pull request that deletes the file warns that governor stops serving the repo, and fails nothing', async () => {
    const got = await check(reads({}));
    assert.deepEqual(got.errors, []);
    assert.equal(got.warnings.length, 1);
    assert.match(String(got.warnings[0]), /no \.github\/governor\.json, so governor will not serve this repo once it merges$/);
  });

  test('a pull request that has only the older .github/dispatch.json warns that governor no longer reads it, naming the file to add', async () => {
    const old = JSON.stringify({ runsOn: { environment: 'my-env' }, labels: { ready: ['mode: afk'], claim: 'claimed' }, features: { pickup: true } });
    const got = await check(reads({ '.github/dispatch.json': old }));
    assert.deepEqual(got.errors, []);
    assert.equal(got.warnings.length, 1);
    assert.match(String(got.warnings[0]), /no \.github\/governor\.json, so governor will not serve this repo once it merges\. Governor no longer reads \.github\/dispatch\.json: add \.github\/governor\.json/);
  });

  test('a failed read of the older .github/dispatch.json only loses the hint, as in governor: the plain warning stands', async () => {
    const base = reads({});
    const got = await check({ ...base, read: async (path) => { if (path === '.github/dispatch.json') throw new Error('HTTP 500'); return base.read(path); } });
    assert.deepEqual(got.errors, []);
    assert.deepEqual(got.warnings, ['the pull request leaves no .github/governor.json, so governor will not serve this repo once it merges']);
  });

  test('a read that fails throws rather than reading as a missing file', async () => {
    await assert.rejects(check({ ...reads({}), read: async () => { throw new Error('HTTP 500'); } }), /HTTP 500/);
  });
});

describe('the check passes the files governor ships', () => {
  test('the factory fixture\'s file and its checklist file', async () => {
    const got = await check(onDisk(join(ROOT, 'test/fixtures/factory')));
    assert.deepEqual(got.errors, []);
  });

  test('the starter kit\'s file', async () => {
    const got = await check(onDisk(join(ROOT, 'examples/starter'), {
      labels: async () => ['mode: afk', 'claimed'],
      issueBody: async () => `Governor records its fires here.\n\n${HEARTBEAT_MARKER}\n`,
    }));
    assert.deepEqual(got, { errors: [], templates: [], warnings: [] });
  });
});

describe('the check warns, without failing, on a valid file that cannot work', () => {
  const full = (): Record<string, any> => ({
    ...base(),
    pickup: { ready: ['mode: afk', 'ready'], claim: 'claimed' },
    ciMessages: {},
    heartbeat: { issue: 7 },
    workflows: { ci: '.github/workflows/ci.yml' },
    prReview: {
      prompt: 'Review it.',
      humanOnly: [{ glob: 'infra/**', reason: 'the stack' }, { glob: '/CLAUDE.md', reason: 'the instructions' }],
      quote: ['docs/constraints/*.md', '!docs/constraints/README.md'],
    },
  });
  const tree = (config: unknown): Files => ({
    '.github/governor.json': file(config),
    '.github/workflows/ci.yml': 'name: ci\n',
    'infra/stack.yml': '',
    'CLAUDE.md': '',
    'docs/constraints/README.md': '',
    'docs/constraints/repos.md': '',
  });
  const good = { labels: ['Mode: AFK', 'ready'], issues: { 7: `Fires.\n\n${HEARTBEAT_MARKER}\n` } };

  test('a file whose every name resolves warns of nothing', async () => {
    assert.deepEqual(await check(reads(tree(full()), good)), { errors: [], templates: [], warnings: [] });
  });

  test('a ready label the repo lacks', async () => {
    const got = await check(reads(tree(full()), { ...good, labels: ['mode: afk'] }));
    assert.deepEqual(got.errors, []);
    assert.deepEqual(got.warnings, ['pickup.ready: the repo has no label "ready", so no ticket can carry it and pickup finds nothing']);
  });

  test('a workflows.ci file that is not there', async () => {
    const files = tree(full());
    delete files['.github/workflows/ci.yml'];
    const got = await check(reads(files, good));
    assert.deepEqual(got.errors, []);
    assert.deepEqual(got.warnings, ['workflows.ci: .github/workflows/ci.yml is not in the repo, so no run counts as CI']);
  });

  test('a heartbeat issue without governor\'s marker, or not there', async () => {
    const without = await check(reads(tree(full()), { ...good, issues: { 7: 'A ticket.' } }));
    assert.deepEqual(without.errors, []);
    assert.deepEqual(without.warnings, [`heartbeat.issue: #7 does not carry ${HEARTBEAT_MARKER}, so governor writes nothing into it`]);
    const missing = await check(reads(tree(full()), { ...good, issues: {} }));
    assert.deepEqual(missing.warnings, ['heartbeat.issue: #7 is not an issue in the repo']);
  });

  test('the older heartbeat shape, with a marker of its own, is refused', async () => {
    const config = { ...full(), heartbeat: { issue: 7, marker: '<!-- acme:heartbeat -->' } };
    const got = await check(reads(tree(config), good));
    assert.equal(got.errors.length, 1);
    assert.match(String(got.errors[0]), /heartbeat.*marker/);
  });

  test('a humanOnly or quote glob that matches no path', async () => {
    const config = full();
    config.prReview.humanOnly.push({ glob: 'serverless/**', reason: 'gone' });
    config.prReview.quote.push('adr/*.md', '!adr/README.md');
    const got = await check(reads(tree(config), good));
    assert.deepEqual(got.errors, []);
    assert.deepEqual(got.warnings, [
      'prReview.humanOnly: serverless/** matches no path in the repo',
      'prReview.quote: adr/*.md matches no path in the repo',
      'prReview.quote: !adr/README.md matches no path in the repo',
    ]);
  });

  test('a tree too large for GitHub to list whole skips the globs, and says so', async () => {
    const got = await check({ ...reads(tree(full()), good), paths: async () => ({ paths: [], truncated: true }) });
    assert.deepEqual(got.warnings, [
      'prReview: the repo\'s tree is too large for GitHub to list whole, so the humanOnly and quote globs went unchecked',
      '.github/ISSUE_TEMPLATE: the repo\'s tree is too large for GitHub to list whole, so the template folder went unchecked for ready labels',
    ]);
  });

  test('a label or issue read the token may not make warns that it went unchecked', async () => {
    const refused = async () => { throw new Error('HTTP 403'); };
    const got = await check({ ...reads(tree(full()), good), labels: refused, issueBody: refused });
    assert.deepEqual(got.errors, []);
    assert.deepEqual(got.warnings, [
      'pickup.ready: could not read the repo\'s labels, so the ready labels went unchecked: HTTP 403',
      'heartbeat.issue: could not read #7, so its marker went unchecked: HTTP 403',
    ]);
  });

  test('a heartbeat section that sets enabled false is not checked', async () => {
    const config = { ...full(), heartbeat: { enabled: false, issue: 7 } };
    assert.deepEqual((await check(reads(tree(config), { ...good, issues: {} }))).warnings, []);
  });

  test('a file governor refuses still gets its warnings, and a missing prompt file too', async () => {
    const config = { ...full(), signOff: { prompt: { file: 'nope.md' } } };
    const got = await check(reads(tree(config), { ...good, labels: [] }));
    assert.equal(got.errors.length, 1);
    assert.equal(got.warnings.length, 2);
  });
});

/**
 * Sessions a person starts read the served repo's `CLAUDE.md`, not
 * governor's opening prompt, so the rules reach them only through the
 * block. The check reads that file at the head where the file turns
 * `sessionRules` on.
 */
describe('the check warns where sessionRules is on and the CLAUDE.md block is missing or old', () => {
  const OLD_BLOCK = '<!-- governor:session-rules v0 -->\nOlder rules.\n<!-- governor:session-rules-end -->';
  const tree = (sessionRules: unknown, more: Files = {}): Files => ({ '.github/governor.json': file({ runsOn: { environment: 'my-env' }, ...(sessionRules === undefined ? {} : { sessionRules }) }), ...more });

  test('a root CLAUDE.md carrying the current block warns of nothing', async () => {
    assert.deepEqual(await check(reads(tree({}, { 'CLAUDE.md': `# Here\n\n${SESSION_RULES_BLOCK}\n` }))), { errors: [], templates: [], warnings: [] });
  });

  test('a CLAUDE.md without the block, or with none at all, warns, naming the file', async () => {
    const without = await check(reads(tree({}, { 'CLAUDE.md': '# Here\n' })));
    assert.deepEqual(without.errors, []);
    assert.deepEqual(without.warnings, ['sessionRules: CLAUDE.md does not carry governor\'s session rules block, so sessions a person starts are not told the rules. Copy the block from docs/serving-a-repo.md into it']);
    const none = await check(reads(tree({})));
    assert.deepEqual(none.warnings, ['sessionRules: CLAUDE.md is not in the repo, so sessions a person starts are not told the rules. Add it with the block from docs/serving-a-repo.md']);
  });

  test('an old block, or one edited, warns that it is not the current one', async () => {
    const edited = await check(reads(tree({}, { 'CLAUDE.md': SESSION_RULES_BLOCK.replace('comment on it', 'open a new issue') })));
    assert.equal(edited.warnings.length, 1);
    const got = await check(reads(tree({}, { 'CLAUDE.md': OLD_BLOCK })));
    assert.deepEqual(edited.warnings, got.warnings);
    assert.deepEqual(got.warnings, ['sessionRules: CLAUDE.md carries a session rules block that differs from governor\'s current one, v1. Replace it with the one in docs/serving-a-repo.md']);
  });

  test('sessionRules.file names the file read in place of the root CLAUDE.md', async () => {
    const files = { 'CLAUDE.md': '# Root, no block\n', 'docs/AGENTS.md': SESSION_RULES_BLOCK };
    assert.deepEqual((await check(reads(tree({ file: 'docs/AGENTS.md' }, files)))).warnings, []);
    const moved = await check(reads(tree({ file: 'docs/AGENTS.md' }, { 'CLAUDE.md': SESSION_RULES_BLOCK, 'docs/AGENTS.md': OLD_BLOCK })));
    assert.equal(moved.warnings.length, 1);
    assert.match(moved.warnings[0]!, /^sessionRules: docs\/AGENTS\.md carries a session rules block that differs from governor's current one/);
  });

  test('says nothing about the block where the switch is off or the section absent', async () => {
    for (const off of [undefined, { enabled: false }, { enabled: false, file: 'docs/AGENTS.md' }]) {
      assert.deepEqual((await check(reads(tree(off, { 'CLAUDE.md': '# no block\n' })))).warnings, [], JSON.stringify(off));
    }
  });

  test('a file it cannot read is a warning, not a failure', async () => {
    const files = tree({});
    const got = await check({ ...reads(files), read: async (path) => { if (path === 'CLAUDE.md') throw new Error('HTTP 403'); return files[path] ?? null; } });
    assert.deepEqual(got.errors, []);
    assert.deepEqual(got.warnings, ['sessionRules: could not read CLAUDE.md, so its session rules block went unchecked: HTTP 403']);
  });
});

/**
 * An issue template's `labels:` adds its labels whoever opens the issue, so
 * a template naming a ready label readies every ticket of its kind before
 * anyone has read it. The check fails such a template, whoever may open
 * issues, and whatever `trust.task` says.
 */
describe('the check fails an issue template that names a ready label', () => {
  const config = file({ ...base(), pickup: { ready: ['mode: afk', 'triaged'], claim: 'claimed' }, trust: { task: ['OWNER'] } });
  const withTemplate = (path: string, text: string): Files => ({ '.github/governor.json': config, [path]: text });
  const form = (labels: string) => `name: Bug\ndescription: Report a bug\nlabels: ${labels}\nbody:\n  - type: textarea\n    attributes:\n      label: What happened\n`;
  const markdown = (labels: string) => `---\nname: Feature\nabout: Ask for a feature\nlabels: ${labels}\n---\n\nWhat do you want?\n`;

  test('an issue form, its labels a list or a comma-separated string, in any case', async () => {
    for (const labels of ['["type: bug", "Mode: AFK"]', '\n  - "type: bug"\n  - "mode: afk"', '"type: bug, mode: afk"']) {
      for (const path of ['.github/ISSUE_TEMPLATE/bug.yml', '.github/ISSUE_TEMPLATE/bug.yaml']) {
        const got = await check(reads(withTemplate(path, form(labels))));
        assert.deepEqual(got.errors, [], labels);
        assert.equal(got.templates.length, 1, `${path} ${labels}`);
        assert.equal(got.templates[0]?.file, path);
        assert.match(String(got.templates[0]?.fault), /"mode: afk"/i);
      }
    }
  });

  test('a Markdown template\'s front matter, its labels a list or a comma-separated string', async () => {
    for (const labels of ['"type: enhancement, triaged"', '["triaged"]', '\n  - triaged']) {
      const got = await check(reads(withTemplate('.github/ISSUE_TEMPLATE/feature.md', markdown(labels))));
      assert.deepEqual(got.templates.map((t) => t.file), ['.github/ISSUE_TEMPLATE/feature.md'], labels);
      assert.match(String(got.templates[0]?.fault), /"triaged"/);
    }
  });

  test('a single ISSUE_TEMPLATE.md at the root, in .github/ or in docs/', async () => {
    for (const path of ['ISSUE_TEMPLATE.md', '.github/ISSUE_TEMPLATE.md', 'docs/ISSUE_TEMPLATE.md', '.github/issue_template.md']) {
      const got = await check(reads(withTemplate(path, markdown('"mode: afk"'))));
      assert.deepEqual(got.templates.map((t) => t.file), [path], path);
    }
  });

  test('every ready label a template names is in its one fault, and each template has its own', async () => {
    const got = await check(reads({
      '.github/governor.json': config,
      '.github/ISSUE_TEMPLATE/a.yml': form('["mode: afk", triaged]'),
      '.github/ISSUE_TEMPLATE/b.md': markdown('triaged'),
    }));
    assert.deepEqual(got.templates.map((t) => t.file), ['.github/ISSUE_TEMPLATE/a.yml', '.github/ISSUE_TEMPLATE/b.md']);
    assert.match(String(got.templates[0]?.fault), /"mode: afk".*"triaged"/);
  });

  test('templates that name no ready label pass, and the template chooser\'s config is no template', async () => {
    const got = await check(reads({
      '.github/governor.json': config,
      '.github/ISSUE_TEMPLATE/bug.yml': form('[type: bug]'),
      '.github/ISSUE_TEMPLATE/feature.md': markdown('type: enhancement'),
      '.github/ISSUE_TEMPLATE/plain.md': 'No front matter.\n',
      '.github/ISSUE_TEMPLATE/config.yml': 'blank_issues_enabled: false\nlabels: [mode: afk]\n',
      'docs/ISSUE_TEMPLATE.md': markdown('question'),
      'docs/mode-afk.md': markdown('"mode: afk"'),
    }, { labels: ['mode: afk', 'triaged'] }));
    // This file's narrow trust.task narrows the unset trust.auto, which the check notes.
    assert.deepEqual(got, { errors: [], templates: [], warnings: [], narrowed: ['trust.auto: the file leaves it unset, so governor narrows it to OWNER to fit inside trust.task'] });
  });

  test('a labels line YAML cannot parse is still read as comma-separated labels', async () => {
    const got = await check(reads(withTemplate('.github/ISSUE_TEMPLATE/feature.md', markdown('type: enhancement, mode: afk'))));
    assert.deepEqual(got.templates.map((t) => t.file), ['.github/ISSUE_TEMPLATE/feature.md']);
    assert.match(String(got.templates[0]?.fault), /"mode: afk"/);
  });

  test('a template governor cannot parse, with no labels line it can read, warns that its labels went unchecked', async () => {
    const got = await check(reads(withTemplate('.github/ISSUE_TEMPLATE/bug.yml', 'name: [broken\n'), { labels: ['mode: afk', 'triaged'] }));
    assert.deepEqual(got.templates, []);
    assert.equal(got.warnings.length, 1);
    assert.match(String(got.warnings[0]), /^\.github\/ISSUE_TEMPLATE\/bug\.yml: .*unchecked/);
  });

  test('a tree too large to list whole warns that the template folder went unchecked, and still reads the single files', async () => {
    const got = await check({ ...reads(withTemplate('docs/ISSUE_TEMPLATE.md', markdown('"mode: afk"'))), paths: async () => ({ paths: [], truncated: true }) });
    assert.deepEqual(got.templates.map((t) => t.file), ['docs/ISSUE_TEMPLATE.md']);
    assert.ok(got.warnings.some((w) => /ISSUE_TEMPLATE.*unchecked/.test(w)), JSON.stringify(got.warnings));
  });

  test('an unquoted list item with a colon, which YAML reads as a one-pair mapping, still names its label', async () => {
    for (const labels of ['[type: bug, mode: afk]', '\n  - type: bug\n  - mode: afk']) {
      const got = await check(reads(withTemplate('.github/ISSUE_TEMPLATE/bug.yml', form(labels))));
      assert.deepEqual(got.templates.map((t) => t.file), ['.github/ISSUE_TEMPLATE/bug.yml'], labels);
      assert.match(String(got.templates[0]?.fault), /"mode: afk"/);
    }
  });

  test('a Markdown template saved with a byte order mark still has its front matter read', async () => {
    const got = await check(reads(withTemplate('.github/ISSUE_TEMPLATE/feature.md', `\uFEFF${markdown('"mode: afk"')}`)));
    assert.deepEqual(got.templates.map((t) => t.file), ['.github/ISSUE_TEMPLATE/feature.md']);
  });

  test('the repo\'s tree is listed once, for the globs and the templates both', async () => {
    let listed = 0;
    const files = withTemplate('.github/ISSUE_TEMPLATE/bug.yml', form('[triaged]'));
    const withReview = { ...files, '.github/governor.json': file({ ...base(), pickup: { ready: ['mode: afk', 'triaged'], claim: 'claimed' }, prReview: { prompt: 'Check it.', humanOnly: [{ glob: '.github/**', reason: 'r' }] } }) };
    const got = await check({ ...reads(withReview), paths: async () => { listed += 1; return { paths: Object.keys(withReview), truncated: false }; } });
    assert.deepEqual(got.errors, []);
    assert.equal(got.templates.length, 1);
    assert.equal(listed, 1);
  });

  test('a template path with a comma or colon stays one annotation property', async () => {
    const lines: string[] = [];
    await run({
      env: { GITHUB_REPOSITORY: 'acme/factory', GITHUB_TOKEN: 'ghs_fake', CONFIG_CHECK_REF: 'a'.repeat(40) },
      reads: () => reads(withTemplate('.github/ISSUE_TEMPLATE/bug, crash: report.yml', form('["mode: afk"]'))),
      log: (line) => lines.push(line),
    });
    assert.ok(lines.some((l) => l.startsWith('::error file=.github/ISSUE_TEMPLATE/bug%2C crash%3A report.yml,title=')), lines.join('\n'));
  });

  test('the run fails, with an error annotation on the template', async () => {
    const lines: string[] = [];
    const code = await run({
      env: { GITHUB_REPOSITORY: 'acme/factory', GITHUB_TOKEN: 'ghs_fake', CONFIG_CHECK_REF: 'a'.repeat(40) },
      reads: () => reads(withTemplate('.github/ISSUE_TEMPLATE/bug.yml', form('["mode: afk"]'))),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 1);
    assert.ok(lines.some((l) => /^::error file=\.github\/ISSUE_TEMPLATE\/bug\.yml,title=[^:]*ready label[^:]*::/.test(l)), lines.join('\n'));
    assert.ok(!lines.some((l) => l.startsWith('::error file=.github/governor.json')), lines.join('\n'));
  });
});

describe('the run on the runner', () => {
  const env = { GITHUB_REPOSITORY: 'acme/factory', GITHUB_TOKEN: 'ghs_fake', CONFIG_CHECK_REF: 'a'.repeat(40) };

  test('writes each fault as an error annotation on the file, each warning as a warning, and fails on an error', async () => {
    const lines: string[] = [];
    const code = await run({
      env,
      reads: () => ({ ...reads({ '.github/governor.json': '{ nope\n%' }) }),
      log: (line) => lines.push(line),
    });
    assert.equal(code, 1);
    const error = lines.find((l) => l.startsWith('::error '));
    assert.match(String(error), /^::error file=\.github\/governor\.json,title=governor would refuse this file once it merges::not JSON/);
    assert.doesNotMatch(String(error), /\n/);
  });

  test('passes with warnings, which never fail the run', async () => {
    const lines: string[] = [];
    const code = await run({ env, reads: () => reads({}), log: (line) => lines.push(line) });
    assert.equal(code, 0);
    assert.ok(lines.some((l) => l.startsWith('::warning file=.github/governor.json')));
  });

  test('refuses an environment that names no repo, token or commit', async () => {
    for (const drop of ['GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'CONFIG_CHECK_REF']) {
      const { [drop]: _gone, ...rest } = env as Record<string, string>;
      await assert.rejects(run({ env: rest, reads: () => reads({}), log: () => {} }), new RegExp(drop));
    }
  });
});

describe('the REST reads, on the caller\'s token', () => {
  const REF = 'b'.repeat(40);
  type Answer = { status: number, body: unknown };
  const fake = (answers: Record<string, Answer>) => {
    const asked: string[] = [];
    const api = async (path: string) => {
      asked.push(path);
      const a = answers[path];
      if (a === undefined) throw new Error(`unexpected ${path}`);
      if (a.status !== 200) throw Object.assign(new Error(`GET ${path}: HTTP ${a.status}`), { status: a.status });
      return a.body;
    };
    return { asked, r: restReads(api, 'acme/factory', REF) };
  };
  const b64 = (s: string) => Buffer.from(s).toString('base64');

  test('reads a file at the pull request\'s head, and a 404 as no file', async () => {
    const { r, asked } = fake({
      [`/repos/acme/factory/contents/.github/governor.json?ref=${REF}`]: { status: 200, body: { type: 'file', encoding: 'base64', content: b64('{}') } },
      [`/repos/acme/factory/contents/prompts/a%20b.md?ref=${REF}`]: { status: 404, body: null },
      [`/repos/acme/factory/contents/prompts?ref=${REF}`]: { status: 200, body: [] },
    });
    assert.equal(await r.read('.github/governor.json'), '{}');
    assert.equal(await r.read('prompts/a b.md'), null);
    await assert.rejects(r.read('prompts'), /no file GitHub sent the text of/);
    assert.equal(asked.length, 3);
  });

  test('lists the head\'s tree, the repo\'s labels page by page, and an issue\'s body', async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `l${i}` }));
    const { r } = fake({
      [`/repos/acme/factory/git/trees/${REF}?recursive=1`]: { status: 200, body: { truncated: false, tree: [{ path: 'a', type: 'blob' }, { path: 'd', type: 'tree' }, { path: 'd/b', type: 'blob' }] } },
      '/repos/acme/factory/labels?per_page=100&page=1': { status: 200, body: page(100) },
      '/repos/acme/factory/labels?per_page=100&page=2': { status: 200, body: page(3) },
      '/repos/acme/factory/issues/7': { status: 200, body: { body: 'hello' } },
      '/repos/acme/factory/issues/8': { status: 404, body: null },
    });
    assert.deepEqual(await r.paths(), { paths: ['a', 'd/b'], truncated: false });
    assert.equal((await r.labels()).length, 103);
    assert.equal(await r.issueBody(7), 'hello');
    assert.equal(await r.issueBody(8), null);
  });
});

type Step = { name?: string, run?: string, uses?: string, env?: Record<string, string> };
type Job = { 'runs-on': string, permissions: Record<string, string>, steps: Step[] };
type Workflow = { on: { workflow_call: { inputs: Record<string, { description?: string, type: string, required?: boolean, default?: unknown }>, secrets?: unknown } }, permissions?: unknown, jobs: Record<string, Job> };

describe('the workflow a served repo calls', () => {
  const text = () => readFileSync(WORKFLOW_PATH, 'utf8');
  const workflow = () => yaml.load(text()) as Workflow;
  const job = () => {
    const jobs = Object.values(workflow().jobs);
    assert.equal(jobs.length, 1, 'one job');
    return jobs[0] as Job;
  };

  test('is called with workflow_call and takes the commit it is pinned to, required', () => {
    const { on } = workflow();
    assert.deepEqual(Object.keys(on), ['workflow_call']);
    assert.deepEqual(on.workflow_call.inputs.commit, { description: on.workflow_call.inputs.commit?.description, type: 'string', required: true });
  });

  test('runs on the caller\'s own token with contents: read alone, uses no action, and holds no secret', () => {
    const wf = workflow();
    assert.equal(wf.on.workflow_call.secrets, undefined);
    assert.deepEqual(wf.permissions, {});
    assert.deepEqual(job().permissions, { contents: 'read' });
    for (const s of job().steps) assert.equal(s.uses, undefined, `${s.name} uses an action`);
    assert.doesNotMatch(text(), /secrets\./);
    assert.ok(job().steps.some((s) => s.env?.GITHUB_TOKEN === '${{ github.token }}'));
  });

  test('fetches this repo at the commit it is given, installs the task\'s dependencies, and runs the check on the pull request\'s head', () => {
    const steps = job().steps;
    const all = steps.map((s) => s.run ?? '').join('\n');
    const commitVar = Object.entries(steps.flatMap((s) => Object.entries(s.env ?? {})).reduce<Record<string, string>>((o, [k, v]) => ({ ...o, [k]: v }), {}))
      .find(([, v]) => v === '${{ inputs.commit }}')?.[0];
    assert.ok(commitVar !== undefined, 'the commit reaches the step through env, never spliced into the script');
    assert.match(all, new RegExp(`git fetch [^\\n]*https://github\\.com/t-d-d/gh-governor(\\.git)? "\\$${commitVar}"`));
    assert.match(all, /\[0-9a-f\]\{40\}/, 'refuses a commit that is not 40 hex digits');
    assert.match(all, /npm ci --ignore-scripts --omit=dev/);
    assert.match(all, /node "?\$RUNNER_TEMP\/governor\/checker\/config-check\.mjs"?/);
    const checkStep = steps.find((s) => (s.run ?? '').includes('config-check.mjs'));
    assert.equal(checkStep?.env?.CONFIG_CHECK_REF, '${{ github.event.pull_request.head.sha || github.sha }}');
    assert.doesNotMatch(all, /\$\{\{/, 'no expression inside a script, where GitHub would splice it in');
  });
});

describe('the check says what a trust list exposes, and which unset list it narrowed', () => {
  const env = { GITHUB_REPOSITORY: 'acme/factory', GITHUB_TOKEN: 'ghs_fake', CONFIG_CHECK_REF: 'a'.repeat(40) };
  const WIDE = ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'];
  const wide = () => reads({ '.github/governor.json': file({ ...base(), trust: { auto: WIDE, task: WIDE } }) }, { labels: ['mode: afk'] });

  test('trust.auto beyond owners, members and collaborators is an exposure, in its own wording and not among the cannot-work warnings', async () => {
    const got = await check(wide());
    assert.deepEqual([got.errors, got.templates, got.warnings], [[], [], []]);
    // trust.auto may reach no further than trust.task, so the file widens
    // both, and each is an exposure of its own.
    assert.equal(got.exposures?.length, 2);
    const said = got.exposures?.find((e) => e.startsWith('trust.auto: '));
    assert.match(String(said), /^trust\.auto: lets in CONTRIBUTOR authors/);
    assert.ok(got.exposures?.some((e) => e.startsWith('trust.task: lets in CONTRIBUTOR authors')), JSON.stringify(got.exposures));
    for (const route of [/periodic/, /conflicts/]) assert.match(String(said), route);
    assert.doesNotMatch(String(said), /blocker closes/, 'a blocker\'s close sets nothing going by itself');
    assert.doesNotMatch(String(said), /cannot work/);
  });

  test('the run writes it as a warning under a title of its own, and passes', async () => {
    const lines: string[] = [];
    const code = await run({ env, reads: () => wide(), log: (line) => lines.push(line) });
    assert.equal(code, 0);
    const line = lines.find((l) => l.startsWith('::warning ') && l.includes('trust.auto'));
    assert.ok(line !== undefined, lines.join('\n'));
    assert.match(line, /^::warning file=\.github\/governor\.json,title=this file lets more authors' text set governor going::/);
    assert.doesNotMatch(line, /cannot work/);
    assert.ok(lines.some((l) => /governor reads it, with 2 warnings\.$/.test(l)), 'the summary counts both exposures');
  });

  test('an unset trust.auto narrowed to fit trust.task is listed as a notice', async () => {
    const narrow = reads({ '.github/governor.json': file({ ...base(), trust: { task: ['OWNER'] } }) }, { labels: ['mode: afk'] });
    const got = await check(narrow);
    assert.deepEqual(got.exposures, undefined);
    assert.deepEqual(got.narrowed, ['trust.auto: the file leaves it unset, so governor narrows it to OWNER to fit inside trust.task']);
    const lines: string[] = [];
    assert.equal(await run({ env, reads: () => narrow, log: (line) => lines.push(line) }), 0);
    assert.ok(lines.some((l) => /^::notice file=\.github\/governor\.json,title=governor narrowed a trust list this file leaves unset::trust\.auto: /.test(l)), lines.join('\n'));
  });

  test('trust.relay beyond the three is an exposure that says whose text reaches a running session, with a line for each bot it names', async () => {
    const got = await check(reads({ '.github/governor.json': file({ ...base(), trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'coderabbitai[bot]', 'NONE'] } }) }, { labels: ['mode: afk'] }));
    assert.deepEqual([got.errors, got.templates, got.warnings], [[], [], []]);
    const [people, bot, ...rest] = got.exposures ?? [];
    assert.deepEqual(rest, []);
    assert.match(String(people), /^trust\.relay: lets in NONE authors/);
    assert.match(String(people), /running session/);
    assert.match(String(bot), /^trust\.relay: lets in coderabbitai\[bot\], a bot: /);
    assert.match(String(bot), /quotes strangers' issues/);
  });

  test('a file naming BOT fails the check, saying to name the bot', async () => {
    const got = await check(reads({ '.github/governor.json': file({ ...base(), trust: { relay: ['OWNER', 'MEMBER', 'COLLABORATOR', 'BOT'] } }) }, { labels: ['mode: afk'] }));
    assert.equal(got.errors.length, 1);
    assert.match(String(got.errors[0]), /name each bot by its login/);
  });

  test('beside the lists it reports, the check says governor\'s own App passes every list; at the defaults it says nothing of it', async () => {
    const named = reads({ '.github/governor.json': file({ ...base(), trust: { auto: ['OWNER', 'dependabot[bot]'], task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'dependabot[bot]'] } }) }, { labels: ['mode: afk'] });
    const lines: string[] = [];
    assert.equal(await run({ env, reads: () => named, log: (line) => lines.push(line) }), 0);
    assert.ok(lines.some((l) => /^::warning file=\.github\/governor\.json,title=[^:]*::trust\.auto: lets in dependabot\[bot\], a bot: /.test(l)), lines.join('\n'));
    assert.ok(lines.some((l) => /^::warning file=\.github\/governor\.json,title=[^:]*::trust\.task: lets in dependabot\[bot\], a bot: /.test(l)), lines.join('\n'));
    assert.ok(lines.some((l) => /^::notice file=\.github\/governor\.json,title=[^:]*::Governor's own App passes every list/.test(l)), lines.join('\n'));
    const plain: string[] = [];
    await run({ env, reads: () => reads({ '.github/governor.json': file(base()) }, { labels: ['mode: afk'] }), log: (line) => plain.push(line) });
    assert.ok(!plain.some((l) => /own App/.test(l)), plain.join('\n'));
  });

  test('a relay the file narrows lists the unset auto and task it narrowed', async () => {
    const got = await check(reads({ '.github/governor.json': file({ ...base(), trust: { relay: ['OWNER'] } }) }, { labels: ['mode: afk'] }));
    assert.deepEqual(got.exposures, undefined);
    assert.deepEqual(got.narrowed, [
      'trust.auto: the file leaves it unset, so governor narrows it to OWNER to fit inside trust.relay',
      'trust.task: the file leaves it unset, so governor narrows it to OWNER to fit inside trust.relay',
    ]);
  });

  test('trust.task beyond the three is an exposure that says whose issues and PRs work may be about', async () => {
    const got = await check(reads({ '.github/governor.json': file({ ...base(), trust: { task: ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE'] } }) }, { labels: ['mode: afk'] }));
    assert.deepEqual(got.warnings, []);
    const [said, ...rest] = got.exposures ?? [];
    assert.deepEqual(rest, []);
    assert.match(String(said), /^trust\.task: lets in NONE authors/);
  });

  test('at the defaults the verdict carries neither', async () => {
    const got = await check(reads({ '.github/governor.json': file(base()) }, { labels: ['mode: afk'] }));
    assert.deepEqual(got, { errors: [], templates: [], warnings: [] });
  });
});
