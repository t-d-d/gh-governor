/**
 * Who set work going, judged by the repo's `trust.start` (dispatch/trust.mjs).
 *
 * A ready label counts only when its latest add was by someone in `start`,
 * or by governor's own App (`startRefused`, scripts/lib/ready-work.mjs).
 * The selection judges it before the cap counts a ticket, and the claim's
 * second read judges it again ({@link judgeReady}).
 *
 * At the default `start` nothing is looked up: someone without triage
 * access can add a label only through an issue template, so an adder other
 * than the ticket's author is in the three, and the author's association is
 * on the issue. Where a repo narrows `start`, governor looks the adder up
 * ({@link startKinds}): `OWNER` is the repo owner's login; on a user's
 * repo anyone else who can add a label is a `COLLABORATOR`; on an org's
 * repo the repo's outside-collaborator list tells `COLLABORATOR` from
 * `MEMBER`. A lookup that fails counts the label for nothing that turn.
 * An issue assigned to the summons account is a summons by its assigner,
 * looked up the same way (dispatch/dispatch-fire.mjs).
 */

import { addedBy, authorHasSay, botAdd, readsAdders, startRefused } from '../scripts/lib/ready-work.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';
import { narrows } from './trust.mjs';

/**
 * The two reads a lookup needs: whether the repo's owner is a `User` or an
 * `Organization`, and the logins of the repo's outside collaborators.
 *
 * @typedef {{
 *   repoOwnerType: () => Promise<string>,
 *   outsideCollaborators: () => Promise<string[]>,
 * }} StartLookups
 */

/**
 * What each of `logins` counts as in `trust.start`, keyed by the login in
 * lower case. A login the lookup could not place is left out, and `error`
 * says why. The repo's owner is placed with nothing read.
 *
 * @param {{ reader: StartLookups, repo: string, logins: readonly string[] }} args
 * @returns {Promise<{ kinds: Map<string, string>, error?: string }>}
 */
export const startKinds = async ({ reader, repo, logins }) => {
  const owner = String(repo.split('/')[0] ?? '').toLowerCase();
  /** @type {Map<string, string>} */
  const kinds = new Map();
  const others = [...new Set(logins.map((l) => l.toLowerCase()))].filter((l) => {
    if (l !== owner) return true;
    kinds.set(l, 'OWNER');
    return false;
  });
  if (others.length === 0) return { kinds };
  try {
    if (await reader.repoOwnerType() !== 'Organization') {
      for (const l of others) kinds.set(l, 'COLLABORATOR');
      return { kinds };
    }
    const outside = new Set((await reader.outsideCollaborators()).map((l) => l.toLowerCase()));
    for (const l of others) kinds.set(l, outside.has(l) ? 'COLLABORATOR' : 'MEMBER');
    return { kinds };
  } catch (error) {
    return { kinds, error: messageOf(error) };
  }
};

/**
 * A ready ticket that a person `trust.start` leaves out readied: each label
 * that does not count, who added it, and what they count as.
 *
 * @typedef {{ repo: string, issue: number, start: readonly string[], by: Array<{ label?: string, actor: string, kind: string }> }} Unstarted
 *   `label`: on a readying, the label; a summons has none. `actor`: the
 *   login, empty where the fire carries only an association.
 */

/**
 * A ready ticket whose adders governor could not look up this turn.
 *
 * @typedef {{ repo: string, issue: number, logins: string[], error: string }} Unlooked
 */

/**
 * @typedef {{ counts: true }
 *   | { counts: false, outsider: import('../scripts/lib/dispatch-router.mjs').Outsider }
 *   | { counts: false, unstarted: Unstarted }
 *   | { counts: false, unread: Unlooked }} Judged
 *   `outsider`: a template, a bot or no event added a ready label, a repo
 *   fault, said at warn. `unstarted`: a person outside `start` did, the
 *   repo's own choice, said at info. `unread`: an adder could not be
 *   looked up, said at warn, with no comment.
 */

/**
 * Whether a ready ticket's ready labels count under the repo's
 * `trust.start`. Its label events are read only where `readsAdders` says
 * so; a read that fails throws, as any other read of the ticket does. Each
 * adder but the author and governor's App is looked up only where `start`
 * is narrowed.
 *
 * @param {{
 *   reader: Partial<StartLookups> & { labelAdds: (n: number) => Promise<import('../scripts/lib/ready-work.mjs').LabelAdd[]> },
 *   repo: string,
 *   ticket: { number: number, author?: string, association?: string },
 *   ready: readonly string[],
 *   start: readonly string[],
 * }} args
 * @returns {Promise<Judged>}
 */
export const judgeReady = async ({ reader, repo, ticket, ready, start }) => {
  if (!readsAdders(ticket, start)) return { counts: true };
  const adds = await reader.labelAdds(ticket.number);
  const { kindOf, failed } = await kindsOf({ reader, repo, ticket, adds, labels: ready, start });
  const refused = startRefused(ticket, adds, ready, start, kindOf);
  if (refused.length === 0) return { counts: true };
  // A label no event names yet, on a ticket whose author has a say, is
  // most likely one whose event lags the label: the next turn reads again,
  // and nothing is said on the ticket in the meantime.
  const lagging = authorHasSay(ticket) ? refused.filter((r) => r.why === 'unknown') : [];
  const faults = refused.filter((r) => r.why === 'template' || r.why === 'bot' || (r.why === 'unknown' && lagging.length === 0)).map((r) => r.label);
  if (faults.length > 0) {
    return { counts: false, outsider: { repo, issue: ticket.number, labels: faults, author: ticket.author ?? '', association: ticket.association ?? 'NONE', addedBy: addedBy(adds, faults) } };
  }
  if (lagging.length > 0) {
    return { counts: false, unread: { repo, issue: ticket.number, logins: [], error: `no labeled event names ${lagging.map((r) => r.label).join(', ')} yet` } };
  }
  const unread = refused.filter((r) => r.why === 'unread');
  if (unread.length > 0) {
    return { counts: false, unread: { repo, issue: ticket.number, logins: [...new Set(unread.map((r) => String(r.actor)))], error: failed ?? 'no lookup placed them' } };
  }
  return { counts: false, unstarted: { repo, issue: ticket.number, start, by: refused.map((r) => ({ label: r.label, actor: String(r.actor), kind: String(r.kind) })) } };
};

/**
 * Where `start` is narrowed, what each person whose add is the latest of
 * one of `labels` counts as, other than the author, governor's App and a
 * bot, looked up ({@link startKinds}); `failed` says why a lookup failed.
 * At the default `start` nobody is looked up, and `kindOf` is undefined.
 *
 * @param {{
 *   reader: Partial<StartLookups>,
 *   repo: string,
 *   ticket: { author?: string, association?: string },
 *   adds: import('../scripts/lib/ready-work.mjs').LabelAdd[],
 *   labels: readonly string[],
 *   start: readonly string[],
 * }} args
 * @returns {Promise<{ kindOf?: (login: string) => string | null, failed?: string }>}
 */
const kindsOf = async ({ reader, repo, ticket, adds, labels, start }) => {
  if (!narrows(start)) return {};
  const author = String(ticket.author ?? '').toLowerCase();
  const logins = startRefused(ticket, adds, labels, start, () => null)
    .filter((r) => r.why === 'unread' && r.actor !== null && r.actor.toLowerCase() !== author)
    .map((r) => String(r.actor));
  const { kinds, error } = logins.length === 0
    ? { kinds: new Map(), error: undefined }
    : await startKinds({ reader: { repoOwnerType: reader.repoOwnerType ?? noLookup, outsideCollaborators: reader.outsideCollaborators ?? noLookup }, repo, logins });
  return { kindOf: (login) => kinds.get(login.toLowerCase()) ?? null, ...(error === undefined ? {} : { failed: error }) };
};

/**
 * Which of `labels` on a ticket count under the repo's `trust.start`, by
 * the rule a ready label counts by ({@link judgeReady}): its latest add was
 * by someone in `start`, or by governor's own App. Pickup's `byLabel`
 * entries match only the labels that count (`pickupRun`,
 * dispatch/pickup.mjs). A label a template, a bot or no event added does
 * not count. Where someone who added one could not be looked up, or no
 * event names one yet on a ticket whose author has a say, `unread` says
 * why, and the caller starts nothing that turn. A read of the label
 * events that fails throws.
 *
 * @param {{
 *   reader: Partial<StartLookups> & { labelAdds: (n: number) => Promise<import('../scripts/lib/ready-work.mjs').LabelAdd[]> },
 *   repo: string,
 *   ticket: { number: number, author?: string, association?: string },
 *   labels: readonly string[],
 *   start: readonly string[],
 * }} args
 * @returns {Promise<{ counted: string[], uncounted: Array<{ label: string, actor: string | null }> } | { unread: string }>}
 */
export const countedLabels = async ({ reader, repo, ticket, labels, start }) => {
  if (labels.length === 0 || !readsAdders(ticket, start)) return { counted: [...labels], uncounted: [] };
  const adds = await reader.labelAdds(ticket.number);
  const { kindOf, failed } = await kindsOf({ reader, repo, ticket, adds, labels, start });
  const refused = startRefused(ticket, adds, labels, start, kindOf);
  // A label no event names yet, on a ticket whose author has a say, is
  // most likely one whose event lags the label, as `judgeReady` reads a
  // ready label: the next turn reads again.
  const lagging = authorHasSay(ticket) ? refused.filter((r) => r.why === 'unknown') : [];
  if (lagging.length > 0) return { unread: `no labeled event names ${lagging.map((r) => r.label).join(', ')} yet` };
  const unread = refused.filter((r) => r.why === 'unread');
  if (unread.length > 0) return { unread: `${unread.map((r) => `${r.label} (added by ${r.actor})`).join(', ')}: ${failed ?? 'no lookup placed them'}` };
  const out = new Set(refused.map((r) => r.label));
  return { counted: labels.filter((l) => !out.has(l)), uncounted: refused.map((r) => ({ label: r.label, actor: r.actor })) };
};

/**
 * Which of `labels` someone with `admin` on the repo added last, by a
 * ticket's `labeled` events, oldest first: the stricter rule a pickup
 * `byLabel` entry whose environment is a Remote Control bridge counts by
 * (`pickupRun`, dispatch/pickup.mjs). The login the repo's slug starts with
 * holds `admin` on a personal repo, so governor reads nothing for it; for
 * anyone else it reads their permission (`permissionOf`). Governor's own App
 * and other bots never count, and their permission is not read. `unnamed` holds each label
 * no event names. A permission read that fails throws, and the caller
 * starts nothing that turn.
 *
 * @param {{
 *   repo: string,
 *   adds: ReadonlyArray<import('../scripts/lib/ready-work.mjs').LabelAdd>,
 *   labels: readonly string[],
 *   permissionOf?: ((login: string) => Promise<string>) | undefined,
 * }} args
 * @returns {Promise<{ admitted: string[], others: Array<{ label: string, actor: string | null }>, unnamed: string[] }>}
 */
export const adminAdded = async ({ repo, adds, labels, permissionOf = noLookup }) => {
  const owner = String(repo.split('/')[0] ?? '').toLowerCase();
  /** @type {Awaited<ReturnType<typeof adminAdded>>} */
  const out = { admitted: [], others: [], unnamed: [] };
  /** Each login's permission, read once a call. @type {Map<string, Promise<string>>} */
  const read = new Map();
  /** @param {string} login */
  const isAdmin = async (login) => {
    const key = login.toLowerCase();
    if (key === owner) return true;
    let got = read.get(key);
    if (got === undefined) read.set(key, got = permissionOf(login));
    return await got === 'admin';
  };
  for (const label of labels) {
    const last = adds.filter((a) => a.label.toLowerCase() === label.toLowerCase()).at(-1);
    if (last === undefined) out.unnamed.push(label);
    else if (last.ours !== true && !botAdd(last) && last.actor !== '' && await isAdmin(last.actor)) out.admitted.push(label);
    else out.others.push({ label, actor: last.actor });
  }
  return out;
};

/** A reader that cannot look anyone up. @returns {Promise<never>} */
const noLookup = async () => {
  throw new Error('this reader cannot look up who added a label');
};
