/**
 * Label names as GitHub matches them: in any case. A repo's file may say
 * `mode: afk` where a ticket carries `MODE: AFK`, and GitHub calls those one
 * label. Every place governor asks whether a ticket carries a ready, claim
 * or waiver label reads it here, so no two places disagree about one
 * ticket. A label is removed by the name the ticket carries.
 */

/**
 * Whether two label names are one label.
 *
 * @param {string} a
 * @param {string} b
 */
export const sameLabel = (a, b) => a.toLowerCase() === b.toLowerCase();

/**
 * The name `on` carries for the label `name`, in whatever case it carries
 * it, or undefined where it does not carry it.
 *
 * @param {readonly string[] | undefined} on A ticket's label names.
 * @param {string} name
 * @returns {string | undefined}
 */
export const carriedName = (on, name) => (on ?? []).find((label) => sameLabel(label, name));

/**
 * Whether `on` carries the label `name`, in any case. The empty name, a
 * repo with no claim label, is carried by nothing.
 *
 * @param {readonly string[] | undefined} on
 * @param {string} name
 */
export const carries = (on, name) => name !== '' && carriedName(on, name) !== undefined;

/**
 * Whether `on` carries any of `names`, in any case.
 *
 * @param {readonly string[] | undefined} on
 * @param {readonly string[]} names
 */
export const carriesAny = (on, names) => names.some((name) => carries(on, name));
