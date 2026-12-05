/**
 * A quote reply too long to relay whole drops its quote first. Where the
 * quote goes whole, a note in front says so, and the reply is cut to the
 * limit less that note and its blank line, so the excerpt stays within the
 * limit. The note a cut puts after the kept text, naming what it left out,
 * is not counted, as for every cut body.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { routeEvent } from '../dispatch/webhook/route.mjs';

const REPO = 'acme/factory';
const SESSION = 'https://claude.ai/code/session_01PRSESSIONXYZ';
const footer = `\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n${SESSION}`;
const alice = { login: 'alice', type: 'User' };
const prIssue = { number: 12, user: alice, author_association: 'OWNER', title: 'Add the retry', html_url: `https://github.com/${REPO}/pull/12`, body: `The change.${footer}`, pull_request: { url: 'x' } };

/** The cap on a relayed body, from dispatch/webhook/mention.mjs. */
const EXCERPT_CHARS = 1500;

const messageFor = (body: string) => {
  const fires = routeEvent({
    event: 'issue_comment',
    payload: { repository: { full_name: REPO }, action: 'created', issue: prIssue, comment: { id: 1, body, html_url: `${prIssue.html_url}#issuecomment-1`, user: alice, author_association: 'OWNER' } },
    owners: ['acme'],
    appId: 5075844,
  }).fires.map((f) => f.fire as { kind: string, session?: string, text?: string });
  const fire = fires.find((f) => f.kind === 'message' && f.session === SESSION);
  assert.ok(fire, `a message to ${SESSION}`);
  return String(fire.text);
};

/**
 * The excerpt a message quotes, unquoted, from the quote's first line to the
 * last, less the note a cut ends on.
 */
const keptText = (message: string) => {
  const lines = message.split('\n');
  const first = lines.findIndex((l) => l.startsWith('> > [… a quote of'));
  assert.ok(first >= 0, 'the message says the quote was dropped');
  const last = lines.findIndex((l, i) => i > first && /^> \[… \d+ more characters at the URL above\]$/.test(l));
  assert.ok(last > first, 'the reply is cut');
  return lines.slice(first, last).map((l) => l.replace(/^> ?/, '')).join('\n');
};

describe('a relayed excerpt whose quote is dropped whole stays within its limit', () => {
  for (const length of [EXCERPT_CHARS, EXCERPT_CHARS - 20, EXCERPT_CHARS * 3]) {
    test(`a reply of ${length} characters`, () => {
      const quote = `> ${'q'.repeat(400)}`;
      const reply = 'r'.repeat(length);
      const kept = keptText(messageFor(`${quote}\n\n${reply}`));
      assert.ok(kept.length <= EXCERPT_CHARS, `${kept.length} characters kept`);
      assert.match(kept, /^> \[… a quote of 402 characters at the URL above\]\n\nr+$/);
    });
  }
});
