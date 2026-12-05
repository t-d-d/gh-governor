/**
 * A title, a session name or a post's words cut to fit is cut on a
 * character. A cut that would land between the two halves of a surrogate
 * pair, such as an emoji or a letter outside the Basic Multilingual Plane,
 * steps back before the pair, so the text never ends in a lone surrogate.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { routeEvent } from '../dispatch/webhook/route.mjs';
import { MENTION, editWords } from '../dispatch/webhook/mention.mjs';
import { DEPENDABOT, POST_WORDS_CHARS, TITLE_LIMIT, build, postWords } from '../dispatch/webhook/fire.mjs';
import { planWorkflow } from '../dispatch/workflow.mjs';
import { ownerMessage } from '../dispatch/review.mjs';
import { FACTORY_WORKFLOWS, MESSAGE_RUN_URL, MESSAGE_SHA, coverageOver, mergedPull } from './helpers/dispatch-workflows.ts';

const REPO = 'acme/factory';
const OWNERS = ['acme'];
const EMOJI = '😀';
// A letter outside the Basic Multilingual Plane, so it survives `wordsOf`.
const ASTRAL_LETTER = '\u{20000}';
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('a title or session name is cut on a character, not inside a surrogate pair', () => {
  test('an unblocked fire\'s titles leave no lone surrogate', () => {
    // The cut at TITLE_LIMIT - 1 units falls between the halves of the emoji.
    const title = `${'t'.repeat(TITLE_LIMIT - 2)}${EMOJI}${'x'.repeat(10)}`;
    const fire = build.unblocked({ issue: 5, blocker: { repo: REPO, number: 4, title }, pr: { number: 6, title, url: `https://github.com/${REPO}/pull/6` } });
    for (const cut of [fire.blocker.title, fire.pr?.title]) {
      assert.doesNotMatch(String(cut), LONE);
      assert.equal(cut, `${'t'.repeat(TITLE_LIMIT - 2)}…`);
    }
  });

  test('a summons\'s session name leaves no lone surrogate', () => {
    const prefix = `${MENTION} #717 `;
    // The cut at 100 units falls between the halves of the emoji.
    const title = `${'t'.repeat(99 - prefix.length)}${EMOJI}tail`;
    const routed = routeEvent({
      event: 'issue_comment',
      payload: {
        action: 'created',
        issue: { number: 717, title, html_url: `https://github.com/${REPO}/issues/717` },
        comment: { id: 77, body: `${MENTION} please look`, html_url: `https://github.com/${REPO}/issues/717#issuecomment-77`, user: { login: 't-d-d', type: 'User' }, author_association: 'MEMBER' },
        repository: { full_name: REPO },
      },
      owners: OWNERS,
    });
    const fire = routed.fires.map((f) => f.fire as { kind: string, sessionName?: string }).find((f) => f.kind === 'dispatch');
    assert.ok(fire, routed.reason);
    assert.doesNotMatch(String(fire.sessionName), LONE);
    assert.equal(fire.sessionName, `${prefix}${'t'.repeat(99 - prefix.length)}`);
  });

  test('a scheduled red run\'s session name leaves no lone surrogate', () => {
    // `Scheduled ` is 10 units, so the cut at 100 falls inside the emoji.
    const name = `${'n'.repeat(89)}${EMOJI}`;
    const routed = routeEvent({
      event: 'workflow_run',
      payload: {
        action: 'completed',
        workflow_run: { id: 500, name, path: '.github/workflows/nightly.yml', workflow_id: 77, head_branch: 'main', head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'failure', html_url: `https://github.com/${REPO}/actions/runs/500`, event: 'schedule', run_attempt: 1 },
        repository: { full_name: REPO, default_branch: 'main' },
      },
      owners: OWNERS,
    });
    const fire = routed.fires.map((f) => f.fire as { kind: string, sessionName?: string }).find((f) => f.kind === 'dispatch');
    assert.ok(fire, routed.reason);
    assert.doesNotMatch(String(fire.sessionName), LONE);
    assert.equal(fire.sessionName, `Scheduled ${'n'.repeat(89)}`);
  });
});

describe('the task\'s session names are cut on a character, not inside a surrogate pair', () => {
  /** A red run of `name` at `path` on main, as the receiver fires it. */
  const red = (name: string, path: string) => ({ kind: 'workflow', name, path, branch: 'main', event: 'push', runId: 500, url: MESSAGE_RUN_URL, conclusion: 'failure', headSha: MESSAGE_SHA });
  /** The triage session's name, or the fallback's where a session is told. */
  const named = async (invocation: unknown, coverage: unknown, workflows: unknown = FACTORY_WORKFLOWS) => {
    const plan = await planWorkflow({ invocation: invocation as never, coverage: coverage as never, workflows: workflows as never });
    return String(plan.triage?.sessionName ?? plan.notes[0]?.fallback?.sessionName);
  };
  /** A title whose emoji straddles the 100th unit once `prefix` is put before it. */
  const straddling = (prefix: string) => `${'t'.repeat(99 - prefix.length)}${EMOJI}tail`;

  test('a red CI run of several merges leaves no lone surrogate in its triage session\'s name', async () => {
    const name = `${'n'.repeat(99)}${EMOJI}`;
    const cut = await named(red(name, FACTORY_WORKFLOWS.ci), coverageOver([mergedPull(1), mergedPull(2)]));
    assert.doesNotMatch(cut, LONE);
    assert.equal(cut, 'n'.repeat(99));
  });

  test('a red CI run of a Dependabot bump leaves no lone surrogate in its triage session\'s name', async () => {
    const bump = { ...mergedPull(799, DEPENDABOT), title: straddling('CI red #799 ') };
    const cut = await named(red('CI', FACTORY_WORKFLOWS.ci), coverageOver([bump]));
    assert.doesNotMatch(cut, LONE);
    assert.equal(cut, `CI red #799 ${'t'.repeat(87)}`);
  });

  test('a red CI run of one PR leaves no lone surrogate in its fallback session\'s name', async () => {
    const pull = { ...mergedPull(799), title: straddling('CI red #799 ') };
    const cut = await named(red('CI', FACTORY_WORKFLOWS.ci), coverageOver([pull]));
    assert.doesNotMatch(cut, LONE);
    assert.equal(cut, `CI red #799 ${'t'.repeat(87)}`);
  });

  test('a red deploy leaves no lone surrogate in its triage session\'s name', async () => {
    const target = `${'p'.repeat(99)}${EMOJI}`;
    const workflows = { ...FACTORY_WORKFLOWS, triage: [target] };
    const cut = await named(red('Deliver', '.github/workflows/deliver.yml'), coverageOver([mergedPull(799)], { label: `deployed: ${target}` }), workflows);
    assert.doesNotMatch(cut, LONE);
    assert.equal(cut, `P${'p'.repeat(98)}`);
  });

  test('a PR review\'s fallback session name leaves no lone surrogate', () => {
    const pull = { number: 767, title: straddling('PR review #767 '), html_url: `https://github.com/${REPO}/pull/767` };
    const cut = String(ownerMessage({ pull, text: 'Waits for a description edit: name the cost (test 3).', acts: true }).fallback?.sessionName);
    assert.doesNotMatch(cut, LONE);
    assert.equal(cut, `PR review #767 ${'t'.repeat(84)}`);
  });
});

describe('a post\'s words are cut on a character, not inside a surrogate pair', () => {
  test('postWords leaves no lone surrogate', () => {
    // The cut at POST_WORDS_CHARS units falls between the halves of the letter.
    const words = postWords(`${'a'.repeat(POST_WORDS_CHARS - 1)}${ASTRAL_LETTER}`);
    assert.doesNotMatch(words, LONE);
    assert.equal(words, 'a'.repeat(POST_WORDS_CHARS - 1));
  });

  test('editWords leaves no lone surrogate', () => {
    const words = editWords('one', `${'a'.repeat(POST_WORDS_CHARS - 1)}${ASTRAL_LETTER}`);
    assert.doesNotMatch(words, LONE);
    assert.equal(words, 'a'.repeat(POST_WORDS_CHARS - 1));
  });
});
