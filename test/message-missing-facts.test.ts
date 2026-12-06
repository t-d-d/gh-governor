/**
 * A fire's facts are each optional where the payload may lack them: a ref's
 * page and number, a post's page, a head branch, a review's state, the login
 * of whoever acted. A message the task writes from them leaves out what is
 * missing, and never reads `undefined`.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { About, Summons, TicketAbout } from '../dispatch/webhook/fire.mjs';
import { messageText, summonsText, takeoverPrompt, ticketText } from '../dispatch/message-text.mjs';

const bare = { number: 12, title: 'A ticket' };
const nameless = { kind: 'NONE' };

const abouts: About[] = [
  { what: 'comment', ref: bare, pr: true, open: true, author: nameless, excerpt: 'On a PR.' },
  { what: 'comment', ref: bare, pr: false, open: true, author: nameless, excerpt: 'On an issue.' },
  { what: 'review comment', ref: bare, author: nameless, path: 'a.yml', excerpt: 'Inverted.' },
  { what: 'review', ref: bare, author: nameless, excerpt: 'Nits.' },
  { what: 'push', ref: bare, compare: 'https://github.com/acme/factory/compare/a...b' },
  { what: 'close', ref: bare, merged: true },
  { what: 'close', ref: bare, merged: false },
  { what: 'issue', ref: bare, action: 'labeled', open: true },
  { what: 'issue', ref: bare, action: 'unlabeled', open: true },
  { what: 'issue', ref: bare, action: 'closed', open: false },
  { what: 'issue', ref: bare, action: 'reopened', open: true },
  { what: 'issue', ref: bare, action: 'labeled', target: 'prod', open: true },
  { what: 'edit', ref: bare },
];

const summonses: Summons[] = [
  { what: 'comment', ref: bare, pr: true, open: true, author: nameless, excerpt: 'Fix it.' },
  { what: 'comment', ref: bare, pr: false, open: true, author: nameless, excerpt: 'Fix it.' },
  { what: 'review comment', ref: bare, author: nameless, path: 'a.yml', excerpt: 'Fix it.' },
  { what: 'review', ref: bare, author: nameless, excerpt: 'Fix it.' },
  { what: 'body', ref: bare, labels: [], author: nameless, excerpt: 'Fix it.' },
];

const reader = { roles: { issue: 12, owner: null, builders: [] }, holder: { role: 'spec owner' as const, merged: false }, state: 'open' as const };

describe('a message written from missing facts leaves them out', () => {
  test('no message, takeover, summons or ticket text reads undefined', () => {
    for (const about of abouts) {
      for (const text of [messageText(about), takeoverPrompt(about)]) assert.doesNotMatch(text, /undefined/, `${about.what}: ${text}`);
    }
    for (const about of [{ ...bare }, { title: 'No number' }, {}].map((ref) => ({ ...abouts[0]!, ref }) as About)) {
      assert.doesNotMatch(messageText(about), /undefined/, JSON.stringify(about.ref));
    }
    for (const summons of summonses) assert.doesNotMatch(summonsText(summons), /undefined/, summons.what);
    for (const summons of summonses.flatMap((s) => [{ title: 'No number' }, {}].map((ref) => ({ ...s, ref }) as Summons))) {
      assert.doesNotMatch(summonsText(summons), /undefined|#(?!\d)/, `${summons.what}: ${JSON.stringify(summons.ref)}`);
    }
    for (const about of abouts.filter((a): a is TicketAbout => a.what === 'edit' || a.what === 'issue' || (a.what === 'comment' && !a.pr))) {
      assert.doesNotMatch(ticketText(about, reader), /undefined/, about.what);
    }
  });

  test('a ref with no page is named without a link', () => {
    const text = messageText({ what: 'edit', ref: bare, by: 'bob' });
    assert.ok(text.startsWith('The body of #12 A ticket was edited by bob.\n'), text);
  });

  test('a delivery with no login leaves out the "by" clause', () => {
    const ref = { ...bare, url: 'https://github.com/acme/factory/pull/12' };
    assert.match(messageText({ what: 'close', ref, merged: true }), /\[#12 A ticket\]\(https:\/\/github\.com\/acme\/factory\/pull\/12\), merged\n/);
    assert.ok(messageText({ what: 'edit', ref }).startsWith(`The body of [#12 A ticket](${ref.url}) was edited.\n`));
    assert.match(messageText({ what: 'issue', ref, action: 'reopened', open: true }), /\) was reopened\.\n/);
  });

  test('an empty fact reads as a missing one', () => {
    const text = messageText({ what: 'review', ref: { ...bare, url: '' }, head: '', url: '', author: nameless, state: '', excerpt: 'Nits.' });
    assert.doesNotMatch(text, /\]\(\)|""|, state :/, text);
    assert.ok(messageText({ what: 'edit', ref: bare, by: '' }).startsWith('The body of #12 A ticket was edited.\n'));
  });

  test('a deploy label with no name says only where the ticket reached', () => {
    const text = messageText({ what: 'issue', ref: bare, action: 'labeled', target: 'prod', by: 'bob', open: true });
    assert.ok(text.startsWith('#12 A ticket reached prod by bob.\n'), text);
  });
});
