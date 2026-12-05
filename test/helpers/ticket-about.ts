/**
 * A `ticket` fire's facts for the task's tests, one per event, on ticket 7
 * of acme/factory, and a receiver's ticket fire read as its spec owner
 * reads it: the task writes the text (dispatch/message-text.mjs), with no
 * builder found and no editor searched.
 */

import { ticketText } from '../../dispatch/message-text.mjs';
import type { TicketAbout } from '../../dispatch/webhook/fire.mjs';

export const TICKET_URL = 'https://github.com/acme/factory/issues/7';
const ref = { number: 7, title: 'A ticket', url: TICKET_URL };

/** A person's comment on ticket 7. */
export const COMMENT: TicketAbout = { what: 'comment', ref, pr: false, open: true, url: `${TICKET_URL}#issuecomment-70`, author: { login: 't-d-d', kind: 'MEMBER' }, excerpt: 'Does this need the empty case too?' };

/** What a role reads of {@link COMMENT}, above its role lines. */
export const COMMENT_TEXT = ['A comment on an issue.', '', `[#7 A ticket](${TICKET_URL})`, `[Comment](${TICKET_URL}#issuecomment-70) by t-d-d (MEMBER):`, '> Does this need the empty case too?'].join('\n');

/** What a role reads of a body edit of ticket 7 by t-d-d, above its edit and role lines. */
export const EDIT_TEXT = `The body of [#7 A ticket](${TICKET_URL}) was edited by t-d-d.`;

/**
 * The facts a ticket fire of `event` carries on ticket 7, in `state`.
 *
 * @param event the fire's event
 * @param state the issue's state after it
 */
export const ticketAbout = (event: 'comments' | 'close' | 'edit' = 'comments', state: 'open' | 'closed' = 'open'): TicketAbout => {
  if (event === 'comments') return { ...COMMENT, open: state === 'open' };
  if (event === 'close') return state === 'closed' ? { what: 'issue', ref, action: 'closed', reason: 'completed', by: 't-d-d', open: false } : { what: 'issue', ref, action: 'reopened', by: 't-d-d', open: true };
  return { what: 'edit', ref, by: 't-d-d' };
};

/**
 * A ticket fire with the facts its event and state call for, unless `over`
 * names its own.
 */
export const withAbout = <T extends Record<string, unknown>>(fire: T): T & { about: TicketAbout } => ({
  about: ticketAbout((fire.event ?? 'comments') as 'comments' | 'close' | 'edit', (fire.state ?? 'open') as 'open' | 'closed'),
  ...fire,
});

type Fire = { issue: number, about: TicketAbout, state: 'open' | 'closed', owner?: string };

/** A receiver's ticket fire as its spec owner reads it on an unclaimed ticket. */
export const ticketSaid = (fire: unknown) => {
  const f = fire as Fire;
  return ticketText(f.about, { roles: { issue: f.issue, owner: f.owner ?? null, builders: [] }, holder: { role: 'spec owner', merged: false }, state: f.state });
};
