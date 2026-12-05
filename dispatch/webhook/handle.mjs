/**
 * The handle a person writes to summon governor. It is written here once,
 * and every rule, message and session name reads it from here.
 */

/** The summons handle, the same in every deployment. */
export const MENTION = '@gov';

/**
 * A mention as GitHub links one, in any case: the handle not inside another
 * handle (`@gov-team`, `@governor`), an address, a domain (`@gov.uk`) or a
 * team or package scope (`@gov/sdk`). A `_` before it is markdown emphasis.
 */
export const MENTION_RE = new RegExp(`(?<![A-Za-z0-9@.-])${MENTION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.\\w|\\/)`, 'i');
