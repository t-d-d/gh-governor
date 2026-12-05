/**
 * A quote reply whose quote and reply fit the limit, but whose blank lines
 * between them push the raw body past it, is relayed whole: the quote, a
 * blank line and the reply, with no note saying the quote was cut or
 * dropped. A note on the quote goes on only where the quote was shortened.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { routeEvent } from '../dispatch/webhook/route.mjs';
import { written } from './helpers/message-text.ts';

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
  }).fires.map((f) => written(f.fire) as { kind: string, session?: string, text?: string });
  const fire = fires.find((f) => f.kind === 'message' && f.session === SESSION);
  assert.ok(fire, `a message to ${SESSION}`);
  return String(fire.text);
};

describe('a quote reply that fits once its blank lines go is relayed whole', () => {
  const cases = [
    { name: 'a long quote', quote: `> ${'q'.repeat(300)}`, reply: 'r'.repeat(100) },
    { name: 'a quote shorter than the least kept beside a reply', quote: `> ${'q'.repeat(50)}`, reply: 'r'.repeat(1400) },
  ];
  for (const { name, quote, reply } of cases) {
    test(name, () => {
      const body = `${quote}${'\n'.repeat(1300)}${reply}`;
      assert.ok(body.length > EXCERPT_CHARS, 'the raw body is past the limit');
      const message = messageFor(body);
      assert.ok(message.includes(`> ${quote}\n>\n> ${reply}`), 'the quote, a blank line and the reply are relayed');
      assert.doesNotMatch(message, /\[… /, 'no note says anything was left out');
    });
  }
});
