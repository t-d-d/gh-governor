/**
 * Who made a ticket's body edit that leaves the owner link in place (PRD
 * #599, "A body edit that leaves the owner link in place"). The search
 * runs whatever `sessionRules` says; the nudges in step 3 run only under
 * it, and without it the owner is not told the editor was asked anything.
 *
 * Every session edits as the operator's login, so an `issues` `edited`
 * delivery cannot say whose edit it was, and the spec owner used to be told
 * the edit may be its own (`EDIT_SPEC_OWNER`). Most such edits are the
 * owner's own. Governor looks for the editor, the owner first:
 *
 * 1. The owner's own events are read ({@link readCandidate}), as the
 *    sign-off sweep reads them, from {@link EDIT_BEFORE_MS} before the edit
 *    to {@link EDIT_AFTER_MS} after it, for a tool call that edited the issue's
 *    body ({@link editedBody}). The window is anchored on the edit's time,
 *    the issue's `updated_at` in the payload, so a fire run late reads the
 *    same events.
 * 2. **Found**: the owner made it. It is not told of its own edit, and
 *    nobody is nudged.
 * 3. **Not found**: the other candidates, the login's live sessions in the
 *    repo ({@link candidatesOf}), are searched the same way, the owner left
 *    out ({@link searchCandidates}). One match is told once
 *    (`edit-unsigned`) to post its change as a comment, and the owner that
 *    another session edited its issue. Undecided: each candidate not ruled
 *    out is told once (`edit-unsigned-maybe`) the edit may be its own. All
 *    ruled out: nobody is nudged. In both, and where the other candidates
 *    could not be listed, the owner is told the edit was not found among
 *    its calls and may still be its own ({@link ownerLine}).
 * 4. **The owner's events cannot be read**: the owner gets the notice as it
 *    was, with `EDIT_SPEC_OWNER`.
 *
 * The search runs in the turn that tells the owner of the edit: the owner's
 * message (dispatch/turn.mjs) or the ticket fire (dispatch/ticket-fire.mjs),
 * both under `subscribeMessages`. An edit that moved the owner link is a
 * take (dispatch/take.mjs) and is not searched. The builder hears every
 * edit, as before. Text read from a session's events is never logged: a
 * `dispatch-editor` line names sessions, counts and reasons that quote no
 * event.
 *
 * Each nudge is a correction, so it goes once to a session for each kind,
 * recorded as `told#<session id>` / `<kind>` before it is sent.
 */

import { z } from 'zod';
import { GITHUB_SOURCE } from './deliveries.mjs';
import { brokenRule } from './session-rules.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';
import { archived, reposOf } from '../scripts/lib/session-branch.mjs';
import { EVENTS_PAGE } from '../scripts/lib/session-signoff.mjs';
import { wordsOf } from './webhook/fire.mjs';
import { EDIT_SPEC_OWNER } from './webhook/mention.mjs';
import { sameSession, sessionId } from './webhook/subscribe.mjs';

/** The log event for a search for a body edit's editor. */
export const EDITOR = 'dispatch-editor';

/** How long before the edit a candidate's update, and the events read, may start. */
export const EDIT_BEFORE_MS = 10 * 60 * 1000;

/** How long after the edit the events read run: the call's own event may land after the edit. */
export const EDIT_AFTER_MS = 60 * 1000;

/** How many pages of a candidate's events, newest first, are read to reach the window. */
export const EDIT_PAGES = 5;

/**
 * @typedef {import('./webhook/fire.mjs').BodyEdit} BodyEdit
 *   The edit's time, its issue's page and the new body's words around the change (`editWords`, dispatch/webhook/mention.mjs).
 * @typedef {{ searched: false, reason: string }
 *   | { searched: true, editor: string | null, maybe: string[], candidates: number, unread: number }} Found
 *   A search of the candidates. `searched: false`: the sessions list could
 *   not be read. Otherwise `editor` is the one session found, `maybe` the
 *   candidates not ruled out where the search could not decide, and both
 *   empty where every candidate was ruled out.
 * @typedef {(call: { name?: string | undefined, input?: unknown }, repo: string, on: number) => { text: string | null } | null} Match
 *   Whether a tool call made the act searched for on `repo`'s issue `on`,
 *   and the text its input carries: {@link editedBody}.
 * @typedef {(event: string, context?: Record<string, unknown>) => void} Log
 * @typedef {{ by: 'owner' }
 *   | { by: 'unknown', reason: string }
 *   | { by: 'other', found: Found }} EditFound
 *   `owner`: the owner's events show the edit. `unknown`: they could not be
 *   read, with a reason that quotes no event. `other`: they were read and
 *   do not, and `found` is the search of the other candidates.
 * @typedef {(on: number, edit: BodyEdit, owner: string) => Promise<EditFound>} FindEditor
 */

// ── Reading a session's calls from its events ───────────────────────────

/** A list row's id, `cse_…`, the session's URL `session_…`. */
const CSE_ID = /^cse_([A-Za-z0-9]+)$/;

/** An assistant message's content, where a tool call is a `tool_use` block. */
const ASSISTANT = z.object({ message: z.object({ content: z.array(z.looseObject({ type: z.string(), name: z.string().optional(), input: z.unknown().optional() })) }) });

/** The keys a GitHub tool's input names an issue or a PR by. */
export const NUMBER_KEYS = ['issue_number', 'issueNumber', 'pull_number', 'pullNumber', 'number'];

/** `text` with a regular expression's special characters escaped. @param {string} text */
export const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a `gh` command's `-R` / `--repo`, where it names one, is `repo`.
 *
 * @param {string} command
 * @param {string} repo `owner/name`
 */
export const repoNamedIn = (command, repo) => {
  const named = /(?:\s-R|--repo)[=\s]+["']?([^\s"']+)/.exec(command)?.[1]?.toLowerCase();
  return named === undefined || named === repo.toLowerCase() || named.endsWith(`/${repo.toLowerCase()}`);
};

/**
 * Whether a `gh api` command reads: `-X GET` with fields sends them as a query.
 *
 * @param {string} command
 */
export const readsOnly = (command) => /\s(?:-X|--method)[\s=]*["']?GET\b/i.test(command);

/**
 * The body a shell command that writes to GitHub carries: `{ text }`, the
 * command itself where it carries the body inline (`body=`, `--body`,
 * `-b`, a here document), `{ text: null }` where the shell expands it or it
 * is read from a file or stdin, and null where it carries none.
 *
 * @param {string} command
 * @returns {{ text: string | null } | null}
 */
export const shellBody = (command) => {
  // A body the shell expands, from a variable or a command, is not in the command's text.
  if (/(?:body=|--body[=\s]+|\s-b\s+)["']?\$/.test(command)) return { text: null };
  if (/body=(?!@)|--body[=\s]|\s-b\s|<</.test(command)) return { text: command };
  // A body read from a file or stdin.
  if (/body=@|--body-file[=\s]|--input[=\s]|\s-F\s+(?![\w[\]]+=)/.test(command)) return { text: null };
  return null;
};

/**
 * A here document's opener at the reader's place: `<<` or `<<-`, then its
 * delimiter, quoted in whole or in part or not at all.
 */
const HERE_DOC = /<<(-?)[ \t]*((?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"\\])+)/y;

/**
 * The commands of a shell line, each as its own text: the line split on
 * `;`, `&&`, `||` and newlines that stand outside quotes, a backslash
 * escape, a command substitution (`$(…)` or backquotes) and a here
 * document. A here document's lines stay with the command that opened it,
 * and a line that ends in a pipe runs on to the next. A comment (`#` at
 * the start of a word, to the end of its line) is no part of a command.
 * Parts that hold nothing but blanks are dropped, and each part is trimmed.
 *
 * @param {string} line
 * @returns {string[]}
 */
export const shellCommands = (line) => {
  /** @type {string[]} */
  const parts = [];
  let part = '';
  /**
   * The here documents opened on the current line, each with the index its command takes among `parts`.
   * @type {Array<{ word: string, tabs: boolean, owner: number }>}
   */
  let docs = [];
  /** How deep in `$(…)` the reader stands. */
  let depth = 0;
  const cut = () => {
    if (part.trim() !== '') parts.push(part.trim());
    part = '';
  };
  /** Whether a newline here ends the command: not inside `$(…)`, nor after a pipe. */
  const ends = () => depth === 0 && !/\|\s*$/.test(part);
  let i = 0;
  while (i < line.length) {
    const c = line[i] ?? '';
    if (c === '\\') {
      part += line.slice(i, i + 2);
      i += 2;
    } else if (c === "'" || c === '`') {
      // A single-quoted string, or a backquoted substitution, runs to its closing mark.
      let j = i + 1;
      while (j < line.length && line[j] !== c) j += c === '`' && line[j] === '\\' ? 2 : 1;
      const to = Math.min(j + 1, line.length);
      part += line.slice(i, to);
      i = to;
    } else if (c === '"') {
      let j = i + 1;
      while (j < line.length && line[j] !== '"') j += line[j] === '\\' ? 2 : 1;
      const to = Math.min(j + 1, line.length);
      part += line.slice(i, to);
      i = to;
    } else if (c === '#' && (i === 0 || /[\s;&|()]/.test(line[i - 1] ?? ''))) {
      // A comment runs to the end of its line, and its quotes open nothing.
      const eol = line.indexOf('\n', i);
      i = eol === -1 ? line.length : eol;
    } else if (line.startsWith('$(', i)) {
      depth += 1;
      part += '$(';
      i += 2;
    } else if (c === '(' && depth > 0) {
      depth += 1;
      part += c;
      i += 1;
    } else if (c === ')' && depth > 0) {
      depth -= 1;
      part += c;
      i += 1;
    } else if (line.startsWith('<<', i) && !line.startsWith('<<<', i)) {
      // A here document: its delimiter, with its quotes read, ends it on a line of its own.
      HERE_DOC.lastIndex = i;
      const opener = HERE_DOC.exec(line);
      if (opener === null) {
        part += '<<';
        i += 2;
      } else {
        const word = (opener[2] ?? '').replace(/'([^']*)'|"([^"]*)"|\\(.)/g, '$1$2$3');
        docs.push({ word, tabs: opener[1] === '-', owner: parts.length });
        part += opener[0];
        i += opener[0].length;
      }
    } else if (c === '\n' && docs.length > 0) {
      // The here documents opened on this line run from the next line, each
      // to its delimiter, and each joins the command that opened it.
      let at = i + 1;
      for (const { word, tabs, owner } of docs) {
        const from = at;
        while (at < line.length) {
          const eol = line.indexOf('\n', at);
          const text = line.slice(at, eol === -1 ? line.length : eol);
          at = eol === -1 ? line.length : eol + 1;
          if ((tabs ? text.replace(/^\t+/, '') : text) === word) break;
        }
        const body = `\n${line.slice(from, at).replace(/\n$/, '')}`;
        if (owner < parts.length) parts[owner] += body;
        else part += body;
      }
      docs = [];
      i = at;
      if (ends()) cut();
      else part += '\n';
    } else if (c === '\n' && !ends()) {
      part += c;
      i += 1;
    } else if (depth === 0 && (c === '\n' || c === ';' || line.startsWith('&&', i) || line.startsWith('||', i))) {
      cut();
      i += c === '\n' || c === ';' ? 1 : 2;
    } else {
      part += c;
      i += 1;
    }
  }
  cut();
  return parts;
};

/**
 * What `judge` finds among a shell line's commands ({@link shellCommands}),
 * each judged on its own, as two commands joined on one line are two
 * calls: null where none matches, `{ text: null }` where a match carries
 * no text, and otherwise the text of every match, each on its own line,
 * so a line that writes twice holds the words of either write.
 *
 * @param {string} line
 * @param {(command: string) => { text: string | null } | null} judge
 * @returns {{ text: string | null } | null}
 */
export const judgeCommands = (line, judge) => {
  /** @type {string[]} */
  const texts = [];
  for (const command of shellCommands(line)) {
    const found = judge(command);
    if (found === null) continue;
    if (found.text === null) return found;
    texts.push(found.text);
  }
  return texts.length === 0 ? null : { text: texts.join('\n') };
};

/**
 * Whether `text` holds `words`, the edit's words: its own words, read
 * as {@link wordsOf} reads them, run in that order somewhere in it.
 *
 * @param {string} text
 * @param {string} words
 */
const holds = (text, words) => words === '' || [text, unescaped(text)].some((t) => ` ${wordsOf(t).join(' ')} `.includes(` ${words} `));

/**
 * `text` with JSON's string escapes read, as a body sent as JSON (`gh api
 * --input`) carries its newlines and quotes: `\n` would otherwise glue its
 * `n` to the next word.
 *
 * @param {string} text
 */
const unescaped = (text) => text
  .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
  .replace(/\\[nrtbf]/g, ' ');

/**
 * What one candidate's events say of the edit: `made`, a call in the
 * window made it and, where it carries text, it holds the edit's words;
 * `clear`, none did; `unreadable`, with a reason that quotes no event,
 * where the events could not be read back to the window.
 *
 * `match` names the act searched for.
 *
 * @param {{ events: (id: string, cursor?: string) => Promise<unknown>, id: string, repo: string, on: number, edit: BodyEdit, match: Match }} args
 * @returns {Promise<{ read: 'made' | 'clear' } | { read: 'unreadable', reason: string }>}
 */
export const readCandidate = async ({ events, id, repo, on, edit, match }) => {
  const at = Date.parse(edit.at);
  const from = at - EDIT_BEFORE_MS;
  const to = at + EDIT_AFTER_MS;
  /** The `created_at` of the oldest event read, in ms. */
  let oldest = Infinity;
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string | undefined} */
  let cursor;
  for (let pages = 1; pages <= EDIT_PAGES; pages += 1) {
    let answer;
    try {
      answer = await events(id, cursor);
    } catch (error) {
      return { read: 'unreadable', reason: `the events read failed: ${messageOf(error).slice(0, 200)}` };
    }
    const page = EVENTS_PAGE.safeParse(answer);
    if (!page.success) return { read: 'unreadable', reason: `the events page is outside the schema at ${page.error.issues[0]?.path.join('.') || '(root)'}` };
    const data = page.data.data;
    if (pages > 1 && data.some((event) => typeof event.event_id === 'string' && seen.has(event.event_id))) return { read: 'unreadable', reason: `page ${pages} repeated events already read` };
    for (const event of data) {
      if (typeof event.event_id === 'string') seen.add(event.event_id);
      const when = Date.parse(String(event.created_at ?? ''));
      if (Number.isNaN(when)) continue;
      if (pages > 1 && when > oldest) return { read: 'unreadable', reason: `page ${pages} holds events newer than the page before` };
      oldest = Math.min(oldest, when);
      if (when < from || when > to) continue;
      const message = ASSISTANT.safeParse(event.payload);
      if (!message.success) continue;
      for (const block of message.data.message.content) {
        if (block.type !== 'tool_use') continue;
        const made = match(block, repo, on);
        if (made !== null && (made.text === null || holds(made.text, edit.words))) return { read: 'made' };
      }
    }
    if (oldest < from) return { read: 'clear' };
    cursor = page.data.next_cursor || undefined;
    // The session's first event: there is nothing older to read.
    if (cursor === undefined || data.length === 0) return { read: 'clear' };
  }
  return { read: 'unreadable', reason: `the window lies past the newest ${EDIT_PAGES} pages of events` };
};

/**
 * The live sessions on the login that may have made an edit in `repo` at
 * `at`: unarchived, working in `repo` (`reposOf`), and updated at or after
 * {@link EDIT_BEFORE_MS} before it. A row that does not say when it was
 * updated is left out. Each as its `cse_…` id and its claude.ai/code URL.
 *
 * @param {readonly unknown[]} rows
 * @param {string} repo
 * @param {number} at
 * @returns {Array<{ id: string, session: string }>}
 */
export const candidatesOf = (rows, repo, at) => rows.flatMap((row) => {
  const r = /** @type {any} */ (row);
  const id = typeof r?.id === 'string' ? CSE_ID.exec(r.id)?.[1] : undefined;
  if (id === undefined || archived(r) || !reposOf(r).includes(repo.toLowerCase())) return [];
  const updated = Date.parse(String(r.updated_at ?? ''));
  if (Number.isNaN(updated) || updated < at - EDIT_BEFORE_MS) return [];
  return [{ id: `cse_${id}`, session: `https://claude.ai/code/session_${id}` }];
});

/**
 * Search the login's sessions for who made `edit` on `repo`'s issue `on`
 * (see the module's head). A list that cannot be read is `searched:
 * false`; a candidate whose events cannot be read is not ruled out. Logs
 * nothing. `match` names the act searched for; `skip` names sessions
 * already ruled out, which are no candidates.
 *
 * @param {{ list: () => Promise<readonly unknown[]>, events: (id: string, cursor?: string) => Promise<unknown>, repo: string, on: number, edit: BodyEdit, match: Match, skip?: readonly string[] }} args
 * @returns {Promise<Found>}
 */
export const searchCandidates = async ({ list, events, repo, on, edit, match, skip = [] }) => {
  /** @type {readonly unknown[]} */
  let rows;
  try {
    rows = await list();
  } catch (error) {
    return { searched: false, reason: `the sessions list could not be read: ${messageOf(error).slice(0, 200)}` };
  }
  const candidates = candidatesOf(rows, repo, Date.parse(edit.at)).filter(({ session }) => !skip.some((s) => sameSession(s, session)));
  /** @type {string[]} */
  const made = [];
  /** @type {string[]} */
  const unread = [];
  // Each candidate's events are read side by side.
  const reads = await Promise.all(candidates.map(({ id }) => readCandidate({ events, id, repo, on, edit, match })));
  candidates.forEach(({ session }, i) => {
    const read = reads[i]?.read;
    if (read === 'made') made.push(session);
    else if (read === 'unreadable') unread.push(session);
  });
  const editor = made.length === 1 && unread.length === 0 ? made[0] ?? null : null;
  return { searched: true, editor, maybe: editor === null ? [...made, ...unread] : [], candidates: candidates.length, unread: unread.length };
};

/**
 * Tell what a search found, with the kinds and texts of the act searched
 * for: `nudge` to the one session found, `maybe` to each candidate not
 * ruled out, each once: a record that cannot be put is logged at error
 * and sends nothing to that session, and a send the cap holds back logs
 * nothing more here. Logs `event` lines that name sessions
 * and counts, never text.
 *
 * @param {{
 *   event: string,
 *   at: Record<string, unknown>,
 *   found: Found,
 *   nudge: { kind: string, text: string },
 *   maybe: { kind: string, text: string },
 *   asks?: boolean,
 *   tellOnce: (session: string, kind: string) => Promise<boolean>,
 *   deliveries: Pick<import('./deliveries.mjs').Deliveries, 'deliver'>,
 *   log: Log,
 * }} args `at`: what the log lines say the search was of, its `on` the
 *   issue or PR the corrections are about. `asks`: false where the repo's
 *   file turns `sessionRules` off, so no session has been told the rules
 *   the nudges ask it to follow: nobody is told, and the line says why.
 * @returns {Promise<import('./deliveries.mjs').Delivery[]>}
 */
export const tellFound = async ({ event, at, found, nudge, maybe, asks = true, tellOnce, deliveries, log }) => {
  const on = Number(at.on);
  if (!found.searched) {
    log(event, { ...at, level: 'warn', outcome: 'not searched', reason: found.reason });
    return [];
  }
  const counts = { candidates: found.candidates, unread: found.unread };
  if (found.editor === null && found.maybe.length === 0) {
    log(event, { ...at, ...counts, outcome: 'nobody told', reason: 'every candidate was ruled out: most likely a person, or a session governor cannot list' });
    return [];
  }
  /** @type {Array<{ session: string, kind: string, text: string }>} */
  const tells = found.editor !== null
    ? [{ session: found.editor, ...nudge }]
    : found.maybe.map((session) => ({ session, ...maybe }));
  const outcome = found.editor !== null ? 'editor found' : 'undecided';
  if (!asks) {
    log(event, { ...at, ...counts, outcome, sessions: tells.map((t) => sessionId(t.session)), reason: 'sessionRules is off: no session is asked to follow rules it was never told' });
    return [];
  }
  log(event, { ...at, ...counts, outcome, sessions: tells.map((t) => sessionId(t.session)) });
  /** @type {import('./deliveries.mjs').Delivery[]} */
  const sent = [];
  for (const { session, kind, text } of tells) {
    const about = { ...at, session: sessionId(session), kind };
    let first = false;
    try {
      first = await tellOnce(session, kind);
    } catch (error) {
      log(event, { ...about, level: 'error', outcome: 'not told', error: messageOf(error), reason: 'the record that it was told could not be put' });
      continue;
    }
    if (!first) {
      log(event, { ...about, outcome: 'not told', reason: 'it was told of this before' });
      continue;
    }
    const told = await deliveries.deliver({ session }, text, { source: GITHUB_SOURCE, kind: 'correction', on: [on] });
    sent.push(told);
    if (told.capped !== true) log(event, { ...about, outcome: told.ok ? 'told' : told.refused ? 'its session is archived' : 'not told', ...(told.ok || told.refused ? {} : { level: 'error', error: told.error }) });
  }
  return sent;
};

// ── The body edit ───────────────────────────────────────────────────────

/**
 * Whether a tool call edited the body of `repo`'s issue `on`, and the text
 * its input carries, if any: `{ text }`, with `text` null where the input
 * names the issue but not the body (a body read from a file), or null
 * where the call made no body edit there.
 *
 * - A shell command, each command of its line judged on its own
 *   ({@link shellCommands}), edits it where it writes to `repos/<repo>/issues/<on>`
 *   itself, not a path under it such as its comments, with `gh api` and a
 *   method other than GET, or runs `gh issue edit <on>`, and carries a
 *   body: inline (`body=`, `--body`, `-b`, a here document), unless the
 *   shell expands it, or from a file or stdin. A write with no body, a
 *   title or a label, made no body edit.
 * - Any other tool edits it where its input names the repo's owner and
 *   name, `on` by one of `NUMBER_KEYS`, and a `body`, and its name neither
 *   reads (`get`, `list`, `search`, `read`) nor names a comment, a review
 *   or a pull request.
 *
 * @type {Match}
 */
export const editedBody = (call, repo, on) => {
  const input = /** @type {Record<string, unknown> | null} */ (call.input !== null && typeof call.input === 'object' ? call.input : null);
  if (input === null) return null;
  const [owner = '', name = ''] = repo.toLowerCase().split('/');
  if (typeof input.command === 'string') {
    const path = new RegExp(`repos/(?:${escaped(owner)}/${escaped(name)}|\\{owner\\}/\\{repo\\})/issues/${on}(?![0-9/])`, 'i');
    // The issue may follow flags, such as `-R <repo>`, or be named by its page.
    const cli = new RegExp(`\\bgh\\s+issue\\s+edit\\s+(?:-\\S+(?:\\s+[^-\\s]\\S*)?\\s+)*(?:#?|https://github\\.com/${escaped(owner)}/${escaped(name)}/issues/)${on}(?![0-9])`, 'i');
    return judgeCommands(input.command, (command) => {
      const viaCli = cli.test(command) && repoNamedIn(command, repo);
      if (!viaCli && !(path.test(command) && !readsOnly(command))) return null;
      // A write with no body, a title or a label, made no body edit.
      return shellBody(command);
    });
  }
  const tool = String(call.name ?? '').replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
  if (/(?:^|_)(?:get|list|search|read)(?:_|$)/i.test(tool) || /comment|review|pull/i.test(tool)) return null;
  if (String(input.owner ?? '').toLowerCase() !== owner || String(input.repo ?? '').toLowerCase() !== name) return null;
  if (!NUMBER_KEYS.some((key) => Number(input[key]) === on)) return null;
  return typeof input.body === 'string' ? { text: input.body } : null;
};

/**
 * Search for who made a body edit on `repo`'s issue `on` that names
 * `owner` (see the module's head): the owner's events first, then the
 * other candidates. Logs nothing.
 *
 * @param {{ owner: string, list: () => Promise<readonly unknown[]>, events: (id: string, cursor?: string) => Promise<unknown>, repo: string, on: number, edit: BodyEdit }} args
 * @returns {Promise<EditFound>}
 */
export const searchEditor = async ({ owner, list, events, repo, on, edit }) => {
  const id = `cse_${sessionId(owner).replace(/^session_/, '')}`;
  const own = await readCandidate({ events, id, repo, on, edit, match: editedBody });
  if (own.read === 'made') return { by: 'owner' };
  if (own.read === 'unreadable') return { by: 'unknown', reason: `the owner's ${own.reason}` };
  return { by: 'other', found: await searchCandidates({ list, events, repo, on, edit, match: editedBody, skip: [owner] }) };
};

const AGAIN = 'Read the body again before you next edit it, so you do not write over that change from an old copy.';

/** What the owner is told where its own events show no edit and no other session is found to have made it. */
const MISSED = "Governor did not find the edit among this session's calls";

/**
 * What the spec owner is told of who made the edit, in place of
 * `EDIT_SPEC_OWNER`: that line itself where nothing was searched or the
 * owner's events could not be read. With `asks` false (`sessionRules`
 * off) the editor is not told to comment instead, so the line does not
 * say it is.
 *
 * The search can show that a session made an edit, never that it did not:
 * a call the matcher does not read, such as one whose path a shell
 * variable holds, leaves the owner's events clear. So only another session
 * found to have made the edit lets the line say it was not the owner's.
 * Every other line says the edit may still be the owner's own.
 *
 * @param {EditFound | null} edited
 * @param {boolean} [asks]
 */
export const ownerLine = (edited, asks = true) => {
  if (edited === null || edited.by !== 'other') return EDIT_SPEC_OWNER;
  const { found } = edited;
  if (!found.searched) return `${MISSED}. It may still be your own. ${AGAIN}`;
  if (found.editor !== null) return `Another session made the edit, not this one. ${asks ? 'A session should comment on an issue it does not own, and governor tells it so. ' : ''}${AGAIN}`;
  if (found.maybe.length > 0) return `${MISSED}, and could not tell whether another session made it. It may still be your own. ${AGAIN}`;
  return `${MISSED}, or any other session's. It may still be your own, or a person's. ${AGAIN}`;
};

/**
 * The owner's message of a body edit with its `EDIT_SPEC_OWNER` line
 * replaced by {@link ownerLine}, where the owner's events were read and
 * show no edit. The text as it came otherwise.
 *
 * @param {string} text
 * @param {EditFound | null} edited
 * @param {boolean} [asks] as {@link ownerLine} reads it
 */
export const editedText = (text, edited, asks = true) => {
  const line = `\n\n${EDIT_SPEC_OWNER}`;
  return edited?.by === 'other' && text.endsWith(line) ? `${text.slice(0, -line.length)}\n\n${ownerLine(edited, asks)}` : text;
};

/**
 * The message to the session found to have edited another session's issue.
 *
 * @param {number} on
 * @param {string} url the issue's page
 */
export const editNudgeText = (on, url) => [
  `You edited the body of [#${on}](${url}), which another session owns. An edit names only the operator's login, so governor searched the sessions working in this repo for who made it, and found this session.`,
  `${brokenRule(2)} Post your change as a comment on the issue instead, signed with this session's link, so its owner can decide whether the body takes it, and comment rather than edit from now on.`,
].join('\n');

/**
 * The message to a session that may have edited another session's issue,
 * where the search could not decide.
 *
 * @param {number} on
 * @param {string} url the issue's page
 */
export const editMaybeText = (on, url) => [
  `The body of [#${on}](${url}) was edited, and not by the session that owns it. Governor searched the sessions working in this repo and could not tell which made the edit: it may be yours.`,
  `${brokenRule(2, 'An edit like this breaks')} If you made it, post your change as a comment on the issue instead, signed with this session's link, and leave the body to its owner from now on. If you did not make it, there is nothing to do.`,
].join('\n');

/**
 * Tell what a search for a body edit's editor found: nothing where the
 * owner made it or its events could not be read, else the editor its nudge
 * or each candidate not ruled out that the edit may be its own, each once.
 * Returns each delivery sent. With `asks` false (`sessionRules` off)
 * nobody is told. Logs {@link EDITOR} lines naming sessions and counts,
 * never text.
 *
 * @param {{
 *   repo: string,
 *   on: number,
 *   edit: BodyEdit,
 *   edited: EditFound,
 *   asks?: boolean,
 *   tellOnce: (session: string, kind: string) => Promise<boolean>,
 *   deliveries: Pick<import('./deliveries.mjs').Deliveries, 'deliver'>,
 *   log: Log,
 * }} args
 * @returns {Promise<import('./deliveries.mjs').Delivery[]>}
 */
export const tellEditor = async ({ repo, on, edit, edited, asks = true, tellOnce, deliveries, log }) => {
  const at = { repo, on, edit: edit.at };
  if (edited.by === 'owner') {
    log(EDITOR, { ...at, outcome: 'the owner made it', reason: 'it is not told of its own edit' });
    return [];
  }
  if (edited.by === 'unknown') {
    log(EDITOR, { ...at, level: 'warn', outcome: 'not searched', reason: `${edited.reason}: the owner hears the edit may be its own` });
    return [];
  }
  return tellFound({
    event: EDITOR,
    at,
    found: edited.found,
    nudge: { kind: 'edit-unsigned', text: editNudgeText(on, edit.url) },
    maybe: { kind: 'edit-unsigned-maybe', text: editMaybeText(on, edit.url) },
    asks,
    tellOnce,
    deliveries,
    log,
  });
};
