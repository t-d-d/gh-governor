/**
 * A long run of blank lines inside a quote, or inside a reply, does not use
 * up the limit on a relayed body. Each run counts as one blank line, so a
 * body that is short once its runs are squeezed is relayed whole, with no
 * note saying anything was left out.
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

describe('a run of blank lines inside a relayed body counts as one blank line', () => {
  const run = '\n'.repeat(1600);
  const cases = [
    { name: 'a run inside a quote', body: `> a${run}> b\n\nreply`, relayed: '> > a\n>\n> > b\n>\n> reply' },
    { name: 'a run inside a reply', body: `reply start${run}reply end`, relayed: '> reply start\n>\n> reply end' },
    { name: 'a run of lines holding only spaces inside a reply', body: `reply start${'\n  '.repeat(800)}\nreply end`, relayed: '> reply start\n>\n> reply end' },
    { name: 'a run of lines holding only no-break spaces inside a reply', body: `reply start${'\n '.repeat(800)}\nreply end`, relayed: '> reply start\n>\n> reply end' },
    // GitHub's quote reply marks a blank line of the quoted post with a bare `>`.
    { name: 'a run of bare quote markers inside a quote', body: `> a\n${'>\n'.repeat(800)}> b\n\nreply`, relayed: '> > a\n> >\n> > b\n>\n> reply' },
    { name: 'a run of nested quote markers holding spaces inside a quote', body: `> > a\n${'> > \n'.repeat(400)}> > b\n\nreply`, relayed: '> > > a\n> > >\n> > > b\n>\n> reply' },
  ];
  for (const { name, body, relayed } of cases) {
    test(name, () => {
      assert.ok(body.length > EXCERPT_CHARS, 'the raw body is past the limit');
      const message = messageFor(body);
      assert.ok(message.includes(relayed), `the body is relayed whole, squeezed:\n${message}`);
      assert.doesNotMatch(message, /\[… /, 'no note says anything was left out');
    });
  }
});
