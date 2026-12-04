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
import { POST_WORDS_CHARS, TITLE_LIMIT, build, postWords } from '../dispatch/webhook/fire.mjs';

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
