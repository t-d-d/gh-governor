/**
 * The PR body's grammar, as the dispatcher reads it: the tickets a body
 * closes (its top `Closes #N` lines, and any closing reference below them),
 * the owners its Verification tables and Left for later name, and the marker
 * and digest a PR review's comment ends with.
 *
 * Pure and config-free: the review (dispatch/review.mjs), the conflict
 * turn (dispatch/conflicts.mjs) and the coverage plan
 * (dispatch/coverage.mjs) import it, none of them the human-only list.
 */

import { createHash } from 'node:crypto';
import { REVIEW_MARKER } from './webhook/review-comment.mjs';
import { CLOSING, withoutQuietComments } from './webhook/closing.mjs';

/**
 * @typedef {import('../scripts/lib/github-app.mjs').ThreadRow} ThreadRow
 */

/** A Markdown heading: its level and text. */
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

/**
 * A code fence's opening line: its indent, then a run of three or more
 * backticks with no backtick after it on the line (one after it makes an
 * inline code span), or of tildes. Any indent opens one, as a fence inside
 * a list item is indented with the item.
 */
const FENCE = /^([ \t]*)(?:(`{3,})(?!.*`)|(~{3,}))/;
/** A line that could close a fence: its indent, and a run alone on the line. */
const FENCE_CLOSE = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;
/** A line an HTML comment opens, which hides every line down to the one its `-->` is on. */
const COMMENT_BLOCK = /^ {0,3}<!--/;

/** An inline code span: a run of backticks, then text, then a run of the same length. */
const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
/** An inline HTML comment, closed on its line. */
const INLINE_COMMENT = /<!--[\s\S]*?-->/g;

/**
 * Each line as a reader sees it, as GitHub shows it: a line inside a code
 * fence, or one that opens or closes it, is empty. So is every line of a
 * comment that opens a line, down to the line its `-->` is on. A comment
 * elsewhere hides its own text only, when `-->` closes it on its line; an
 * opener with no closer there is text. A comment opener inside a code
 * span opens no comment.
 *
 * @param {string[]} lines
 * @returns {string[]}
 */
const visibleLines = (lines) => {
  let comment = false;
  /** @type {{ run: string, indent: number } | null} The open fence, null outside one. */
  let fence = null;
  return lines.map((line) => {
    if (fence !== null) {
      const close = FENCE_CLOSE.exec(line);
      const run = close?.[2] ?? '';
      // A closer may sit at most three columns deeper than its opener.
      if (close && run[0] === fence.run[0] && run.length >= fence.run.length && (close[1] ?? '').length <= fence.indent + 3) fence = null;
      return '';
    }
    if (comment) {
      if (line.includes('-->')) comment = false;
      return '';
    }
    const open = FENCE.exec(line);
    if (open) {
      fence = { run: /** @type {string} */ (open[2] ?? open[3]), indent: (open[1] ?? '').length };
      return '';
    }
    if (COMMENT_BLOCK.test(line)) {
      comment = !line.slice(line.indexOf('<!--') + 4).includes('-->');
      return '';
    }
    // Code spans masked to spaces of the same length, so a comment's
    // place in the mask is its place in the line.
    const masked = line.replace(CODE_SPAN, (m) => ' '.repeat(m.length));
    let kept = '';
    let at = 0;
    for (const m of masked.matchAll(INLINE_COMMENT)) {
      kept += line.slice(at, m.index);
      at = (m.index ?? 0) + m[0].length;
    }
    return kept + line.slice(at);
  });
};

/**
 * The lines of each section whose heading matches, down to the next
 * heading at its level or above, each as a reader sees it
 * (`visibleLines`). A heading `stays` matches ends no section: it is a
 * line within it.
 *
 * @param {string} body
 * @param {RegExp} title
 * @param {RegExp} [stays]
 * @returns {string[]}
 */
const sectionLines = (body, title, stays) => {
  /** @type {string[]} */
  const lines = [];
  let level = 0;
  for (const line of visibleLines(body.split('\n'))) {
    const heading = stays?.test(line) ? null : HEADING.exec(line);
    if (heading) {
      const depth = /** @type {string} */ (heading[1]).length;
      if (title.test(/** @type {string} */ (heading[2]))) { level = depth; continue; }
      if (level > 0 && depth <= level) level = 0;
    }
    if (level > 0) lines.push(line);
  }
  return lines;
};

/** @param {string} text @returns {number[]} */
const numbersIn = (text) => [...text.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1]));

/** @param {string} row */
const cells = (row) => row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());

const SEPARATOR = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
/** The second table's label, alone on its line: a heading (its closing run of # included), bold or plain, with or without a closing colon. Prose that uses the words is no label. */
const BEYOND = /^\s*(?:#+\s*)?[*_]*beyond the (?:issue|ticket)[*_]*(?:[:.][*_]*)?(?:\s+#+)?\s*$/i;
const LIST_OWNER = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?[*_`]*#(\d+)\b/;

/**
 * The tickets a PR body names as owners, once each, in order: every number
 * in the `Green at` cells of the Verification section's tables, and the
 * number each Left for later line opens with. A table with no `Green at`
 * column (receipts) names no owner.
 *
 * The table directly under a line that is the label "Beyond the issue" or
 * "Beyond the ticket" and nothing else is the second table: checks the PR
 * adds for its own reasons, each row naming the issue that will run it.
 * Its numbers are `beyond`, owners of no criterion, and the review checks
 * each is open as it checks the first table's. The label covers that one
 * table, with only blank lines between them: a table after it names owners
 * of criteria again, and a line of prose between ends the label. A label
 * written as a heading, at any level, stays within the Verification
 * section. A label with other words on its line is no label. Text inside
 * an HTML comment or a code fence is read as a blank line: no label, no
 * table row and no heading, and a Left for later line there owns nothing.
 * A number
 * elsewhere, a PR a row builds on, is context, not an owner.
 *
 * @param {string} body
 * @returns {{ verification: number[], beyond: number[], later: number[] }}
 */
export const namedOwners = (body) => {
  /** @type {number[]} */
  const verification = [];
  /** @type {number[]} */
  const beyond = [];
  /** @type {number | null} The owner column of the table being read, -1 for none; null between tables. */
  let column = null;
  /** Whether a label waits for its table. */
  let label = false;
  /** Whether the table being read is the second table. */
  let second = false;
  for (const line of sectionLines(body, /^verification\b/i, BEYOND)) {
    if (!line.trim().startsWith('|')) {
      column = null;
      second = false;
      if (line.trim() === '') continue;
      // The label covers the table directly under it: any other line between them ends it.
      label = BEYOND.test(line);
      continue;
    }
    const row = cells(line);
    if (column === null) {
      second = label;
      label = false;
      column = row.findIndex((c) => /green at/i.test(c));
      continue;
    }
    if (column === -1 || SEPARATOR.test(line.trim())) continue;
    (second ? beyond : verification).push(...numbersIn(row[column] ?? ''));
  }
  const later = sectionLines(body, /^left for later\b/i).flatMap((line) => {
    const found = LIST_OWNER.exec(line);
    return found ? [Number(found[1])] : [];
  });
  return { verification: [...new Set(verification)], beyond: [...new Set(beyond)], later: [...new Set(later)] };
};

const MARKER = /<!-- governor:pr-review [0-9a-f]{40} [0-9a-f]{64}(?: [0-9a-f]{64})? -->/;

/**
 * The marker a review's comment ends with: the head and the body reviewed,
 * and, where the model was asked or its pass reused, the digest of what it
 * read (`readDigest`, dispatch/checklist.mjs).
 *
 * @param {string} headSha
 * @param {string} bodySha
 * @param {string | null} [readSha]
 */
export const reviewMarker = (headSha, bodySha, readSha = null) => `${REVIEW_MARKER}${headSha} ${bodySha}${readSha === null ? '' : ` ${readSha}`} -->`;

/** The body as the marker names it. @param {string} body */
export const bodyDigest = (body) => createHash('sha256').update(body).digest('hex');

/**
 * The newest review on the thread: the last comment the dispatcher's own
 * App posted carrying a marker, and its text without the marker, which the
 * review edits in place. A person's or another bot's comment carrying a
 * marker is not one. The review's verdict is in the state table, never read
 * from this comment: a person with write access can edit governor's comment
 * too.
 *
 * @param {ThreadRow[]} thread Oldest first.
 * @returns {{ id: number, text: string } | null}
 */
export const lastReview = (thread) => {
  for (const row of [...thread].reverse()) {
    if (row.ours && MARKER.test(row.body)) return { id: row.id, text: row.body.replace(MARKER, '').trim() };
  }
  return null;
};

/** What may sit before a top line's first reference: a list marker. */
const LIST_MARKER = /^[ \t]*(?:[-*+][ \t]+)?$/;
/** What may sit between two references of one line, and after the last. */
const BETWEEN = /^\s*[,;.&]?\s*(?:and\s+)?$/i;
const AFTER = /^[\s.,;]*$/;
/**
 * Whether a line is nothing but its closing references: at most a list
 * marker before them, punctuation or "and" between, punctuation after.
 *
 * @param {string} line
 * @param {RegExpMatchArray[]} matches The line's `CLOSING` matches, at least one.
 */
const onlyReferences = (line, matches) => {
  let end = 0;
  for (const [i, m] of matches.entries()) {
    const index = /** @type {number} */ (m.index);
    if (!(i === 0 ? LIST_MARKER : BETWEEN).test(line.slice(end, index))) return false;
    end = index + m[0].length;
  }
  return AFTER.test(line.slice(end));
};

/**
 * Each closing reference GitHub reads in a body, in order, with whether it
 * is on one of the body's top `Closes #N` lines: `#N`, a colon after the
 * keyword included, and this repository's issue by its URL or
 * `owner/repo#N`, which GitHub closes too. Another repository's issue is
 * none of this one's: `foreignClosings` reads those. Code is read like
 * the rest: nothing says GitHub skips a reference in it.
 *
 * The top is the body's opening lines, blank lines and HTML comments
 * holding no closing reference aside (`withoutQuietComments`), each holding
 * nothing but closing references (`onlyReferences`). It ends at the first
 * line holding anything else, and every reference from that line on is
 * below it.
 *
 * @param {string} body
 * @param {string} [repo] This repository, `owner/repo`; without it only `#N` counts.
 * @returns {Array<{ number: number, text: string, top: boolean }>}
 */
const closingReferences = (body, repo) => everyClosing(body).filter((r) => r.slug === undefined || r.slug.toLowerCase() === repo?.toLowerCase());

/**
 * Every closing reference in a body, whatever repository it names: `slug`
 * is the `owner/repo` it names, undefined for a bare `#N`.
 *
 * @param {string} body
 * @returns {Array<{ slug: string | undefined, number: number, text: string, top: boolean }>}
 */
const everyClosing = (body) => {
  /** @type {Array<{ slug: string | undefined, number: number, text: string, top: boolean }>} */
  const refs = [];
  let inTop = true;
  for (const line of withoutQuietComments(body).split('\n')) {
    const matches = [...line.matchAll(CLOSING)];
    const top = inTop && matches.length > 0 && onlyReferences(line, matches);
    if (!top && line.trim() !== '') inTop = false;
    for (const m of matches) refs.push({ slug: m[1] ?? m[2], number: Number(m[3]), text: m[0], top });
  }
  return refs;
};

/**
 * The tickets a body closes: each its top `Closes #N` lines name, once
 * each, in order. A closing reference below them is `proseClosings`'.
 *
 * @param {string} body
 * @param {string} [repo] This repository, `owner/repo`; without it only `#N` counts.
 * @returns {number[]}
 */
export const closingTickets = (body, repo) => [...new Set(closingReferences(body, repo).filter((r) => r.top).map((r) => r.number))];

/**
 * Every issue a body closes as GitHub reads it, at the top or not, once
 * each, in order.
 *
 * @param {string} body
 * @param {string} [repo] This repository, `owner/repo`; without it only `#N` counts.
 * @returns {number[]}
 */
export const closedBy = (body, repo) => [...new Set(closingReferences(body, repo).map((r) => r.number))];

/**
 * The closing references below a body's top `Closes #N` lines, once each by
 * issue, as written: "#12 fixed #11" in prose. GitHub closes them all
 * the same, so each is an edit to ask for, even one naming a
 * ticket the top closes too.
 *
 * @param {string} body
 * @param {string} [repo] This repository, `owner/repo`; without it only `#N` counts.
 * @returns {Array<{ number: number, text: string }>}
 */
export const proseClosings = (body, repo) => {
  const seen = new Set();
  return closingReferences(body, repo).flatMap(({ number, text, top }) => {
    if (top || seen.has(number)) return [];
    seen.add(number);
    return [{ number, text }];
  });
};

/**
 * The closing references to another repository's issue, at the top or
 * below it, once each by issue, as written. GitHub closes them when the PR
 * merges, but a PR closes tickets in its own repo only: the review cannot
 * read another repo's ticket, nor would this repo's deploy labels speak
 * for it.
 *
 * @param {string} body
 * @param {string} [repo] This repository, `owner/repo`; without it none is read as another's.
 * @returns {Array<{ repo: string, number: number, text: string }>}
 */
export const foreignClosings = (body, repo) => {
  if (repo === undefined) return [];
  const seen = new Set();
  return everyClosing(body).flatMap(({ slug, number, text }) => {
    if (slug === undefined || slug.toLowerCase() === repo.toLowerCase()) return [];
    const key = `${slug.toLowerCase()}#${number}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ repo: slug, number, text }];
  });
};
