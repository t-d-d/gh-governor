/**
 * A ticket's own wait: a body that opens with `Blocked until: <YYYY-MM-DD>`,
 * or with a time of day after the date, in UTC: `Blocked until: <YYYY-MM-DD>
 * <HH:MM>`. The wait ends at 00:00 UTC on a date, or at the time.
 *
 * The rule that holds the ticket is the shared readiness rule's
 * (`isWaiting`, scripts/lib/ready-work.mjs), and the reader carries what the
 * line says (`waitOf`). Every pickup path applies it: the sweep, a ready
 * label's fire and a blocker's close. The hold needs no switch, and nor does
 * what governor says when it cannot read the line: a warning in the log and
 * one comment on the ticket, under {@link WAIT_UNREADABLE_MARKER}, which a
 * later turn finds before it writes another. That comment is an error
 * report, not a feature.
 *
 * With a repo's `waits` switch on, every session governor starts there is
 * told how to make a ticket wait ({@link waitPrompt}). Where the file also
 * sets `waits.label`, the filer adds that label with the line, so GitHub
 * lists every waiting ticket by it, and the hourly fire takes it off each
 * open ticket whose date has passed, or that has no line and got the label
 * from governor ({@link clearWaitLabels}), before that fire's sweep. The
 * same fire adds it to each ready ticket its sweep read that lacks it and
 * that its line holds, by a date still to come or a line governor cannot
 * read ({@link addWaitLabels}), so a ticket whose filer forgot the label
 * still shows it. Governor adds it nowhere else, and keeps
 * no state of its own for a wait: the line and the label are the record.
 */

import { carryHolds, carryOf, isWaiting } from '../scripts/lib/ready-work.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';

/** The log event for a `Blocked until:` line governor cannot read. */
export const WAIT_UNREADABLE = 'dispatch-wait-unreadable';

/** The marker on governor's one comment about an unreadable line. */
export const WAIT_UNREADABLE_MARKER = '<!-- governor:wait-unreadable -->';

/**
 * The comment a ticket gets when governor cannot read its line. The value is
 * quoted as code, so an `@handle` or `#N` in it neither notifies nor links.
 *
 * @param {string} value What followed `Blocked until:`.
 */
export const waitUnreadableComment = (value) => {
  const said = value === '' ? 'holds no date' : `says \`${value.replace(/`/g, "'")}\``;
  return [
    `Governor cannot read the date on this ticket's \`Blocked until:\` line, which ${said}, so it is holding the ticket.`,
    'Write the date as `Blocked until: YYYY-MM-DD` on the body\'s first line, or as `Blocked until: YYYY-MM-DD HH:MM` for a time of day in UTC, or delete the line to free the ticket.',
    '',
    WAIT_UNREADABLE_MARKER,
  ].join('\n');
};

/**
 * @typedef {import('./told.mjs').Tell} Tell
 *   The message to the ticket's spec owner of a comment governor just
 *   posted on it (`specOwnerTeller`, dispatch/told.mjs). The comment is a
 *   record for people, which the relay sends to nobody, so the turn that
 *   posts a warning only the spec owner can act on tells it. It never
 *   throws: a send that fails is logged, and the comment stands.
 */

/**
 * Say something once on a ticket: nothing where its thread carries `marker`.
 * With `tell`, the spec owner hears the comment once, when it is posted.
 *
 * @param {{ allComments: (n: number) => Promise<Array<{ body: string }>>, comment: (n: number, body: string) => Promise<void> }} reader
 * @param {number} issue
 * @param {string} marker
 * @param {string} text
 * @param {Tell | undefined} [tell]
 * @returns {Promise<'commented' | 'already told'>}
 */
export const sayOnce = async (reader, issue, marker, text, tell) => {
  const thread = await reader.allComments(issue);
  if (thread.some((c) => String(c.body ?? '').includes(marker))) return 'already told';
  await reader.comment(issue, text);
  if (tell !== undefined) await tell(issue, text);
  return 'commented';
};

/**
 * Say that a ticket's line cannot be read: a warning in the log every time,
 * and one comment on the ticket, unless its thread already carries the
 * marker. A thread or a comment that fails is logged at error and skipped:
 * the ticket is held either way, and the next turn tries again, so a failed
 * read is never taken for a thread without the marker.
 *
 * @param {{
 *   reader: { allComments: (n: number) => Promise<Array<{ body: string }>>, comment: (n: number, body: string) => Promise<void> },
 *   repo: string,
 *   issue: number,
 *   value: string,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 *   tell?: Tell | undefined,
 * }} args `tell`: the spec owner's message of the comment, under the
 *   switch of the feature whose turn posts it.
 * @returns {Promise<'commented' | 'already told' | 'failed'>}
 */
export const reportUnreadable = async ({ reader, repo, issue, value, log, tell }) => {
  log(WAIT_UNREADABLE, { level: 'warn', repo, issue, value, reason: 'its `Blocked until:` line holds no date governor can read, so the ticket is held' });
  try {
    return await sayOnce(reader, issue, WAIT_UNREADABLE_MARKER, waitUnreadableComment(value), tell);
  } catch (error) {
    log(WAIT_UNREADABLE, { level: 'error', repo, issue, value, error: messageOf(error), reason: 'the ticket is held, and governor could not say so on it this turn' });
    return 'failed';
  }
};

/** The log event for a `Blocked until: blockers carry` line that holds a ticket or holds nothing. */
export const WAIT_CARRY = 'dispatch-wait-carry';

/** The marker on governor's one comment about a line whose label a closed blocker lacks. */
export const WAIT_CARRY_MARKER = '<!-- governor:wait-carry -->';

/** The marker on governor's one comment about a line that holds nothing, as the ticket has no blocker. */
export const WAIT_UNLINKED_MARKER = '<!-- governor:wait-unlinked -->';

/** A label quoted as code, so an `@handle` or `#N` in it neither notifies nor links. @param {string} label */
const quoted = (label) => `\`${label.replace(/`/g, "'")}\``;

/** @param {readonly string[]} items */
const joined = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/**
 * The comment a ticket gets when every blocker it can see is closed and its
 * `Blocked until: blockers carry <label>` line still holds it: the label,
 * each blocker that lacks it, by its repo where that is another, and how
 * many governor cannot see.
 *
 * @param {string} label
 * @param {ReadonlyArray<{ number: number, repo?: string }>} lacking
 * @param {number} hidden
 * @param {string} repo The ticket's.
 * @param {boolean} [uncounted] GitHub gave no count of its blockers, and
 *   the rows held none.
 */
export const waitCarryComment = (label, lacking, hidden, repo, uncounted = false) => {
  const refs = lacking.map((b) => (b.repo === undefined || b.repo.toLowerCase() === repo.toLowerCase() ? `#${b.number}` : `${b.repo}#${b.number}`));
  const lacks = refs.length === 0 ? '' : ` ${joined(refs)} ${refs.length === 1 ? 'does' : 'do'} not carry it.`;
  const unseen = hidden === 0 ? '' : ` Governor cannot see ${hidden === 1 ? 'one blocker' : `${hidden} blockers`} of this ticket, in a repo its App is not installed on, so it cannot tell whether ${hidden === 1 ? 'that blocker carries' : 'they carry'} the label.`;
  const uncount = uncounted ? ' GitHub did not count this ticket\'s blockers, and listed none governor can see, so governor cannot tell whether it has one in a repo its App is not installed on.' : '';
  return [
    `This ticket's \`Blocked until:\` line waits for the label ${quoted(label)} on every blocker, so governor is holding it.${lacks}${unseen}${uncount}`,
    'Adding the label to each blocker frees the ticket, and so does deleting the line.',
    '',
    WAIT_CARRY_MARKER,
  ].join('\n');
};

/**
 * The comment a ticket gets when its `Blocked until: blockers carry <label>`
 * line holds nothing, as no `blocked by` link names a blocker.
 *
 * @param {string} label
 */
export const waitUnlinkedComment = (label) => [
  `This ticket's \`Blocked until:\` line waits for the label ${quoted(label)} on its blockers, but it has no \`blocked by\` link, so the line holds nothing and governor does not hold the ticket.`,
  'Link the issues it waits for as blocking it to make the line hold.',
  '',
  WAIT_UNLINKED_MARKER,
].join('\n');

/**
 * Say once on a ticket what its `Blocked until: blockers carry` line does: a
 * line in the log every time, and one comment under `marker`, as an
 * unreadable line's is said ({@link reportUnreadable}).
 *
 * @param {{ reader: Parameters<typeof sayOnce>[0], repo: string, issue: number, log: (event: string, context?: Record<string, unknown>) => void, tell?: Tell | undefined }} args
 * @param {string} marker
 * @param {string} text
 * @param {Record<string, unknown>} context
 * @returns {Promise<'commented' | 'already told' | 'failed'>}
 */
const reportLine = async ({ reader, repo, issue, log, tell }, marker, text, context) => {
  log(WAIT_CARRY, { level: 'info', repo, issue, ...context });
  try {
    return await sayOnce(reader, issue, marker, text, tell);
  } catch (error) {
    log(WAIT_CARRY, { level: 'error', repo, issue, ...context, error: messageOf(error), reason: 'governor could not say so on the ticket this turn, and the next turn tries again' });
    return 'failed';
  }
};

/**
 * Say that a ticket's line holds it for want of its label on a closed
 * blocker, or on one governor cannot see: one comment, posted once.
 *
 * @param {{ reader: Parameters<typeof sayOnce>[0], repo: string, issue: number, label: string, lacking: ReadonlyArray<{ number: number, repo?: string }>, hidden: number, uncounted?: boolean, log: (event: string, context?: Record<string, unknown>) => void, tell?: Tell | undefined }} args
 */
export const reportCarry = (args) => reportLine(args, WAIT_CARRY_MARKER, waitCarryComment(args.label, args.lacking, args.hidden, args.repo, args.uncounted), {
  label: args.label, lacking: args.lacking, hidden: args.hidden, ...(args.uncounted === true ? { uncounted: true } : {}), outcome: 'held: a blocker lacks the label its Blocked until: line waits for',
});

/**
 * Say that a ticket's line holds nothing, as it has no blocker: one
 * comment, posted once. The ticket is not held.
 *
 * @param {{ reader: Parameters<typeof sayOnce>[0], repo: string, issue: number, label: string, log: (event: string, context?: Record<string, unknown>) => void, tell?: Tell | undefined }} args
 */
export const reportUnlinked = (args) => reportLine(args, WAIT_UNLINKED_MARKER, waitUnlinkedComment(args.label), {
  label: args.label, outcome: 'not held: its Blocked until: line waits for a label on its blockers, and it has none',
});

// ── The wait label and the line sessions are told, under the `waits` switch ──

/**
 * The line that ends every launch's prompt in a repo with `waits` on, after
 * the line on signing posts (dispatch/turn.mjs).
 */
export const WAIT_PROMPT = 'To make a ticket wait until a date, start its body with the line `Blocked until: YYYY-MM-DD`. Governor does not start it before 00:00 UTC on that date. To make it wait until a time of day, write `Blocked until: YYYY-MM-DD HH:MM`, in UTC. To make it wait until every issue blocking it carries a label, such as a `deployed: ` label, add a `blocked by` link to each of those issues, then start its body with the line `Blocked until: blockers carry <label>`.';

/**
 * The line on making a ticket wait, naming the repo's wait label where its
 * file sets one.
 *
 * @param {string | undefined} label The file's `waits.label`.
 */
export const waitPrompt = (label) => (label === undefined
  ? WAIT_PROMPT
  : `${WAIT_PROMPT} Add the label \`${label}\` with the line. Governor takes the label off once the line no longer holds the ticket.`);

/** The log event for what the hourly fire did with a ticket's wait label. */
export const WAIT_LABEL = 'dispatch-wait-label';

/**
 * @typedef {{
 *   readyIssues: (labels: readonly string[]) => Promise<Array<{ number: number, labels?: readonly string[], wait?: import('../scripts/lib/ready-work.mjs').Wait | undefined, totalBlockers?: number }>>,
 *   removeLabel: (n: number, label: string) => Promise<void>,
 *   labelAdds: (n: number) => Promise<Array<{ label: string, ours?: boolean }>>,
 *   blockers?: (n: number) => Promise<ReadonlyArray<import('../scripts/lib/ready-work.mjs').StatusBlocker>>,
 * }} LabelReader
 *   The open issues carrying every label named, each with what its
 *   `Blocked until:` line says and every blocker its dependency summary
 *   counts, a label's removal, an issue's label additions, oldest first,
 *   each saying whether governor's App made it, and an issue's
 *   `blocked_by` rows, read only for a line that waits for a label on them.
 */

/**
 * The hourly fire's pass over one repo's wait label: list the open issues
 * carrying it, and take it off each whose line is readable and whose date
 * has passed, or whose line waits for a label every blocker now carries
 * (`carryOf`), read from its `blocked_by` rows. A ticket whose date is
 * still to come, whose line cannot be read, or whose blocker still lacks
 * the line's label keeps the label. A ticket with no line loses it only where its
 * newest add of the label, in any case, was governor's App
 * ({@link addWaitLabels}), read from its label events: its filer deleted
 * the line governor added the label for. Where a person added it last, or
 * no add of it is on record, it stays, since a repo may use the same label
 * for waits a routine clears. A label GitHub says is already gone counts as
 * cleared.
 *
 * A list or a ticket's label events that cannot be read, or a removal that
 * fails, is logged at error and returned in `unread`, and the next fire
 * tries again. The other tickets still go, and the event reads go side by
 * side.
 *
 * @param {{ reader: LabelReader, repo: string, label: string, now: number, log: (event: string, context?: Record<string, unknown>) => void }} args
 * @returns {Promise<{ cleared: number[], unread: Array<{ repo: string, error: string }> }>}
 */
export const clearWaitLabels = async ({ reader, repo, label, now, log }) => {
  /** @type {number[]} */
  const cleared = [];
  /** @type {Array<{ repo: string, error: string }>} */
  const unread = [];
  /** @type {Awaited<ReturnType<LabelReader['readyIssues']>>} */
  let rows;
  try {
    rows = await reader.readyIssues([label]);
  } catch (error) {
    const message = messageOf(error);
    log(WAIT_LABEL, { level: 'error', repo, label, error: message, reason: 'the tickets carrying the wait label could not be listed, so the next fire tries again' });
    return { cleared, unread: [{ repo, error: `wait label: ${message}` }] };
  }
  /** @type {Array<{ number: number, until?: string | undefined, why: 'date' | 'ours' | 'carry' }>} */
  const freed = rows
    .filter(({ wait }) => wait !== undefined && 'until' in wait && !isWaiting({ wait }, now))
    .map(({ number, wait }) => ({ number, until: wait !== undefined && 'until' in wait ? wait.until : undefined, why: /** @type {const} */ ('date') }));
  // A ticket with no line: the label comes off only where governor's App
  // added it last. GitHub lists only tickets carrying the label, so each
  // lineless ticket costs one events read a fire, a person's included,
  // since its label stays. A row that does not show the label is skipped.
  const same = (/** @type {string} */ name) => name.toLowerCase() === label.toLowerCase();
  const lineless = await Promise.all(rows.filter(({ wait, labels }) => wait === undefined && (labels ?? []).some(same)).map(async ({ number }) => {
    try {
      const adds = (await reader.labelAdds(number)).filter((add) => same(add.label));
      return adds.at(-1)?.ours === true ? number : null;
    } catch (error) {
      const message = messageOf(error);
      log(WAIT_LABEL, { level: 'error', repo, issue: number, label, error: message, reason: 'it has no Blocked until: line and its label events could not be read, so the label stays and the next fire tries again' });
      unread.push({ repo, error: `wait label #${number}: ${message}` });
      return null;
    }
  }));
  for (const number of lineless) if (number !== null) freed.push({ number, why: 'ours' });
  // A line that waits for a label on the blockers: one blockers read each,
  // side by side. A read that fails keeps the label for the next fire.
  const carried = await Promise.all(rows.filter(({ wait }) => wait !== undefined && 'carry' in wait).map(async (row) => {
    try {
      if (reader.blockers === undefined) throw new Error('this reader reads no blockers');
      return carryHolds(carryOf(row, await reader.blockers(row.number))) ? null : row.number;
    } catch (error) {
      const message = messageOf(error);
      log(WAIT_LABEL, { level: 'error', repo, issue: row.number, label, error: message, reason: 'its Blocked until: line waits for a label on its blockers, which could not be read, so the label stays and the next fire tries again' });
      unread.push({ repo, error: `wait label #${row.number}: ${message}` });
      return null;
    }
  }));
  for (const number of carried) if (number !== null) freed.push({ number, why: 'carry' });
  for (const { number, until, why } of freed) {
    const outcome = why === 'date' ? 'removed: its date has passed' : why === 'carry' ? 'removed: every blocker carries the label its Blocked until: line waits for' : 'removed: it has no Blocked until: line and governor added it';
    try {
      await reader.removeLabel(number, label).catch((error) => {
        if (/** @type {{ status?: number }} */ (error)?.status !== 404) throw error;
      });
      cleared.push(number);
      log(WAIT_LABEL, { repo, issue: number, label, until, outcome });
    } catch (error) {
      const message = messageOf(error);
      const reason = why === 'date' ? 'its date has passed and the label stays, so the next fire tries again' : why === 'carry' ? 'its line no longer holds it and the label stays, so the next fire tries again' : 'it has no line and governor added the label, which stays, so the next fire tries again';
      log(WAIT_LABEL, { level: 'error', repo, issue: number, label, until, error: message, reason });
      unread.push({ repo, error: `wait label #${number}: ${message}` });
    }
  }
  return { cleared, unread };
};

/**
 * The hourly fire's second pass over one repo's wait label: add it to each
 * ready ticket the sweep read that its line holds (`waiting`,
 * scripts/lib/dispatch-router.mjs) and that does not carry it already, in
 * any case, as GitHub matches labels. A ticket whose date has passed is not
 * held, so it is never here, and the first pass's removal stands. It runs
 * only on a fire that sweeps the repo, so with pickup's `sweepHours` above
 * one it runs that much less often, and with pickup off never.
 *
 * The adds go side by side, so they leave the turn's time to the
 * launches. A ticket GitHub says is gone (404, or 410 for a deleted one)
 * needs no label, and is logged at info. Any other add that fails is logged
 * at error and returned in `unread`, and the repo's next sweep tries again.
 * The other adds still go.
 *
 * @param {{
 *   reader: { addLabels: (n: number, labels: string[]) => Promise<void> },
 *   repo: string,
 *   label: string,
 *   held: ReadonlyArray<{ issue: number, labels: readonly string[] }>,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 * }} args
 * @returns {Promise<{ added: number[], unread: Array<{ repo: string, error: string }> }>}
 */
export const addWaitLabels = async ({ reader, repo, label, held, log }) => {
  /** @type {Array<{ repo: string, error: string }>} */
  const unread = [];
  const lacking = held.filter(({ labels }) => !labels.some((on) => on.toLowerCase() === label.toLowerCase()));
  const outcomes = await Promise.all(lacking.map(async ({ issue }) => {
    try {
      await reader.addLabels(issue, [label]);
      log(WAIT_LABEL, { repo, issue, label, outcome: 'added: its Blocked until: line holds it' });
      return issue;
    } catch (error) {
      const message = messageOf(error);
      const status = /** @type {{ status?: number }} */ (error)?.status;
      if (status === 404 || status === 410) {
        log(WAIT_LABEL, { level: 'info', repo, issue, label, error: message, outcome: 'not added: the ticket is gone' });
        return null;
      }
      log(WAIT_LABEL, { level: 'error', repo, issue, label, error: message, reason: 'its line holds it and the label could not be added, so the repo\'s next sweep tries again' });
      unread.push({ repo, error: `wait label #${issue}: ${message}` });
      return null;
    }
  }));
  return { added: outcomes.filter((n) => n !== null), unread };
};
