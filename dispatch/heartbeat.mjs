/**
 * A served repo's heartbeat: what governor writes into the issue the repo's
 * config file names (`heartbeat` in `.github/governor.json`), so a check
 * outside governor can tell a dispatcher that stopped from one that found
 * nothing to do. The rest of the issue's body stays as its owner wrote it.
 *
 * Governor keeps its own block under {@link HEARTBEAT_MARKER}, which the
 * body must already carry, ended by {@link HEARTBEAT_END}: one line for
 * pickup and one per periodic ({@link stampHeartbeat}), each changed only
 * by the fire it reports, and a
 * periodic's state by the sign-off sweep. A periodic governor has read but
 * not fired yet gets a line at its baseline's time, which only a missing line
 * takes. Where the repo's file turns `sessionRules` on, the bare schedule
 * fire adds one more line while the repo's `CLAUDE.md`, or the file
 * `sessionRules.file` names, lacks the current session rules block
 * ({@link RulesLine}), and clears it once the block is current or the
 * switch is off.
 */

import { messageOf } from '../scripts/lib/error-message.mjs';
import { sessionId } from './webhook/subscribe.mjs';
import { MEASURES, measureOf } from './webhook/measures.mjs';

/**
 * A heartbeat the repo's file names an issue for, refused because the
 * issue's body lacks the marker. Logged as an error and not
 * alarmed: the repo's own watchdog reports the lapse that follows.
 */
export const HEARTBEAT_REFUSED = 'dispatch-heartbeat-refused';

/**
 * A heartbeat whose issue could not be read or written. Logged as an error,
 * and the turn fails once every other repo's heartbeat has gone.
 */
export const HEARTBEAT_UNWRITTEN = 'dispatch-heartbeat-unwritten';

/**
 * @typedef {{
 *   issue: (n: number) => Promise<{ body: string }>,
 *   updateIssue: (n: number, fields: { body: string }, options?: { resend?: boolean }) => Promise<unknown>,
 * }} IssueWriter
 *   The part of a repo's reader a heartbeat write uses.
 */

/**
 * Read a heartbeat issue, check its body carries {@link HEARTBEAT_MARKER},
 * and write what `stamp` makes of it. A body without the marker is refused under
 * {@link HEARTBEAT_REFUSED} with `refusal` as the reason and never written,
 * so a wrong issue number never overwrites a ticket. A stamp that returns
 * undefined changes nothing and writes nothing. The write is resent after
 * a server error or a dropped connection, like a read. A reader, read or write that
 * fails is logged under {@link HEARTBEAT_UNWRITTEN} and comes back as the
 * line the caller fails its turn with, once every other repo has gone.
 * `level` sets both logs' level, `error` unless the caller says otherwise:
 * a write that only changes a line which must page nobody logs at warn.
 *
 * @param {{
 *   reader: () => Promise<IssueWriter>,
 *   repo: string,
 *   issue: number,
 *   refusal: string,
 *   stamp: (body: string) => string | undefined,
 *   log: (event: string, fields: Record<string, unknown>) => void,
 *   level?: 'error' | 'warn',
 * }} args
 * @returns {Promise<'written' | 'refused' | 'unchanged' | { unwritten: string }>}
 */
export const writeHeartbeatIssue = async ({ reader, repo, issue, refusal, stamp, log, level = 'error' }) => {
  try {
    const github = await reader();
    const { body } = await github.issue(issue);
    if (!body.includes(HEARTBEAT_MARKER)) {
      log(HEARTBEAT_REFUSED, { level, repo, issue, marker: HEARTBEAT_MARKER, reason: refusal });
      return 'refused';
    }
    const next = stamp(body);
    if (next === undefined) return 'unchanged';
    // Resent after a server error. The body was read before the first send,
    // so a resend after a write GitHub saved would undo an edit made in the
    // pause. People rarely edit this issue, so that risk is taken here.
    await github.updateIssue(issue, { body: next }, { resend: true });
    return 'written';
  } catch (error) {
    log(HEARTBEAT_UNWRITTEN, { level, repo, issue, error: messageOf(error) });
    return { unwritten: `${repo}#${issue}: ${messageOf(error)}` };
  }
};

/** Where governor's block starts: the body must carry it before any write. */
export const HEARTBEAT_MARKER = '<!-- governor:heartbeat -->';

/** Where governor's block ends: governor writes it with the first lines. */
export const HEARTBEAT_END = '<!-- governor:heartbeat-end -->';

/**
 * @typedef {import('./webhook/fire.mjs').Count} Count
 * @typedef {{ monthDay: number, dayHour?: number } | { weekDay: number, dayHour?: number } | { dayHour: number }} CalendarLimit
 *   A calendar limit, as its file gives it, in UTC.
 * @typedef {{ days: number } | { hours: number } | CalendarLimit | { count: Count, number: number }} Limit
 *   What fired a periodic: its time limit, in the unit its file gives, its
 *   calendar limit, or the count that reached its number.
 * @typedef {'open' | 'signed off' | 'held' | 'not fired'} RunState
 *   The states governor writes on a periodic's line. `held`: the fire came due while the session the line names was in the
 *   middle of a turn. Its text still reads "held while that session is open",
 *   which stays true, since a checker pinned to an older commit parses it.
 *   `not fired`: governor wrote the periodic's baseline and has not fired it
 *   since; the line's time is the baseline's, not a fire's.
 * @typedef {RunState | 'nothing to do'} LineState
 *   A state a periodic's line may read. `nothing to do` is on a line governor
 *   wrote before a time limit always started a session. Governor writes it no
 *   more, and reads it so the line stands until that periodic's next fire
 *   replaces it.
 * @typedef {{ at: string, started: number }} PickupLine
 *   The last sweep's time, and how many ticket sessions it started.
 * @typedef {{ name: string, at: string, by?: Limit, session: string | null, state: LineState }} PeriodicLine
 *   `at`: the last fire's time, or the baseline's while `not fired`. `by`: the
 *   limit that fired it, where known.
 *   `session`: the session the fire started, null where none did.
 * @typedef {{ file: string, block: 'missing' | 'old' }} RulesLine
 *   The file a served repo's session rules block is looked for in, on its
 *   default branch, and why it is not current
 *   (dispatch/session-rules.mjs `blockIn`).
 * @typedef {{ pickup?: PickupLine, periodics: PeriodicLine[], rules?: RulesLine }} Heartbeat
 * @typedef {Partial<Omit<PeriodicLine, 'state'>> & { name: string, state?: RunState }} PeriodicChange
 *   A periodic's line, or the fields of it that change, in a state governor
 *   writes.
 * @typedef {{ pickup?: PickupLine, periodics?: PeriodicChange[], signedOff?: string[], rules?: RulesLine | null }} Beat
 *   What a turn changes in the block. `signedOff`: the sessions the sign-off
 *   sweep archived, each `session_…`. `rules`: the session rules line, or
 *   null to clear it; left out, the line stays as it is.
 */

/** @param {string} text */
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What a line calls each state: the heartbeat checker's issues quote it too.
 * `nothing to do` is read only, from a line written before governor dropped
 * that state.
 */
export const STATES = /** @type {Record<LineState, string>} */ ({
  open: 'open',
  'signed off': 'signed off',
  held: 'held while that session is open',
  'nothing to do': 'nothing to do',
  'not fired': 'not fired yet',
});

/** What the session rules line says of each block that is not current. */
const RULES_BLOCKS = /** @type {Record<RulesLine['block'], string>} */ ({
  missing: 'has no session rules block',
  old: 'has an old session rules block',
});

/** Each block's text, back to its key. */
const RULES_BLOCK_OF = /** @type {Record<string, RulesLine['block']>} */ (Object.fromEntries(Object.entries(RULES_BLOCKS).map(([k, v]) => [v, k])));

/** @param {number} n @param {string} one @param {string} many */
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const PICKUP = /^- pickup: last sweep (\S+), started (\d+) sessions?$/;
/** A periodic's line, its measures' words read from the table when it runs (dispatch/webhook/measures.mjs). */
const periodicLine = () => new RegExp([
  '^- periodic ("(?:[^"\\\\]|\\\\.)*"): (last fire|first read) (\\S+)',
  `(?:, by (?:its day limit of (\\d+) days?|its hour limit of (\\d+) hours?|its month day limit of day (\\d+)(?: at (\\d{2}):00 UTC)?|its week day limit of (${WEEK_DAYS.join('|')})(?: at (\\d{2}):00 UTC)?|its day hour limit of (\\d{2}):00 UTC|(\\d+) (${MEASURES.flatMap((m) => m.line).map(escaped).join('|')})))?`,
  `, session (\\S+), (${Object.values(STATES).join('|')})$`,
].join(''));
const RULES = new RegExp(`^- session rules: ("(?:[^"\\\\]|\\\\.)*") (${Object.values(RULES_BLOCKS).join('|')})$`);

/** The days of the week as a line names them, by `weekDay`: 0 is Sunday. */
const WEEK_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** @param {number} hour */
const hourText = (hour) => `${String(hour).padStart(2, '0')}:00 UTC`;

/** What a heartbeat line, and the checker, call a limit. @param {Limit} by */
export const limitText = (by) => {
  if ('days' in by) return `its day limit of ${plural(by.days, 'day', 'days')}`;
  if ('hours' in by) return `its hour limit of ${plural(by.hours, 'hour', 'hours')}`;
  if ('monthDay' in by) return `its month day limit of day ${by.monthDay}${by.dayHour === undefined ? '' : ` at ${hourText(by.dayHour)}`}`;
  if ('weekDay' in by) return `its week day limit of ${WEEK_DAYS[by.weekDay]}${by.dayHour === undefined ? '' : ` at ${hourText(by.dayHour)}`}`;
  if ('dayHour' in by) return `its day hour limit of ${hourText(by.dayHour)}`;
  const [one, many] = measureOf(by.count)?.line ?? [by.count, by.count];
  return plural(by.number, one, many);
};

/** @param {PickupLine} line */
const pickupText = ({ at, started }) => `- pickup: last sweep ${at}, started ${plural(started, 'session', 'sessions')}`;

/** @param {PeriodicLine} line */
const periodicText = ({ name, at, by, session, state }) =>
  `- periodic ${JSON.stringify(name)}: ${state === 'not fired' ? 'first read' : 'last fire'} ${at}${by === undefined ? '' : `, by ${limitText(by)}`}, session ${session ?? 'none'}, ${STATES[state]}`;

/** @param {RulesLine} line */
const rulesText = ({ file, block }) => `- session rules: ${JSON.stringify(file)} ${RULES_BLOCKS[block]}`;

/**
 * One line of the block, read; null for a line governor did not write.
 *
 * @param {string} text
 * @returns {{ pickup: PickupLine } | { periodic: PeriodicLine } | { rules: RulesLine } | null}
 */
const lineOf = (text) => {
  const pickup = PICKUP.exec(text);
  if (pickup !== null) return { pickup: { at: String(pickup[1]), started: Number(pickup[2]) } };
  const rules = RULES.exec(text);
  if (rules !== null) return { rules: { file: JSON.parse(String(rules[1])), block: /** @type {RulesLine['block']} */ (RULES_BLOCK_OF[String(rules[2])]) } };
  const m = periodicLine().exec(text);
  if (m === null) return null;
  const [, name, read, at, days, hours, monthDay, monthHour, weekDay, weekHour, dayHour, number, counted, session, state] = m;
  // Governor writes `first read` only with `not fired yet`, and `last fire`
  // only with a fire's state: a line mixing them is not governor's.
  if ((read === 'first read') !== (state === STATES['not fired'])) return null;
  const count = MEASURES.find((m) => m.line.includes(String(counted)))?.name;
  /** @type {Limit | undefined} */
  const by = days !== undefined ? { days: Number(days) }
    : hours !== undefined ? { hours: Number(hours) }
      : monthDay !== undefined ? { monthDay: Number(monthDay), ...(monthHour === undefined ? {} : { dayHour: Number(monthHour) }) }
        : weekDay !== undefined ? { weekDay: WEEK_DAYS.indexOf(weekDay), ...(weekHour === undefined ? {} : { dayHour: Number(weekHour) }) }
          : dayHour !== undefined ? { dayHour: Number(dayHour) }
          : count !== undefined ? { count, number: Number(number) } : undefined;
  return {
    periodic: {
      name: JSON.parse(String(name)),
      at: String(at),
      ...(by === undefined ? {} : { by }),
      session: session === 'none' ? null : String(session),
      state: /** @type {LineState} */ (Object.keys(STATES).find((k) => STATES[/** @type {LineState} */ (k)] === state)),
    },
  };
};

/**
 * The body cut at governor's block: what comes before it, ending with the
 * marker; the block's lines; and what comes after it. A body whose block
 * has no end yet has empty lines, and the text after the marker stays after
 * the block. Throws where the body lacks the marker, so a wrong issue
 * number never overwrites someone's ticket.
 *
 * @param {string | null | undefined} body
 */
const blockOf = (body) => {
  const text = String(body ?? '');
  const start = text.indexOf(HEARTBEAT_MARKER);
  if (start === -1) throw new Error(`issue body has no ${HEARTBEAT_MARKER} marker`);
  const open = start + HEARTBEAT_MARKER.length;
  const end = text.indexOf(HEARTBEAT_END, open);
  return {
    before: text.slice(0, open),
    lines: end === -1 ? [] : text.slice(open, end).split('\n').map((l) => l.trim()).filter((l) => l !== ''),
    after: end === -1 ? text.slice(open) : text.slice(end + HEARTBEAT_END.length),
  };
};

/**
 * What governor's block records. Throws where the body lacks the marker.
 *
 * @param {string | null | undefined} body
 * @returns {Heartbeat}
 */
export const readHeartbeat = (body) => {
  /** @type {Heartbeat} */
  const beat = { periodics: [] };
  for (const text of blockOf(body).lines) {
    const line = lineOf(text);
    if (line === null) continue;
    if ('pickup' in line) beat.pickup = line.pickup;
    else if ('rules' in line) beat.rules = line.rules;
    else beat.periodics = [...beat.periodics.filter((p) => p.name !== line.periodic.name), line.periodic];
  }
  return beat;
};

/**
 * `body` with governor's block changed by `beat`: pickup's line replaced,
 * each periodic's line given the fields its change names (a periodic with
 * no line and no fire time gets none; a `not fired` change, from a baseline,
 * only adds a missing line and never replaces one), then each open or held
 * line whose session signed off marked so, its fire time kept, and the
 * session rules line set, or cleared by a null, last. Lines the
 * change does not name stay; a line in the block governor did not write is
 * dropped. Nothing outside the block changes. Throws where the body lacks
 * the marker.
 *
 * @param {string | null | undefined} body
 * @param {Beat} beat
 */
export const stampHeartbeat = (body, beat) => {
  const { before, after } = blockOf(body);
  const read = readHeartbeat(body);
  const pickup = beat.pickup ?? read.pickup;
  const rules = beat.rules === undefined ? read.rules : beat.rules ?? undefined;
  const periodics = [...read.periodics];
  for (const change of beat.periodics ?? []) {
    const i = periodics.findIndex((p) => p.name === change.name);
    // A baseline is not a fire: after a lost record, the line keeps its last
    // real fire, so a check still sees the late run.
    if (change.state === 'not fired' && i !== -1) continue;
    const line = { ...periodics[i], ...change };
    if (line.at === undefined || line.session === undefined || line.state === undefined) continue;
    const full = /** @type {PeriodicLine} */ (line);
    if (i === -1) periodics.push(full);
    else periodics[i] = full;
  }
  const signed = new Set(beat.signedOff ?? []);
  const marked = periodics.map((p) => (p.session !== null && (p.state === 'open' || p.state === 'held') && signed.has(sessionId(p.session)) ? { ...p, state: /** @type {RunState} */ ('signed off') } : p));
  const lines = [...(pickup === undefined ? [] : [pickupText(pickup)]), ...marked.map(periodicText), ...(rules === undefined ? [] : [rulesText(rules)])];
  return `${before}\n${lines.map((l) => `${l}\n`).join('')}${HEARTBEAT_END}${after}`;
};
