/**
 * A served repo's dispatcher config file: what the dispatcher does in a
 * repo, written and reviewed in that repo.
 *
 * The file is `.github/governor.json` on the repo's default branch. Three
 * keys are settings several features share: `runsOn`, what the repo's
 * sessions and review runs run on, its cloud environment by ID or by name,
 * and the `model` and `effort` every session governor starts and every
 * review's model run uses unless its own section or entry holds a `runsOn`
 * of its own ({@link runOf}); `trust`, whose GitHub text governor acts on
 * (dispatch/trust.mjs); and `workflows`, which names the repo's CI
 * workflow. Every other top-level key is one feature's section, holding
 * every setting and prompt that feature reads: pickup's labels and sweep
 * interval (`pickup`, dispatch/pickup.mjs), the deploy messages' triage
 * targets and tags (`deployMessages`), the PR review's prompt and lists
 * (`prReview`), the heartbeat's issue (`heartbeat`, dispatch/heartbeat.mjs),
 * the periodics and hooks keyed by name (`periodics.sessions`,
 * dispatch/periodics.mjs, and `hooks.sessions`, dispatch/hooks.mjs), and
 * the issue reviews (`issueReviews`, dispatch/issue-review.mjs). A section
 * turns its feature on unless it sets `"enabled": false`, a feature with no
 * section is off, and a turn refuses a fire kind its repo's file does not
 * turn on ({@link switchOf}). Every section is generic: the schema accepts
 * none by repo. The file holds no secret: a served repo may be public.
 *
 * Every prompt value, a section's `prompt` or each of its `prompts`, each
 * periodic's `prompt` and each hook's, and an issue review's `prompt` and
 * each of its `byLabel` entries', is the text or `{ "file": "<path>" }`, a
 * file in the repo read from the default branch beside the config file
 * ({@link resolveFiles}).
 *
 * The schema is {@link configSchema}, which reads the file into the shape
 * the rest of governor's code takes ({@link toConfig}); {@link readConfig}
 * reads a file's text against it for one repo, {@link resolveFiles} reads
 * the prompt files it names, and {@link environmentFrom} turns a name into
 * its ID from the login's environment list.
 */

import { z } from 'zod';
import { MEASURES, measureNames } from './webhook/measures.mjs';
import { ASSOCIATIONS, BOT_LOGIN, HOOK_NAME, HOOK_PER_HOUR, HOOK_PER_HOUR_MAX, LABEL_PREFIX, SUMMONERS, WORKFLOW_PATH } from './webhook/fire.mjs';
import { MENTION } from './webhook/handle.mjs';
import { PROMPTS, unknownFills } from './prompts.mjs';
import { START, autoOf, reviewOf } from './trust.mjs';
import { DEFAULT_MODEL } from '../scripts/lib/dispatch-prompt.mjs';
import { ALIAS_RULE, BRIDGE_KIND, ENVIRONMENT_VALUE } from '../scripts/lib/environment-aliases.mjs';

/** Where the file lives, on the repo's default branch. */
export const CONFIG_PATH = '.github/governor.json';

/**
 * Where the file lived before #525. Governor reads it no more: a repo with
 * it and no {@link CONFIG_PATH} is not served, and the log names the file to
 * add (dispatch/repos.mjs).
 */
export const OLD_CONFIG_PATH = '.github/dispatch.json';

/**
 * The switches any served repo may turn on: pickup, summons, PR and
 * subscribe messages, the red scheduled run, what a blocker's close does to
 * a ticket that is not ready to pick up (`unblocked`, dispatch/unblocked.mjs), CI and
 * deploy messages, branch-run messages, the conflicts check,
 * deployed-label job fires, the PR review, the heartbeat, periodics,
 * hooks, the line on making a ticket wait and its optional label (`waits`,
 * dispatch/waits.mjs), and the sign-off sweep's archive and the standing
 * line's ask to sign off (`signOff`, scripts/lib/session-signoff.mjs),
 * and the three rules every session follows (`sessionRules`,
 * dispatch/session-rules.mjs).
 * Each but `deployedLabels` is a section of the file, on where the file has
 * it and its `enabled` is not `false`; `deployedLabels` is
 * `deployMessages.deployedLabels`, on where that section is on and the key
 * is `true`.
 */
export const GENERIC_SWITCHES = Object.freeze([
  'pickup', 'summons', 'prMessages', 'subscribeMessages', 'redScheduledRun', 'unblocked',
  'ciMessages', 'deployMessages', 'branchRunMessages', 'conflicts', 'deployedLabels', 'prReview',
  'heartbeat', 'periodics', 'hooks', 'waits', 'signOff', 'sessionRules',
]);

/**
 * The switches whose section holds more than the generic switches' do: the
 * issue reviews (`issueReviews`, dispatch/issue-review.mjs).
 */
export const SECTION_SWITCHES = Object.freeze(['issueReviews']);

/** Every switch there is, as {@link turnsOn} reads it. */
export const SWITCHES = Object.freeze([...GENERIC_SWITCHES, ...SECTION_SWITCHES]);

/**
 * The feature sections of the file, one per feature: every switch but
 * `deployedLabels`, which is a key of `deployMessages`. Every other
 * top-level key is a shared setting: `runsOn`, `trust` and `workflows`.
 */
export const SECTIONS = Object.freeze(SWITCHES.filter((name) => name !== 'deployedLabels'));

/**
 * The features whose code reads pickup's labels besides pickup: a file
 * turning one on has a `pickup` section with its labels, which may set
 * `"enabled": false`.
 */
export const LABEL_READERS = Object.freeze(['unblocked', 'prReview', 'issueReviews']);

/** The effort levels the CLI's `--effort` takes, lowest first. */
export const EFFORTS = Object.freeze(/** @type {const} */ (['low', 'medium', 'high', 'xhigh', 'max']));

/**
 * What each section that starts a session or runs the model starts, as its
 * `runsOn` keys' descriptions say it. A section not here starts nothing of
 * its own and takes no `runsOn`. The periodics, the hooks and the issue
 * reviews take theirs on each entry instead.
 *
 * @type {Readonly<Record<string, string>>}
 */
const RUN_STARTS = Object.freeze({
  pickup: 'the session a ready ticket starts',
  summons: 'the session a summons starts',
  prMessages: 'the session that takes a PR over where the session a message was for is archived',
  redScheduledRun: 'the session a red scheduled run starts',
  ciMessages: 'a session a red CI run starts, its triage session or the fix session that stands in for an archived one',
  deployMessages: 'the triage session a red deploy starts',
  conflicts: 'the session that takes a conflicted PR over where its own session is archived',
  prReview: 'the review\'s model run',
});

/** The sections that take their own `runsOn` ({@link runOf}). */
export const RUN_SECTIONS = Object.freeze(Object.keys(RUN_STARTS));

/**
 * A model's name as the CLI's `--model` takes it: one word that starts with
 * a letter or digit, so it is never read as an option. Governor passes it on
 * as written, to the CLI and, for a routine run, to the routines API.
 */
const modelName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,99}$/, 'a model is one word of letters, digits, dots, hyphens, underscores and square brackets, starting with a letter or digit, of at most 100 characters');

/** A claude.ai connector's name as a routine's `mcp_connections` takes it. */
export const CONNECTOR_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * The `model` and `effort` and, for a periodic, the `connectors` a `runsOn`
 * sets, each only where it sets one, as the features read them beside the
 * place's other settings.
 *
 * @param {{ model?: string | undefined, effort?: string | undefined, connectors?: unknown }} held
 * @returns {RunSetting & { connectors?: string[] }}
 */
const runSetting = ({ model, effort, connectors }) => ({ ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }), ...(connectors === undefined ? {} : { connectors: /** @type {string[]} */ (connectors) }) });

/**
 * A `runsOn.environment`: a cloud environment's name or ID, or an
 * environment alias, `~` and a name, which governor looks up in the
 * operator's `/governor/environment-aliases` when it reads the repo
 * (dispatch/repos.mjs). Only the alias's form is checked here: whether it
 * is mapped needs the parameter.
 */
const environmentValue = z.string().trim().min(1, 'a cloud environment name, its ID (env_…), or an alias (~name)').regex(ENVIRONMENT_VALUE, ALIAS_RULE);

/**
 * `runsOn`, what a place's sessions or model run runs on, defined here once
 * and reused by each place that takes it. The file's own, required, takes
 * `environment`, `model` and `effort`, and is every place's default. A
 * section that starts a session or runs the model, and each periodic, hook
 * and issue review, may hold its own, whose `model` and `effort` each win
 * over the file's one key at a time ({@link runOf}). A periodic's also
 * takes `connectors`, and then no `effort`: a routine run takes a model and
 * no effort, so the key would do nothing there, a fault rather than a
 * setting quietly dropped. Only the file's, and a pickup
 * `byLabel` entry's ({@link routedRunOf}), take `environment`.
 *
 * @param {{ starts?: string, connectors?: boolean, modelNote?: string }} [place]
 *   What the place starts, none for the file's own; whether it takes
 *   `connectors`; and what else wins over its `model`, where something does.
 */
const runsOnSchema = ({ starts, connectors = false, modelNote = '' } = {}) => {
  const shape = starts === undefined
    ? {
        environment: environmentValue.meta({ description: 'Required. The claude.ai cloud environment the repo\'s sessions start in: its name as `/remote-env` lists it, its ID, or an environment alias, `~` and a name such as `~mac`, which the operator maps to one of those for this repo in the Parameter Store parameter `/governor/environment-aliases`. A public repo should use a name or an alias, never an ID.' }),
        model: modelName.optional().meta({ description: `The model every session governor starts in the repo runs on, and each review's model run: a model's name as the CLI's \`--model\` takes it, such as \`claude-sonnet-5-5\`. Governor passes the name on as written, and does not check it against the models the login can use. A section, a periodic, a hook or an issue review whose own \`runsOn\` sets \`model\` uses that instead. Default \`${DEFAULT_MODEL}\`.` }),
        effort: z.enum(EFFORTS).optional().meta({ description: `The effort every session governor starts in the repo runs at, and each review's model run: ${EFFORTS.map((e) => `\`${e}\``).join(', ')}, as the CLI's \`--effort\` takes it. A section, a periodic, a hook or an issue review whose own \`runsOn\` sets \`effort\` uses that instead. It does not reach a periodic that names \`connectors\`, since a routine run takes no effort. Default none: each run takes its model's own default.` }),
      }
    : {
        model: modelName.optional().meta({ description: `The model for ${starts}, in place of the file's \`runsOn.model\`.${modelNote}` }),
        effort: z.enum(EFFORTS).optional().meta({ description: `The effort for ${starts}, in place of the file's \`runsOn.effort\`.${connectors ? ' A periodic that names `connectors` cannot set it: a routine run takes a model and no effort.' : ''}` }),
        ...(connectors
          ? {
              connectors: z.array(z.string().regex(CONNECTOR_NAME, 'a connector name is letters, digits, hyphens and underscores'))
                .min(1, 'connectors names at least one connector, or is left out')
                .refine((names) => new Set(names).size === names.length, 'connectors names each connector once')
                .optional()
                .meta({ description: 'The claude.ai connectors the periodic\'s session needs, each named once by its name in the account\'s connector list. A periodic naming any starts as a run of a routine governor keeps for it, with those connectors attached and no others.' }),
            }
          : {}),
      };
  const description = starts === undefined
    ? 'Required. What every session governor starts in the repo runs on, and each review\'s model run: `environment`, which is required, `model` and `effort`. A place whose own `runsOn` sets `model` or `effort` uses that key instead.'
    : `What ${starts} runs on, each key in place of the file's \`runsOn\`: \`model\` and \`effort\`, each defaulting to the file's${connectors ? ', and `connectors`, which defaults to none' : ''}.`;
  return z.strictObject(shape)
    .superRefine((run, ctx) => {
      const held = /** @type {Record<string, unknown>} */ (run);
      if (held.effort !== undefined && held.connectors !== undefined) ctx.addIssue({ code: 'custom', path: ['effort'], message: 'a periodic that names connectors starts as a routine run, which takes a model and no effort: leave effort out, or leave connectors out' });
    })
    .meta({ description });
};

/**
 * A place's own `runsOn`, which a section that starts a session or runs the
 * model, or a periodic, hook or issue review, may hold.
 *
 * @param {string} starts What the place starts.
 * @param {{ connectors?: boolean, modelNote?: string }} [more]
 */
const runsOnField = (starts, more = {}) => ({ runsOn: runsOnSchema({ starts, ...more }).optional() });

/**
 * Where each message kind's prompt sits in the file (`PROMPTS`,
 * dispatch/prompts.mjs): the section of the feature it serves, and under
 * it `prompt`, or `prompts` and the kind without the feature's prefix where
 * the section has more than one. Each kind sits in one place
 * (test/dispatch-repos.test.ts).
 *
 * @type {Readonly<Record<string, Readonly<{ prompt: string } | { prompts: Readonly<Record<string, string>> }>>>}
 */
export const SECTION_PROMPTS = Object.freeze({
  pickup: { prompt: 'pickup' },
  signOff: { prompt: 'signOff' },
  redScheduledRun: { prompt: 'redScheduledRun' },
  conflicts: { prompt: 'conflicts' },
  unblocked: { prompts: { ready: 'unblockedReady', claimed: 'unblockedClaimed', notPlanned: 'unblockedNotPlanned' } },
  ciMessages: { prompts: { breaker: 'ciBreaker', triage: 'ciTriage' } },
  deployMessages: { prompts: { triage: 'prodTriage', green: 'deployGreen', greenMany: 'deployGreenMany', red: 'deployRed', redMany: 'deployRedMany' } },
});

/**
 * Each message kind and its key in the file, such as `unblocked.prompts.ready`
 * for `unblockedReady`.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const PROMPT_KEYS = Object.freeze(Object.fromEntries(Object.entries(SECTION_PROMPTS).flatMap(([section, place]) => ('prompt' in place
  ? [[place.prompt, `${section}.prompt`]]
  : Object.entries(place.prompts).map(([key, kind]) => [kind, `${section}.prompts.${key}`])))));

/**
 * What each switch turns on, as the config file's JSON Schema describes its
 * section, and docs/config-reference.md, generated from it, says it
 * (test/config-schema.test.ts).
 *
 * @type {Readonly<Record<string, string>>}
 */
const SWITCH_DESCRIPTIONS = Object.freeze({
  pickup: 'A session per ready ticket, picked up on its label, on the close of its last open blocker, and on the sweep at the interval `sweepHours` sets. Its labels serve the features that read them, so a file turning on `unblocked`, `prReview` or `issueReviews` has this section, with `"enabled": false` if pickup is to stay off.',
  summons: `A session per \`${MENTION}\` remark, and a dispatch started by hand.`,
  prMessages: 'Messages into the session a PR names, or the newest live session holding its branch.',
  subscribeMessages: 'Messages to an issue\'s filer, the session its body names: a comment on the issue, and its close or reopen. On a claimed ticket, a comment, a close and a reopen also reach the sessions building it, and each message names the ticket\'s spec owner and builders. Governor\'s own comments on an issue reach no session through it: the turn that posts one tells the roles itself. A label reaches no session through it.',
  redScheduledRun: 'A fresh session on a scheduled run on the default branch that went red.',
  unblocked: 'What a blocker\'s close does to a ticket that is not ready to pick up: a comment when the blocker closed as not planned, a message to a claimed ticket\'s session, and a notice to the spec owner of a ticket that is not ready, the session whose link ends its body, if it is live. It starts no session for a ticket that is not ready, and writes nothing to its body.',
  ciMessages: 'A red CI run tells the sessions of the merges it may blame. Needs `workflows.ci`.',
  deployMessages: 'A shipping job, or a red deploy, tells the sessions of the merges it shipped. Governor sees a deploy only where the deploy workflow marks it. The shipping job\'s name ends ` · deployed: <target>`, a middle dot with one space each side, with `at <sha>`, the whole 40-character commit in lower case, before the dot when the job ships a commit other than the run\'s head. Mark only the job whose success means the change is live, never a rollback. The workflow also sets a top-level `TICKET_LABEL_PATHS` env, which picks the shipped PRs that hear of it: `all`, `trigger` for those that changed a file under its `on.push.paths`, or globs, one per line. The first marked run only sets the baseline.',
  branchRunMessages: 'A run dispatched on a branch tells the session that wrote its commit.',
  conflicts: 'A merge into the default branch tells each PR it left conflicted.',
  deployedLabels: 'Whether a shipping job labels the tickets it shipped `deployed: <target>`, and comments on each ticket the first time it gets that label, for people to read; the shipping job messages each such ticket\'s spec owner and builders itself. Default false.',
  prReview: 'The PR review: its prompt, and the lists it checks a PR against. The review concludes `success`, `failure` or `neutral`, and the `governor` check takes the conclusion\'s name: a success merges where `merge` is on, a failure waits for the author session\'s edit, claim or push, and a neutral waits for a person. Needs `prompt` when on.',
  heartbeat: 'Governor records each fire on the issue `issue` names: a line for pickup and one per periodic, under the `<!-- governor:heartbeat -->` marker its body must carry. Needs `issue` when on.',
  periodics: 'A session per periodic in `sessions`, each time one of the limits in its `when` is reached: its day or hour limit passes, the time its calendar limit names comes, or one of its counts reaches its number. A merge into the default branch, an issue opened and an issue closed each queue a check of their own where some periodic counts that event, so such a merge runs two turns, its conflict check and its periodics check, and a count is checked whether or not the conflict check ran. An event no periodic counts queues no periodics check. A limit added to the file is seen once governor next reads the file, on any fire for the repo or on the hourly sweep, and the hourly sweep reads every limit meanwhile. A day, hour or calendar limit comes due on the hourly sweep, and always starts a session, even where every count counted nothing: governor\'s lines under the prompt then say none. A repo that wants no run in a quiet week leaves the time limit out, so the periodic runs on its counts alone, or tells the session in its prompt what to do when nothing is listed. A due periodic starts a new session even while its last one is still open, unless that session is in the middle of a turn: then it waits for the turn to end. A review loop, recurring work whose findings come back as tickets or as comments on them, is an entry here: [examples/loops/](https://github.com/t-d-d/gh-governor/tree/main/examples/loops) holds three review loops to copy. Needs at least one periodic when on.',
  hooks: 'A session on a hook\'s prompt when a signed request fires one of the hooks `sessions` holds. A fire while the hook\'s last session is open goes into that session as a message. Needs at least one hook when on.',
  waits: 'Every session governor starts is told how to make a ticket wait with a `Blocked until:` line: until a date or a time, or with `Blocked until: blockers carry <label>` until every issue that blocks it carries a label. With `label` set, the hourly fire also takes that label off each open ticket whose line no longer holds it, before its sweep, and adds it to each ready ticket its sweep reads that its line still holds. The hold itself needs no switch: every pickup path holds a ticket whose date is still to come, or whose blocker lacks its line\'s label, whatever this section says.',
  signOff: 'Governor archives an idle session in the repo whose last reply ends `Signing off.`, and a message about a close or a deploy, with nothing else open, asks the session to sign off where governor started it. A session a person started hears what is open, and is never asked.',
  sessionRules: 'The three rules every session in the repo follows: sign what you post, only an owner edits a body or pushes to a PR\'s branch, and comment on what you do not own. Every session governor starts reads them in the lines governor adds to its opening prompt, in place of the signing line. Sessions a person starts read them in the block the repo copies into its `CLAUDE.md`, or the file `file` names, and the config check warns where that block is missing or old. With `signOff` on as well, an issue a session owns holds its ask to sign off only where it carries a ready label or the claim label, since signing off gives it up. Governor also offers an issue nobody owns to a session that signs a comment on it, confirms a take by a session that ends its body with its own link, and, with `subscribeMessages` on, writes a live owner\'s link back after another session moves it. With `prMessages` on, it does the same for a PR\'s session link. Whatever this switch says, governor searches the login\'s live sessions in the repo for whoever edited an issue\'s body, so that session is not sent its own change back. Under this switch, a session that edited another session\'s issue is told once to comment instead. A session\'s post that names no session reaches every session that hears of it, with a line saying governor cannot tell which session wrote it.',
});

/** A section's `enabled` key. */
const enabled = z.boolean().optional().meta({ description: 'Whether the feature is on. Default on: only `false` turns it off, and then the section needs none of its required settings.' });

/**
 * Whether the file, as written, turns on the feature whose section is
 * `name`: it has the section, and the section's `enabled` is not `false`.
 *
 * @param {Record<string, unknown>} file
 * @param {string} name
 */
const sectionOn = (file, name) => {
  const section = file[name];
  return section !== undefined && /** @type {{ enabled?: boolean }} */ (section).enabled !== false;
};

// GitHub's issues query splits its `labels` on commas, so a ready label
// holding one would match nothing.
const label = z.string().trim().min(1).max(50).regex(/^[^,]*$/, 'a label holds no comma');

/**
 * The fault in a prompt's text for `kind`: a fact the kind does not have,
 * or null.
 *
 * @param {string} kind
 * @param {string} text
 */
const fillsFault = (kind, text) => {
  const unknown = unknownFills(kind, text);
  return unknown.length === 0 ? null : `${kind} has no fact ${unknown.map((n) => `{${n}}`).join(', ')} (it has ${PROMPTS[kind]?.fills.map((n) => `{${n}}`).join(', ') || 'none'})`;
};

/**
 * A path in the repo, from its root: no leading slash, no `..` segment, so
 * a prompt file is always one of the repo's own.
 */
const repoPath = z.string().trim().min(1).refine((p) => !p.startsWith('/') && !p.split('/').includes('..') && !p.includes('\0'), 'a path in the repo, from its root');

/** A prompt in a file: the file, read from the default branch beside the config file. */
const promptFile = z.strictObject({
  file: repoPath.meta({ description: 'The file holding the text: a path in the repo, from its root, read from the default branch beside the config file. A skill file\'s frontmatter is dropped.' }),
});

/**
 * What a prompt for `kind` replaces, and the facts it may name, for the
 * JSON Schema's description of its key.
 *
 * @param {string} kind
 */
const promptDescription = (kind) => {
  const { replaces, fills } = /** @type {import('./prompts.mjs').Kind} */ (PROMPTS[kind]);
  const named = fills.map((n) => `{${n}}`);
  const list = named.length === 1 ? `the fact ${named[0]}` : `the facts ${named.slice(0, -1).join(', ')} and ${named.at(-1)}`;
  const facts = named.length === 0 ? 'It may name no fact.' : `It may name ${list}, which governor writes in.`;
  return `Replaces the default wording of ${replaces}. ${facts} The text, or { "file": "<path>" }.`;
};

/**
 * A prompt for `kind`: some text naming only the facts the kind has, or a
 * file holding it, whose text {@link resolveFiles} checks the same way. A
 * key the schema does not know is refused, so a typo is a fault, not a
 * default.
 *
 * @param {string} kind
 */
const prompt = (kind) => z.union([
  z.string().trim().min(1).superRefine((text, ctx) => {
    const fault = fillsFault(kind, text);
    if (fault !== null) ctx.addIssue({ code: 'custom', message: fault });
  }),
  promptFile,
]).meta({ description: promptDescription(kind) });

/**
 * A section's prompt keys ({@link SECTION_PROMPTS}): `prompt`, or `prompts`
 * keyed by kind without the feature's prefix; none where the feature has
 * no message kind.
 *
 * @param {string} section
 */
const promptFields = (section) => {
  const place = SECTION_PROMPTS[section];
  if (place === undefined) return {};
  if ('prompt' in place) return { prompt: prompt(place.prompt).optional() };
  return {
    prompts: z.strictObject(Object.fromEntries(Object.entries(place.prompts).map(([key, kind]) => [key, prompt(kind).optional()])))
      .optional()
      .meta({ description: `Replacement wording for the instruction in each kind of message the feature sends, keyed by kind: ${Object.keys(place.prompts).map((k) => `\`${k}\``).join(', ')}.` }),
  };
};

// A glob a review list matches changed paths with (dispatch/checklist.mjs's `globMatches`).
const glob = z.string().trim().min(1);

/**
 * A ticket rule: `labels`, the labels it is about; `unless`, the labels that
 * waive it. Under `require`, a ticket carries one of `labels`; under
 * `forbid`, none; either unless it carries one of `unless`.
 */
const ticketRule = z.strictObject({
  labels: z.array(label).min(1).meta({ description: 'The labels the rule is about.' }),
  unless: z.array(label).default([]).meta({ description: 'Labels that waive the rule for a ticket carrying one of them. Default none.' }),
});

/**
 * The PR review's section, `prReview`: `enabled`; `prompt`, the model's prompt;
 * `humanOnly`, the globs a PR may not change without a person, each with
 * its reason and the labels that waive it when every ticket the PR closes
 * carries one; `tickets`, the label rules each ticket the PR closes meets;
 * `quote`, the globs of changed files the model reads whole (a `!` entry
 * takes a path back out); `decides`, the labels of a ticket whose body's
 * first line, `Constraint now lives at <path>, …`, decides the quoted files
 * it names, so they pass unread; `requireChecks`, the checks the review requires beside those
 * GitHub requires, each a name or a name and the App that must post it; `waitForCi`, whether test 8 reads the `workflows.ci`
 * run at the head; `merge`, whether a pass merges. Settings, never code: a check
 * they cannot express is the repo's CI, read as a required status check.
 */
const prReviewSchema = z.strictObject({
  enabled,
  ...runsOnField(/** @type {string} */ (RUN_STARTS.prReview)),
  prompt: z.union([z.string().trim().min(1), promptFile]).optional().meta({ description: 'Required when on. The review model\'s system prompt, after governor\'s fixed frame and before a suffix naming what the code decided: the text, or { "file": "<path>" }. The frame defines the three conclusions, and the prompt says which fits a PR. A prompt still written for a pass or a fail gets what it got before: every test met is `success`, a first failed test an edit can meet is `failure`, and one no edit can meet is `neutral`.' }),
  humanOnly: z.array(z.strictObject({
    glob: glob.meta({ description: 'The paths a PR may not change without a person, as a glob.' }),
    reason: z.string().trim().min(1).meta({ description: 'Why a person must see a change to these paths, which the review says.' }),
    unless: z.array(label).default([]).meta({ description: 'Labels that waive the wait when every ticket the PR closes carries one and passes the review\'s ticket checks. They waive nothing for a PR from a session governor started. Default none.' }),
  })).default([]).meta({ description: 'Paths a PR may not change without a person: a PR changing a matching path waits for one, unless every ticket it closes carries one of the entry\'s `unless` labels and the PR is not from a session governor started. Default none.' }),
  tickets: z.strictObject({
    require: z.array(ticketRule).default([]).meta({ description: 'Rules each ticket the PR closes meets by carrying one of the rule\'s labels, unless it carries one of its `unless` labels. Default none.' }),
    forbid: z.array(ticketRule).default([]).meta({ description: 'Rules each ticket the PR closes meets by carrying none of the rule\'s labels, unless it carries one of its `unless` labels. Default none.' }),
  }).default({ require: [], forbid: [] }).meta({ description: 'The label rules every ticket the PR closes must meet: `require` and `forbid`.' }),
  quote: z.array(z.string().trim().regex(/^!?[^!\s]/, 'a glob, or `!` and a glob')).default([]).meta({ description: 'Globs of changed files the review model reads whole, at the merge base and at the head. Only a modified file is quoted: one added, removed or renamed waits for a person. A `!` entry takes a path back out. Default none.' }),
  decides: z.array(label).default([]).meta({ description: 'Labels of a ticket that may decide a quoted file\'s change: its body\'s first line, `Constraint now lives at <path>, …`, names the files it decides, which then pass unread. Default none.' }),
  requireChecks: z.array(z.union([
    z.string().trim().min(1),
    z.strictObject({
      name: z.string().trim().min(1).meta({ description: 'The check run\'s name.' }),
      app: z.string().trim().regex(/^[a-z0-9][a-z0-9-]*$/, 'an App slug: lowercase letters, digits and hyphens, the last part of its github.com/apps/<slug> page').meta({ description: 'The slug of the GitHub App that must post it, such as `github-actions` or `github-code-scanning`: lowercase letters, digits and hyphens, the last part of its `github.com/apps/<slug>` page. A run of the name from any other App, and a commit status of the name, does not count.' }),
    }),
  ])).default([]).meta({ description: 'Checks the review treats as required, beside any the default branch requires on GitHub: a name, which a check run from any App or a commit status context meets, or `{ "name", "app" }`, which only that App\'s check run of the name meets. One red on the PR\'s head fails the review for a push; one not finished, or not posted, holds the review with `governor` in progress until it ends. A name GitHub also requires counts once, and the review\'s own `governor` check is left out. Default none.' }),
  waitForCi: z.boolean().default(true).meta({ description: 'Whether the review waits for the `workflows.ci` run at the PR\'s head: one red fails it for a push, one not finished, or none at the head, holds it with `governor` in progress. Set it false where the CI workflow does not run on pull requests, such as one that runs only on a push to the default branch; the review then reads no workflow runs, and still reads the required checks and `requireChecks`. A red CI run on the default branch still drives `ciMessages`. Default true.' }),
  merge: z.boolean().default(true).meta({ description: 'Whether a `success` merges the PR. With false, a success posts its comment and a success check, and the owner merges. A `failure` or a `neutral` never merges. Default true.' }),
});

// A deploy target, as a shipping job's name ends `deployed: <target>`.
const target = z.string().trim().min(1).max(50 - 'deployed: '.length).regex(/^[^\n,]*$/, 'a target is one line, with no comma');

/**
 * What the repo's workflows are to governor, a setting several features
 * read: `ci`, the workflow whose red run its merges' sessions hear of.
 */
const workflowsSchema = z.strictObject({
  ci: z.string().regex(WORKFLOW_PATH, 'a workflow file under .github/workflows/').optional().meta({ description: 'The CI workflow\'s file, under `.github/workflows/`. A red run of it tells the sessions of the merges it may blame, and the PR review waits for its run at a PR\'s head. Without it, no run is CI.' }),
});

/**
 * The deploy messages' section, `deployMessages`: `triage`, the deploy
 * targets whose failure starts one fresh session instead; `tags`, the tag a
 * target's deploy moves, which its messages name; `deployedLabels`, whether
 * a shipping job labels the tickets it shipped.
 */
const deployMessagesSchema = z.strictObject({
  enabled,
  ...runsOnField(/** @type {string} */ (RUN_STARTS.deployMessages)),
  triage: z.array(target).default([]).meta({ description: 'The deploy targets whose failure starts one fresh session, rather than messages to the sessions of the merges it shipped. Default none.' }),
  tags: z.record(target, z.string().trim().min(1).regex(/^[\w./-]+$/, 'a tag name')).default({}).meta({ description: 'The tag each deploy target\'s deploy moves, keyed by target, which deploy messages name. Default none.' }),
  deployedLabels: z.boolean().optional().meta({ description: /** @type {string} */ (SWITCH_DESCRIPTIONS.deployedLabels) }),
  ...promptFields('deployMessages'),
});

/** A repo's `workflows` when its file names none: no CI, no triage, no tags. @type {Readonly<Workflows>} */
export const NO_WORKFLOWS = Object.freeze({ triage: [], tags: {} });

// What CI is, and the switch each fire kind needs, live in a leaf the
// receiver shares (dispatch/webhook/switches.mjs).
export { isCi, switchOf, switchesOf } from './webhook/switches.mjs';

/**
 * The heartbeat's section: `issue`, the issue governor records its fires
 * on (dispatch/heartbeat.mjs), a line for pickup and one per periodic under
 * its own `<!-- governor:heartbeat -->`, which the body must already carry
 * for a write to go: a wrong number then refuses the write rather than
 * overwrite someone's ticket.
 */
const heartbeatSchema = z.strictObject({
  enabled,
  issue: z.number().int().positive().optional().meta({ description: 'Required when on. The number of the issue governor records its fires on. Its body must already carry the `<!-- governor:heartbeat -->` marker, or governor writes nothing into it.' }),
});

/**
 * The wait label (dispatch/waits.mjs): with `waits` on, the filer adds it
 * with a ticket's `Blocked until:` line, so GitHub lists every waiting
 * ticket by it, and the hourly fire takes it off once the date has passed.
 * The hourly fire also adds it to a ready ticket its sweep read that the
 * line holds and that lacks it. The line holds the ticket either way.
 */
const waitsSchema = z.strictObject({
  enabled,
  label: label.optional().meta({ description: 'A label the filer adds with a ticket\'s `Blocked until:` line. The hourly fire takes it off each open ticket whose date has passed, or whose `blockers carry` line every blocker now satisfies, before its sweep, and leaves it on a ticket whose date is still to come, whose blocker still lacks the line\'s label, or whose line governor cannot read. It takes it off a ticket with no line only where governor\'s App added it last, read from the ticket\'s label events, and leaves it where a person did. The same fire adds it to each open ticket its sweep reads that carries every ready label, lacks this one, and is held by its line: a date still to come, a blocker that lacks the line\'s label, or a line governor cannot read. Governor adds it on no other fire and to no other ticket. It cannot be a ready label, the claim label, a label an issue review\'s conclusion names, or a label starting `deployed: `, which a shipping job adds: governor reads only who added the label last, so it would take off another feature\'s label of the same name. Put it on a ticket only where the date is its one wait. Without it, governor removes no label.' }),
});

/**
 * One `byLabel` entry of pickup: the labels that match a ready ticket
 * carrying any of them, in any case, and what its session runs on. Its
 * `runsOn` is the one place beside the file's own that takes
 * `environment`, and it names at least one key. An entry never makes a
 * ticket ready, and its label counts only where someone in `trust.start`,
 * or governor's App, added it last (`countedLabels`, dispatch/start.mjs).
 * Where its environment is a Remote Control bridge, by the login's
 * environment list, its label counts only where someone with admin on the
 * repo added it last (`pickupRun`, dispatch/pickup.mjs).
 */
const pickupByLabelSchema = z.strictObject({
  labels: z.array(label).min(1).meta({ description: 'The labels that match a ready ticket carrying any of them, in any case. At least one. None may be a ready label, the claim label or an excluded label. A label counts only where its latest add was by someone in `trust.start`, or by governor\'s own App, as a ready label does. Where the entry\'s `runsOn.environment` is a Remote Control bridge, one the login\'s environment list gives `kind: bridge`, a label counts only where someone with `admin` on the repo added it last, and `trust.start` also counts them: governor\'s App and the rest of `trust.start` do not count. On a personal repo only the owner holds `admin`; on an organization\'s repo the organization\'s owners and the repo\'s admins do. A label that does not count matches no entry, and governor logs that at warn.' }),
  runsOn: z.strictObject({
    environment: environmentValue.optional().meta({ description: 'The claude.ai cloud environment a matching ticket\'s session starts in, in place of the file\'s `runsOn.environment`: its name as `/remote-env` lists it, its ID, or an environment alias, `~` and a name, which the operator maps for this repo in `/governor/environment-aliases`. A public repo names a Remote Control machine by an alias, so its file does not show the machine\'s name. Where it is a Remote Control bridge, the session runs on that machine as its user, so the entry\'s labels count only where someone with `admin` on the repo added them, and governor reads the login\'s environment list to learn its kind even when this gives an ID. An ID the list does not hold is judged a bridge.' }),
    model: modelName.optional().meta({ description: 'The model a matching ticket\'s session runs on, in place of pickup\'s `runsOn.model` and the file\'s.' }),
    effort: z.enum(EFFORTS).optional().meta({ description: 'The effort a matching ticket\'s session runs at, in place of pickup\'s `runsOn.effort` and the file\'s.' }),
  })
    .refine((run) => Object.keys(run).length > 0, 'names at least one of model, effort and environment')
    .meta({ minProperties: 1, description: 'Required. What a matching ticket\'s session runs on: any of `model`, `effort` and `environment`, at least one. Each key comes from the first matching entry that names it. Where none does, `model` and `effort` come from pickup\'s `runsOn`, then from the file\'s, and `environment` from the file\'s.' }),
});

/**
 * Pickup's section (dispatch/pickup.mjs): the labels governor reads and
 * writes on tickets, which the features in {@link LABEL_READERS} read too,
 * so `ready` and `claim` are required where pickup or one of them is on;
 * `sweepHours`, how many whole hours the bare schedule fire leaves between
 * two sweeps of the repo's ready tickets, one when unset; and pickup's
 * prompt.
 */
const pickupSchema = z.strictObject({
  enabled,
  ...runsOnField(/** @type {string} */ (RUN_STARTS.pickup)),
  ready: z.array(label).min(1).optional().meta({ description: 'Required when pickup, `unblocked`, `prReview` or `issueReviews` is on. Every label a ready ticket carries.' }),
  claim: label.optional().meta({ description: 'Required when pickup, `unblocked`, `prReview` or `issueReviews` is on. The label governor claims a ticket with before its session starts. It is created in a repo that lacks it. A ticket carrying it is never picked up.' }),
  claimRemoves: z.array(label).default([]).meta({ description: 'The ready labels the claim takes off, and a failed launch puts back. Default none.' }),
  exclude: z.array(label).default(['type: prd']).meta({ description: 'Labels that keep a ticket out: a ticket carrying any of them is never picked up, and a blocker\'s close starts no session for it. It cannot name a ready label. Default `["type: prd"]`. A hold label, one that marks a ticket as needing a person or staying not ready (`mode: human`, say), belongs here, or a blocker\'s close starts a session to rewrite that ticket\'s spec.' }),
  sweepHours: z.number().int().min(1).optional().meta({ description: 'How many whole hours the hourly fire leaves between two sweeps of the repo\'s ready tickets, at least one. Default one, which sweeps at every fire.' }),
  byLabel: z.array(pickupByLabelSchema).min(1).optional().meta({ description: 'What a ready ticket\'s session runs on, per label, each entry matched by label. An entry never makes a ticket ready: `ready`, `claim` and `exclude` decide that. Each of `model` and `effort` comes from the first matching entry whose `runsOn` names it, then from pickup\'s `runsOn`, then from the file\'s, and `environment` from the first matching entry that names it, then from the file\'s, whichever way pickup reaches the ticket: its ready label, a blocker\'s close or the sweep. A ticket matching no entry starts as it would with no `byLabel`. Default none.' }),
  ...promptFields('pickup'),
});

/**
 * One value in a trust list: a kind of author, by GitHub's
 * `author_association`, or a bot's login. `BOT`, which stood for every bot,
 * is refused with a fault that says to name the bot.
 */
const trustValueFault = /** @param {{ input?: unknown }} issue */ (issue) => (issue.input === 'BOT'
  ? 'BOT is no longer a value: name each bot by its login, such as renovate[bot]'
  : 'takes GitHub\'s author_association values, such as OWNER, and bots\' logins in lower case, such as renovate[bot]');
const trustValue = z.union([z.enum(ASSOCIATIONS, { error: trustValueFault }), z.string({ error: trustValueFault }).regex(BOT_LOGIN, { error: trustValueFault }).meta({ title: 'a bot\'s login, such as `renovate[bot]`' })], { error: trustValueFault }).meta({ description: 'A kind of author, by GitHub\'s `author_association`, or a bot\'s login, which ends in `[bot]`.' });

/**
 * Whose GitHub text governor acts on (dispatch/trust.mjs). `auto`: whose
 * issues and PRs governor sets going by itself, with no person choosing the
 * ticket. `task`: whose issue or PR may become work when a person sets it
 * going, by readying it or by a summons on it. `relay`: whose text may
 * reach a session that is already running. `start`: who may set work going;
 * only the authors with a say, narrowed where the file sets it. `review`:
 * whose PRs the PR review reads. Every list but `start` may name a bot by
 * its login; a repo that names one has chosen that, and the config check
 * warns of it.
 */
const trustSchema = z.strictObject({
  start: z.array(trustValue)
    .min(1)
    .refine((list) => list.every((a) => START.includes(a)), 'takes only OWNER, MEMBER and COLLABORATOR: only someone with a say in the repo may set work going, and a repo may narrow that, never widen it')
    .optional()
    .meta({ description: 'Who may set work going, by `author_association`: whose ready label counts, and whose summons starts a session. Default `OWNER`, `MEMBER` and `COLLABORATOR`. A repo may narrow it, never widen it: any other value, and any bot, is refused.' }),
  auto: z.array(trustValue)
    .optional()
    .meta({ description: 'Whose issues and PRs governor sets going by itself, with no person choosing the ticket, by `author_association`, and each bot it names by login: a periodic\'s issue counts and listings, and the conflicts check. Default `OWNER`, `MEMBER` and `COLLABORATOR`, narrowed to fit `task`, `relay` and `review` where the file sets them.' }),
  task: z.array(trustValue)
    .optional()
    .meta({ description: 'Whose issue or PR may become work when a person sets it going, by `author_association`, and each bot it names by login: pickup starts a ready ticket, and a summons starts a session, only where its author is listed. Default `OWNER`, `MEMBER` and `COLLABORATOR`, narrowed to fit `relay` and `review` where the file sets them.' }),
  relay: z.array(trustValue)
    .optional()
    .meta({ description: 'Whose text may reach a session that is already running, by `author_association`, and each bot it names by login: their comments and reviews, and a session link in the body of an issue or PR they open. An event such as a label, a close or a push is judged by the author of the issue or PR it is on. Default `OWNER`, `MEMBER` and `COLLABORATOR`, less any a `trust.review` the file sets leaves out, so no bot\'s text reaches a session unless the file names that bot. Governor\'s own App is never judged.' }),
  review: z.array(trustValue)
    .optional()
    .meta({ description: 'Whose pull requests governor\'s PR review reads, by `author_association`, and each bot it names by login. A pull request by an author it leaves out gets a `neutral` `governor` check, and a person merges it. Default `OWNER`, `MEMBER` and `COLLABORATOR`.' }),
});

/**
 * A recurring session, held under its name in `periodics.sessions`: the
 * name, unique in the file, which the session is named after and its record
 * keyed by; `prompt`, what it runs; `when`, its limits, any one of which
 * brings it due. Its time limit, `days` or `hours`, where it has one, is
 * how long after its last fire it comes due, whatever its counts counted.
 * Its calendar limit, in UTC, where it has one instead, is `monthDay` or
 * `weekDay`, `dayHour`, or one of the first two with `dayHour`: a time that
 * comes round once a month, once a week or once a day. The periodic is due
 * once the latest such time is later than its last fire.
 * Each of merges into the default branch, issues opened and issues closed
 * it names brings it due sooner, once that many have happened since its
 * last fire. A limit is a number, or `{ count }`.
 * `gapHours`: the fewest whole hours between two of its runs.
 * `runsOn`: its own model and effort, and `connectors`, the claude.ai
 * connectors its session needs, each by its name in the account's
 * connector list (`feed_prod`). A periodic that names any starts as a
 * routine run with those attached, and no others (dispatch/routines.mjs).
 */
/** What each of a periodic's limits counts. @type {Readonly<Record<string, string>>} */
const LIMIT_DESCRIPTIONS = Object.freeze({
  days: 'The day limit: whole days since the last fire. The periodic is due on the sweep nearest that many days after its last fire, whatever its counts counted.',
  hours: 'The hour limit: whole hours since the last fire. The periodic is due on the sweep nearest that many hours after its last fire, whatever its counts counted.',
  monthDay: 'A day of the month, a whole number from 1 to 28, in UTC. The limit is reached once a calendar month, at 00:00 on that day, or at `dayHour` on it where that is set. The periodic is due on the first sweep at or after that time, whatever its counts counted, once that time is later than its last fire.',
  weekDay: 'A day of the week, a whole number from 0 to 6, in UTC, where 0 is Sunday and 6 is Saturday, as cron counts them. The limit is reached once a week, at 00:00 on that day, or at `dayHour` on it where that is set. The periodic is due on the first sweep at or after that time, whatever its counts counted, once that time is later than its last fire. It never sits beside `monthDay`.',
  dayHour: 'An hour of the day, a whole number from 0 to 23, in UTC. Alone, the limit is reached once a day at that hour; beside `monthDay`, once a calendar month, on that day at that hour; beside `weekDay`, once a week, on that day at that hour. The periodic is due on the first sweep at or after that time, whatever its counts counted, once that time is later than its last fire.',
  ...Object.fromEntries(MEASURES.map((m) => [m.name, m.describe])),
});

/** The time limits a periodic's `when` may hold, at most one of them. */
const TIME_LIMITS = /** @type {const} */ (['days', 'hours']);

/**
 * The calendar limits a periodic's `when` may hold, each a whole number in
 * its range, in UTC: one of the days, `monthDay` or `weekDay`, or
 * `dayHour`, or a day with `dayHour`. None sits beside a time limit.
 */
const CALENDAR_LIMITS = /** @type {const} */ ({ monthDay: { min: 1, max: 28 }, weekDay: { min: 0, max: 6 }, dayHour: { min: 0, max: 23 } });

/** The calendar limits that name a day, at most one of them. */
const CALENDAR_DAYS = /** @type {const} */ (['monthDay', 'weekDay']);

/** The limits a periodic's `when` may hold: its time limit, its calendar limits, then the measures (dispatch/webhook/measures.mjs). */
const LIMITS = [...TIME_LIMITS, ...Object.keys(CALENDAR_LIMITS), ...measureNames()];

/** @param {readonly string[]} names @param {string} last @param {(name: string) => string} [shown] */
const listed = (names, last, shown = (n) => n) => (names.length < 2 ? names.map(shown).join('') : `${names.slice(0, -1).map(shown).join(', ')} ${last} ${shown(String(names.at(-1)))}`);

/** The measures as the schema's text lists them. */
const MEASURE_LIST = listed(measureNames(), 'and', (n) => `\`${n}\``);

/**
 * The filters a limit's object form takes beside `count`, its measure's
 * (dispatch/webhook/measures.mjs); none for a time limit.
 *
 * @param {string} key
 */
const filtersOf = (key) => Object.entries(MEASURES.find((m) => m.name === key)?.filters ?? {});

/**
 * One limit in a periodic's `when`: a whole number of at least one, or
 * `{ count }` with that number and any filter its measure declares, each a
 * list of at least one string.
 *
 * @param {string} key
 */
const limitSchema = (key) => {
  if (key in CALENDAR_LIMITS) {
    const { min, max } = CALENDAR_LIMITS[/** @type {keyof typeof CALENDAR_LIMITS} */ (key)];
    return z.number({ error: `a whole number from ${min} to ${max}` }).int().min(min).max(max).optional().meta({ description: LIMIT_DESCRIPTIONS[key] });
  }
  const filters = filtersOf(key);
  const shape = filters.length === 0 ? '{ "count": <number> }' : `{ "count": <number>, ${filters.map(([name]) => `"${name}": [...]`).join(', ')} }`;
  return z.union([
    z.number().int().min(1),
    z.strictObject({
      count: z.number().int().min(1).meta({ description: 'The limit, a whole number of at least one.' }),
      ...Object.fromEntries(filters.map(([name, filter]) => [name, z.array(z.string().trim().min(1)).min(1).optional().meta({ description: filter.describe })])),
    }),
  ], { error: `a limit is a whole number of at least one, or ${shape}` }).optional().meta({ description: `${LIMIT_DESCRIPTIONS[key]} A whole number of at least one, or ${shape}${filters.length === 0 ? ', which says the same' : ': the number alone, or the object without its filters, counts every one'}.` });
};

/** A periodic's name, the key it is held under: one line, of at most 100 characters. */
const periodicName = z.string().min(1).max(100).regex(/^\S(?:[^\n]*\S)?$/, 'a name is one line, with no space at either end');

/** A periodic's limits, any one of which brings it due. */
const whenSchema = z.strictObject(Object.fromEntries(LIMITS.map((key) => [key, limitSchema(key)])))
  .superRefine((when, ctx) => {
    const times = TIME_LIMITS.filter((key) => when[key] !== undefined);
    if (times.length > 1) ctx.addIssue({ code: 'custom', path: ['hours'], message: 'when names one time limit: days and hours are one clock in two units, so set one of them' });
    const calendar = Object.keys(CALENDAR_LIMITS).filter((key) => when[key] !== undefined);
    if (times.length > 0 && calendar.length > 0) ctx.addIssue({ code: 'custom', path: [String(calendar[0])], message: `when names ${calendar.join(' and ')} or a time limit, days or hours, never both: they are two clocks` });
    if (CALENDAR_DAYS.every((key) => when[key] !== undefined)) ctx.addIssue({ code: 'custom', path: ['weekDay'], message: 'when names monthDay or weekDay, never both: a day of the month and a day of the week seldom meet' });
    if (LIMITS.every((key) => when[key] === undefined)) ctx.addIssue({ code: 'custom', message: `when names at least one limit: ${listed(LIMITS, 'or')}` });
  })
  .meta({ description: `The periodic's limits: it comes due when any one is reached. At least one limit: at most one of \`days\` and \`hours\`, or a calendar limit in their place, and any of ${MEASURE_LIST}. A calendar limit is \`dayHour\`, or one of \`monthDay\` and \`weekDay\`, alone or with \`dayHour\`. \`monthDay\` is a whole number from 1 to 28, \`weekDay\` one from 0 to 6, where 0 is Sunday, and \`dayHour\` one from 0 to 23, all in UTC; every other limit is a whole number of at least one, or { "count": <number> }. A day, hour or calendar limit always starts a session, even where every count counted nothing. A periodic with counts alone runs only when one is reached.` });

const periodicSchema = z.strictObject({
  prompt: z.union([z.string().trim().min(1), promptFile]).meta({ description: 'What the periodic\'s session runs: the text, or { "file": "<path>" }. Governor adds a line under it giving the last fire\'s time, or on the first run the time its record starts, and lists what each count in `when` counted since then.' }),
  when: whenSchema,
  gapHours: z.number().int().min(1).optional().meta({ description: 'The fewest whole hours between two of the periodic\'s runs, at least one. A limit reached inside the gap fires on the first event or sweep after it.' }),
  ...runsOnField('the periodic\'s session', { connectors: true }),
});

/**
 * A hook an outside system fires (dispatch/hooks.mjs), held under its name
 * in `hooks.sessions`: the name, unique in the file and safe in a URL path, which the hook's URL ends in and its session
 * is named after; `prompt`, what the session runs; `keyVersion`, the version
 * of the hook's key a fire must be signed with. Raising it revokes the key
 * before it. A version is not a secret: the key is derived from the stack's.
 * `perHour`, the most fires the receiver queues for the hook in a clock hour,
 * 20 when unset (`HOOK_PER_HOUR`, webhook/fire.mjs), and at most 100
 * (`HOOK_PER_HOUR_MAX`).
 */
const hookSchema = z.strictObject({
  prompt: z.union([z.string().trim().min(1), promptFile]).meta({ description: 'What the hook\'s session runs: the text, or { "file": "<path>" }. Governor adds lines under it saying which hook fired and when, and quoting the caller\'s text as the caller\'s data.' }),
  // At most nine digits, as a request's `v=` and scripts/hook-key.mjs take:
  // a larger version could never be signed.
  keyVersion: z.number().int().positive().max(999_999_999).meta({ description: 'Required. The version of the hook\'s key a request must be signed with, a positive whole number of at most nine digits. Raising it revokes the key before it. It is not a secret.' }),
  // An hour's count item holds each signature it counted: a larger cap
  // could outgrow the item.
  perHour: z.number().int().positive().max(HOOK_PER_HOUR_MAX).optional().meta({ description: `The most fires governor queues for the hook in one clock hour, a positive whole number up to ${HOOK_PER_HOUR_MAX}. A fire past it gets 429. Default ${HOOK_PER_HOUR}.` }),
  ...runsOnField('the hook\'s session'),
});

/**
 * Who an issue review reads where its `when.by` is unset: the authors with a
 * say (dispatch/issue-review.mjs).
 */
export const ISSUE_REVIEW_BY = Object.freeze([...SUMMONERS]);

/** An issue review's conclusions, in the words GitHub uses for a check run. */
const CONCLUSION_NAMES = /** @type {const} */ (['success', 'failure', 'neutral']);

/**
 * One `byLabel` entry of an issue review: the labels that match a ticket
 * carrying any of them, in any case; the prompt it adds after the review's
 * own; and the conclusions whose labels it overrides.
 */
const byLabelSchema = z.strictObject({
  labels: z.array(label).min(1).meta({ description: 'The labels that match a ticket carrying any of them, in any case. At least one.' }),
  prompt: z.union([z.string().trim().min(1), promptFile]).optional().meta({ description: 'Checks a matching ticket gets after the review\'s own prompt: the text, or { "file": "<path>" }. Default none.' }),
  conclusions: z.strictObject({
    success: z.array(label).optional().meta({ description: 'The labels a `success` adds on a matching ticket, in place of the review\'s.' }),
    failure: z.array(label).optional().meta({ description: 'The labels a `failure` adds on a matching ticket, in place of the review\'s.' }),
    neutral: z.array(label).optional().meta({ description: 'The labels a `neutral` adds on a matching ticket, in place of the review\'s.' }),
  }).optional().meta({ description: 'The conclusions whose labels this entry overrides, each a list, each label starting with the review\'s name, a colon and a space. A conclusion it leaves out takes its labels from an entry later in the list that matches, or from the review\'s `conclusions`.' }),
});

/**
 * One issue review (dispatch/issue-review.mjs), as the file holds it under
 * its name in `issueReviews.reviews`. The name goes into every comment and
 * marker it writes. `when` is its selector, every issue its default `by`
 * lets in where unset. `conclusions` names the labels each conclusion
 * adds, which the code applies (dispatch/issue-review.mjs). `prompt` is
 * the review's own prompt value, and `byLabel` adds checks and labels per
 * label. No other key yet: a file written for a later governor, or one
 * still setting `name`, `when.on`, `types` or `checklist`, fails here.
 */
const issueReviewSchema = z.strictObject({
  when: z.strictObject({
    labels: z.array(label).optional().meta({ description: 'Labels the ticket must carry, every one of them, in any case. Default none.' }),
    exclude: z.array(label).optional().meta({ description: 'Labels the ticket must not carry, any of them, in any case. Default none.' }),
    by: z.array(z.enum(ASSOCIATIONS)).min(1).optional().meta({ description: 'Who may have opened the ticket, as GitHub\'s `author_association` values. Default `OWNER`, `MEMBER` and `COLLABORATOR`. The repo\'s `trust.review` bounds every review.' }),
  }).default({}).meta({ description: 'The review\'s selector: the labels and authors a ticket must meet. Default every issue its default `by` lets in.' }),
  conclusions: z.strictObject({
    success: z.array(label).default([]).meta({ description: 'The labels a `success` adds: the ticket passes. Default none.' }),
    failure: z.array(label).default([]).meta({ description: 'The labels a `failure` adds: the ticket waits for an edit by whoever filed it. Default none.' }),
    neutral: z.array(label).default([]).meta({ description: 'The labels a `neutral` adds: the ticket waits for a person. Default none.' }),
  }).default({ success: [], failure: [], neutral: [] }).meta({ description: 'The labels each conclusion adds: `success`, `failure` and `neutral`, each a list, each none when unset. Each run adds its conclusion\'s labels and removes the ones the other two name, and touches no other label. Each label starts with the review\'s name, a colon and a space, such as `triage: build` for a review named `triage`, in any case, so a review never adds or removes a label a person uses. A label appears under one conclusion of one review. A review whose `by`, within `trust.review`, reaches beyond `trust.auto` names no ready label. No conclusion names a label a `byLabel` entry matches on, a label the review\'s own `when.labels` or `when.exclude` names, or `pickup.claim`.' }),
  prompt: z.union([z.string().trim().min(1), promptFile]).optional().meta({ description: 'The review\'s own prompt, after governor\'s fixed frame: the text, or { "file": "<path>" }. Default governor\'s own checklist.' }),
  byLabel: z.array(byLabelSchema).min(1).optional().meta({ description: 'Checks and labels per label, each entry matched by label. A ticket gets the review\'s prompt and then each matching entry\'s, in list order; one matching none gets the review\'s alone. For each conclusion, the labels come from the first matching entry that names it, and otherwise from `conclusions`.' }),
  ...runsOnField('the review\'s model run'),
});

/**
 * The `issueReviews` section: `enabled`, which turns the reviews off only
 * where it is `false`, and `reviews`, each review keyed by its name, read
 * into a list in key order, each with its name.
 */
const issueReviewsSchema = z.strictObject({
  enabled: z.boolean().optional().meta({ description: 'Whether governor runs the reviews. Default on: only `false` turns them off.' }),
  reviews: z.record(
    z.string().regex(HOOK_NAME, 'a review\'s name is lower-case letters, digits and hyphens: it goes into a marker that can never be migrated'),
    issueReviewSchema,
  ).optional()
    .meta({ description: 'The issue reviews, each keyed by its name: lower-case letters, digits and hyphens. The name goes into every comment and marker the review writes, so renaming a review starts its rounds afresh. Reviews run in the order of their keys. At least one when on.' }),
}).transform(({ enabled, reviews }) => ({
  ...(enabled === undefined ? {} : { enabled }),
  reviews: Object.entries(reviews ?? {}).map(([name, { runsOn, ...review }]) => ({ name, ...review, ...runSetting(runsOn ?? {}) })),
}));

/** A section whose feature has no settings but its prompts. */
const plainSection = (/** @type {string} */ name) => z.strictObject({
  enabled,
  // A dispatch by hand may name its own model (scripts/run-turn.mjs), which the summons section's does not replace.
  ...(RUN_STARTS[name] === undefined ? {} : runsOnField(RUN_STARTS[name], name === 'summons' ? { modelNote: ' A dispatch by hand that names its own model keeps it.' } : {})),
  ...promptFields(name),
});

/**
 * The `periodics` section: `enabled`, and `sessions`, each periodic keyed by
 * its name.
 */
const periodicsSchema = z.strictObject({
  enabled,
  sessions: z.record(periodicName, periodicSchema).optional().meta({ description: 'The recurring sessions governor starts on a day or hour limit, at a time a calendar limit names, or on a count of merges, issues opened or issues closed, each keyed by its name: one line, with no space at either end. Its session is named after it, and governor keys its record by it. At least one when on.' }),
});

/** The `hooks` section: `enabled`, and `sessions`, each hook keyed by its name. */
const hooksSchema = z.strictObject({
  enabled,
  sessions: z.record(z.string().regex(HOOK_NAME, 'a hook\'s name is lower-case letters, digits and hyphens, safe in a URL path'), hookSchema).optional()
    .meta({ description: 'The sessions an outside system starts with a signed request, each keyed by its name: lower-case letters, digits and hyphens. The name ends the hook\'s URL, and its session is named after it. Each may cap its fires with `perHour`. At least one when on.' }),
});

/**
 * The `signOff` section: `enabled`, its prompt, and `heldMessage`, whether
 * the sweep tells a session the first time it holds it from its sign-off
 * because an open PR names it (scripts/lib/session-signoff.mjs).
 */
const signOffSchema = z.strictObject({
  enabled,
  ...promptFields('signOff'),
  heldMessage: z.boolean().optional().meta({ description: 'Whether governor messages a session the first time the sweep holds it: its reply signed off, but an open PR\'s body names it, so it was not archived. A session governor started is told it stays open until governor asks it to sign off; any other, that it stays open while the PR is open. Governor sends this once per session. Default false: every hold is only logged.' }),
});

/**
 * The `sessionRules` section: `enabled`, and `file`, the file that carries
 * the rules' block for sessions a person starts (dispatch/session-rules.mjs).
 */
const sessionRulesSchema = z.strictObject({
  enabled,
  file: repoPath.optional().meta({ description: 'The file that carries governor\'s session rules block, a path from the repo\'s root, which the config check reads at a pull request\'s head, and governor\'s hourly fire on the default branch. Default `CLAUDE.md` at the root.' }),
});

/**
 * Each feature's section, its JSON Schema description the switch's
 * ({@link SWITCH_DESCRIPTIONS}).
 */
const sectionSchemas = {
  pickup: pickupSchema,
  summons: plainSection('summons'),
  prMessages: plainSection('prMessages'),
  subscribeMessages: z.strictObject({
    enabled,
    prompt: z.union([z.string(), promptFile]).optional()
      .meta({ description: 'Read by nothing. It worded a CI or deploy notice to a session a `governor:subscribe` line named, and governor no longer reads those lines or sends that notice. A file that sets it is still valid.' }),
  }).transform(({ enabled: on }) => (on === undefined ? {} : { enabled: on })),
  redScheduledRun: plainSection('redScheduledRun'),
  unblocked: plainSection('unblocked'),
  ciMessages: plainSection('ciMessages'),
  deployMessages: deployMessagesSchema,
  branchRunMessages: plainSection('branchRunMessages'),
  conflicts: plainSection('conflicts'),
  prReview: prReviewSchema,
  heartbeat: heartbeatSchema,
  periodics: periodicsSchema,
  hooks: hooksSchema,
  waits: waitsSchema,
  signOff: signOffSchema,
  sessionRules: sessionRulesSchema,
};

/**
 * The file as written, before it is read into the shape governor's code
 * takes ({@link toConfig}). Every top-level key but `$schema` and the
 * shared settings, `runsOn`, `trust` and `workflows`, is one feature's
 * section. A section turns its feature on unless it sets `"enabled":
 * false`, and a feature with no section is off. A section that is off
 * needs none of its required settings.
 */
const fileSchema = z.strictObject({
  $schema: z.string().optional().meta({ description: 'The URL of this file\'s JSON Schema, for an editor to describe and check each key. Governor ignores it. Use the schema at the commit the config check is pinned to, and bump both together.' }),
  runsOn: runsOnSchema(),
  trust: trustSchema.optional().meta({ description: '`{ "start": [ … ], "auto": [ … ], "task": [ … ], "relay": [ … ], "review": [ … ] }`: whose GitHub text governor acts on, by `author_association`, and each bot by its login, which ends in `[bot]`. Governor\'s own App passes every list and is never listed. `start` is who may set work going, by readying a ticket or writing a summons, default `OWNER`, `MEMBER` and `COLLABORATOR`, which a repo may narrow and never widen. `auto` is whose issues and PRs governor sets going by itself, default `OWNER`, `MEMBER` and `COLLABORATOR`. `task` is whose issue or PR may become work when a person readies it or summons a session on it, default the same three. `relay` is whose text may reach a running session, default the same three, so a bot\'s text reaches a session only where the file names that bot. `review` is whose pull requests the PR review reads, default the three.' }),
  workflows: workflowsSchema.optional().meta({ description: 'What the repo\'s workflows are to governor: `ci`.' }),
  ...Object.fromEntries(Object.entries(sectionSchemas).map(([name, schema]) => [name, schema.optional().meta({ description: /** @type {string} */ (SWITCH_DESCRIPTIONS[name]) })])),
  issueReviews: issueReviewsSchema.optional()
    .meta({ description: 'The issue reviews: `reviews`, each keyed by its name, with its selector `when`, the labels each of its `conclusions` adds, and optionally its own `prompt` and checks and labels per label (`byLabel`), and `enabled`. Each comments on a ticket it selects whether it passes, waits for an edit, or waits for a person, and applies that conclusion\'s labels. Governor runs them where the file has this section, unless `enabled` is `false`. Pickup meets a review only through its labels: list a review\'s `success` label in `pickup.ready` where a ticket should wait for the review to pass it, its `neutral` labels in `pickup.exclude`, and the claim label in its `when.exclude`.' }),
})
  // Each section that is on has its required settings. Pickup's labels
  // serve every feature in LABEL_READERS, so one of them on needs them too.
  .superRefine((file, ctx) => {
    const raw = /** @type {Record<string, any>} */ (file);
    const on = (/** @type {string} */ name) => sectionOn(raw, name);
    const readers = LABEL_READERS.filter(on);
    if (raw.pickup === undefined && readers.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['pickup'], message: `${readers.join(', ')} ${readers.length === 1 ? 'is' : 'are'} on and read${readers.length === 1 ? 's' : ''} pickup's labels, so the file needs a pickup section with ready and claim. It may set "enabled": false to keep pickup off` });
    } else if (on('pickup') || readers.length > 0) {
      const why = on('pickup') ? 'pickup is on' : `${readers.join(', ')} ${readers.length === 1 ? 'is' : 'are'} on and read${readers.length === 1 ? 's' : ''} pickup's labels`;
      for (const key of ['ready', 'claim']) {
        if (raw.pickup[key] === undefined) ctx.addIssue({ code: 'custom', path: ['pickup', key], message: `${why}, so the pickup section needs ${key}` });
      }
    }
    const { pickup } = raw;
    // Labels match in any case, as GitHub and `labelRow` match them.
    const ready = new Set((pickup?.ready ?? []).map((/** @type {string} */ l) => l.toLowerCase()));
    const isReady = (/** @type {string} */ l) => ready.has(l.toLowerCase());
    if (pickup?.ready !== undefined && pickup.claim !== undefined && isReady(pickup.claim)) ctx.addIssue({ code: 'custom', path: ['pickup'], message: 'the claim label cannot be a ready label' });
    if (pickup !== undefined && !(pickup.claimRemoves ?? []).every(isReady)) ctx.addIssue({ code: 'custom', path: ['pickup'], message: 'claimRemoves names only ready labels' });
    // A ready ticket carries every ready label, so excluding one would
    // keep every ticket out.
    if (pickup !== undefined && (pickup.exclude ?? []).some(isReady)) ctx.addIssue({ code: 'custom', path: ['pickup'], message: 'exclude cannot name a ready label' });
    // An entry chooses only the session: its label never readies, claims
    // or excludes a ticket.
    const kept = new Set([...(pickup?.ready ?? []), pickup?.claim ?? '', ...(pickup?.exclude ?? ['type: prd'])].map((/** @type {string} */ l) => l.toLowerCase()));
    for (const [i, entry] of (pickup?.byLabel ?? []).entries()) {
      const named = entry.labels.filter((/** @type {string} */ l) => kept.has(l.toLowerCase()));
      if (named.length > 0) ctx.addIssue({ code: 'custom', path: ['pickup', 'byLabel', i, 'labels'], message: `names ${named.map((/** @type {string} */ l) => `"${l}"`).join(', ')}, a ready, claim or excluded label: an entry only chooses what a ready ticket's session runs on. Give it a label pickup does not read` });
    }
    // The hourly fire takes the wait label off at the date: a ready label
    // there would unready the ticket, and the claim label would free a
    // ticket a session is building.
    const waitLabel = raw.waits?.label;
    if (typeof waitLabel === 'string' && (isReady(waitLabel) || waitLabel.toLowerCase() === String(pickup?.claim ?? '').toLowerCase())) {
      ctx.addIssue({ code: 'custom', path: ['waits', 'label'], message: 'the wait label cannot be a ready label or the claim label' });
    }
    if (on('prReview') && raw.prReview.prompt === undefined) ctx.addIssue({ code: 'custom', path: ['prReview', 'prompt'], message: 'prReview is on, so its section needs a prompt' });
    if (on('heartbeat') && raw.heartbeat.issue === undefined) ctx.addIssue({ code: 'custom', path: ['heartbeat', 'issue'], message: 'heartbeat is on, so its section needs the issue it records on' });
    if (on('periodics') && Object.keys(raw.periodics.sessions ?? {}).length === 0) ctx.addIssue({ code: 'custom', path: ['periodics', 'sessions'], message: 'periodics is on, so its section lists at least one periodic' });
    if (on('issueReviews') && Object.keys(raw.issueReviews.reviews ?? {}).length === 0) ctx.addIssue({ code: 'custom', path: ['issueReviews', 'reviews'], message: 'issueReviews is on, so its section lists at least one issue review' });
    if (on('hooks') && Object.keys(raw.hooks.sessions ?? {}).length === 0) ctx.addIssue({ code: 'custom', path: ['hooks', 'sessions'], message: 'hooks is on, so its section lists at least one hook' });
  });

/**
 * A limit's number, from either form.
 *
 * @param {number | { count: number }} limit
 */
const countOf = (limit) => (typeof limit === 'number' ? limit : limit.count);

/**
 * A periodic as the file holds it, read into the shape the features take:
 * its time limit as `days` or `hours`, its calendar limit as `monthDay`,
 * `weekDay` and `dayHour`, and its other limits as `counts`,
 * each a number whichever form the file gives it.
 *
 * @param {string} name
 * @param {Record<string, any>} entry
 */
const periodicOf = (name, { when, runsOn, ...rest }) => {
  /** @type {Partial<Record<import('./webhook/fire.mjs').Count, number>>} */
  const counts = {};
  /** @type {Partial<Record<import('./webhook/fire.mjs').Count, Record<string, string[]>>>} */
  const filters = {};
  for (const kind of measureNames()) {
    const limit = when[kind];
    if (limit === undefined) continue;
    counts[kind] = countOf(limit);
    const set = typeof limit === 'number' ? [] : filtersOf(kind).flatMap(([key]) => (limit[key] === undefined ? [] : [[key, limit[key]]]));
    if (set.length > 0) filters[kind] = Object.fromEntries(set);
  }
  const periodic = /** @type {Omit<Periodic, 'prompt'> & { prompt: string | PromptFile }} */ ({ name, ...rest, ...runSetting(runsOn ?? {}) });
  for (const key of TIME_LIMITS) if (when[key] !== undefined) periodic[key] = countOf(when[key]);
  for (const key of /** @type {Array<keyof typeof CALENDAR_LIMITS>} */ (Object.keys(CALENDAR_LIMITS))) if (when[key] !== undefined) periodic[key] = when[key];
  if (Object.keys(counts).length > 0) periodic.counts = counts;
  if (Object.keys(filters).length > 0) periodic.filters = filters;
  return periodic;
};

/**
 * The file as written, read into the shape governor's code takes: each
 * switch in `features`, pickup's labels in `labels`, every prompt in
 * `prompts` keyed by its message kind, the deploy targets and tags in
 * `workflows`, the PR review's prompt as `review.checklist`, the
 * periodics and hooks as lists, each entry with its name and its own
 * `runsOn` keys beside its other settings, the file's `runsOn.environment`
 * as `environment`, and the file's `runsOn` model and effort with each
 * section's own in `runs`.
 *
 * @param {Record<string, any>} file The file as {@link fileSchema} reads it.
 * @returns {FileConfig}
 */
const toConfig = (file) => {
  const on = (/** @type {string} */ name) => sectionOn(file, name);
  /** @type {Record<string, boolean>} */
  const features = Object.fromEntries(GENERIC_SWITCHES.map((name) => [name, name === 'deployedLabels' ? on('deployMessages') && file.deployMessages?.deployedLabels === true : on(name)]));
  /** @type {Record<string, string | PromptFile>} */
  const prompts = {};
  for (const [section, place] of Object.entries(SECTION_PROMPTS)) {
    const held = file[section];
    if (held === undefined) continue;
    if ('prompt' in place) {
      if (held.prompt !== undefined) prompts[place.prompt] = held.prompt;
    } else {
      for (const [key, kind] of Object.entries(place.prompts)) if (held.prompts?.[key] !== undefined) prompts[kind] = held.prompts[key];
    }
  }
  const { pickup, deployMessages, prReview, heartbeat, waits, periodics, hooks, issueReviews, signOff, sessionRules } = file;
  // With no ready or claim label, no feature that reads the labels is on
  // (fileSchema), so these are never read but to list no ready label.
  const labels = pickup?.ready !== undefined && pickup.claim !== undefined
    ? { ready: pickup.ready, claim: pickup.claim, claimRemoves: pickup.claimRemoves, exclude: pickup.exclude }
    : { ready: [], claim: '', claimRemoves: [], exclude: ['type: prd'] };
  /** @type {FileConfig} */
  const config = {
    environment: file.runsOn.environment,
    labels,
    features,
    prompts,
    workflows: { ...(file.workflows?.ci === undefined ? {} : { ci: file.workflows.ci }), triage: deployMessages?.triage ?? [], tags: deployMessages?.tags ?? {} },
    periodics: Object.entries(periodics?.sessions ?? {}).map(([name, p]) => periodicOf(name, p)),
    hooks: Object.entries(hooks?.sessions ?? {}).map(([name, { runsOn, ...h }]) => ({ name, ...h, ...runSetting(runsOn ?? {}) })),
  };
  if (prReview?.prompt !== undefined) {
    const { enabled: _on, prompt: checklist, runsOn: _runsOn, ...lists } = prReview;
    config.review = { ...lists, checklist };
  }
  if (heartbeat?.issue !== undefined) config.heartbeat = { issue: heartbeat.issue };
  if (waits?.label !== undefined) config.waits = { label: waits.label };
  if (pickup?.sweepHours !== undefined || pickup?.byLabel !== undefined) {
    config.pickup = {
      ...(pickup.sweepHours === undefined ? {} : { sweepHours: pickup.sweepHours }),
      ...(pickup.byLabel === undefined ? {} : { byLabel: pickup.byLabel.map((/** @type {{ labels: string[], runsOn: Record<string, string | undefined> }} */ { labels: on, runsOn }) => ({ labels: on, ...runSetting(runsOn), ...(runsOn.environment === undefined ? {} : { environment: runsOn.environment }) })) }),
    };
  }
  if (signOff?.heldMessage === true) config.signOff = { heldMessage: true };
  if (sessionRules?.file !== undefined) config.sessionRules = { file: sessionRules.file };
  if (file.trust !== undefined) config.trust = file.trust;
  if (issueReviews !== undefined) config.issueReviews = issueReviews;
  // The file's own `runsOn` model and effort, and each section's, whether
  // or not the section is on: a setting, not the switch.
  /** @type {Record<string, RunSetting>} */
  const sections = {};
  for (const name of RUN_SECTIONS) {
    const own = runSetting(file[name]?.runsOn ?? {});
    if (Object.keys(own).length > 0) sections[name] = own;
  }
  const whole = runSetting(file.runsOn);
  if (Object.keys(whole).length > 0 || Object.keys(sections).length > 0) config.runs = { ...whole, sections };
  // `$schema` is for the editor: governor drops it unread.
  return config;
};

/**
 * The file's schema. It is the same in every repo: no switch is any one
 * repo's. Each key's description is what the exported JSON Schema shows on
 * hover, and docs/config-reference.md, generated from it, says the same
 * (test/config-schema.test.ts). `$schema` names that JSON Schema for an
 * editor, and {@link readConfig} drops it unread; any other unknown key, and
 * `$schema` below the top, is a fault. A file in the layout before #525,
 * with `labels`, `features`, `prompts` or `review`, fails on the first key
 * it does not know.
 */
export const configSchema = fileSchema.transform(toConfig)
  // A conclusion's labels, in the review's `conclusions` and in each of its
  // `byLabel` entries: each under one conclusion of one review, so no run
  // removes a label another conclusion or review just added; none that a
  // `byLabel` entry matches on, so no run changes the entries a ticket
  // matches; and none
  // that readies a ticket on a review governor runs for an author outside
  // trust.auto: a stranger's text would set work going by itself. The
  // authors a review runs for are its `by` narrowed by trust.review, since
  // it reads no other ticket. None that the review's own `when` selects
  // on: a failure label it excludes stops it reading the filer's fix. And
  // never the claim label, which would come off a ticket being built.
  // Each starts with the review's name, a colon and a space, so a run never adds or
  // removes a label a person also uses, such as a mode: human hold.
  .superRefine((c, ctx) => {
    /** @type {Map<string, string>} Each label, lower-cased as GitHub matches it, and the review that names it. */
    const owner = new Map();
    const auto = autoOf(c);
    const review = reviewOf(c);
    const claimKey = c.labels.claim.toLowerCase();
    const readyKeys = new Set(c.labels.ready.map((l) => l.toLowerCase()));
    /** The wait label, lower-cased, or null: no conclusion may name it, since the hourly fire cannot tell its own add from a review's. */
    const waitKey = c.waits?.label.toLowerCase() ?? null;
    /** Whether the wait label's clash with a conclusion is reported: once is enough, however many places name it. */
    let waitClash = false;
    // A shipping job adds `deployed: <target>`, its target read from a job
    // name, so the wait label may not start with the prefix at all.
    if (waitKey !== null && waitKey.startsWith(LABEL_PREFIX)) ctx.addIssue({ code: 'custom', path: ['waits', 'label'], message: `waits.label "${c.waits?.label}" starts with "${LABEL_PREFIX}", the prefix of the label a shipping job adds to the tickets it shipped: the hourly fire takes the wait label off a ticket with no line where governor added it last, so it would take off the deployed label too. Give the wait label a name no other governor feature writes` });
    /** @type {Map<string, string>} Each label a `byLabel` entry matches on, lower-cased, and the review whose entry names it. */
    const typeKeys = new Map();
    // A section the schema refused reaches here unread: its reviews are
    // still the file's object, and its faults are already reported.
    const listed = Array.isArray(c.issueReviews?.reviews) ? c.issueReviews.reviews : [];
    for (const { name, byLabel } of listed) {
      for (const entry of byLabel ?? []) for (const l of entry.labels) if (!typeKeys.has(l.toLowerCase())) typeKeys.set(l.toLowerCase(), name);
    }
    for (const { name, when, conclusions, byLabel } of listed) {
      /** @type {Array<{ path: Array<string | number>, sets: Partial<Record<string, string[]>> }>} The default's labels, then each entry's. */
      const places = [
        { path: ['issueReviews', 'reviews', name, 'conclusions'], sets: conclusions },
        ...(byLabel ?? []).map((entry, j) => ({ path: ['issueReviews', 'reviews', name, 'byLabel', j, 'conclusions'], sets: entry.conclusions ?? {} })),
      ];
      /** Every conclusion label starts with this, in any case. Names are lower-case, so one review's prefix is never another's. */
      const prefix = `${name}: `;
      /** @type {Map<string, string>} Each label, lower-cased as GitHub matches it, and the conclusion of this review that names it. */
      const under = new Map();
      /** @type {Map<string, Array<string | number>>} Each ready label this review names, as written, and where it is first named. */
      const ready = new Map();
      /** @type {Map<string, string>} Each label the review's `when` names, lower-cased, and the key that names it. */
      const selects = new Map();
      for (const l of when.exclude ?? []) selects.set(l.toLowerCase(), 'when.exclude');
      for (const l of when.labels ?? []) selects.set(l.toLowerCase(), 'when.labels');
      for (const { path: at, sets } of places) {
        for (const conclusion of CONCLUSION_NAMES) {
          for (const l of sets[conclusion] ?? []) {
            const path = [...at, conclusion];
            const key = l.toLowerCase();
            if (!key.startsWith(prefix)) ctx.addIssue({ code: 'custom', path, message: `the ${name} review names "${l}" under ${conclusion}, which does not start with "${prefix}": a review adds and removes only labels of its own, so it never changes a label a person steers work with. Give the conclusion a label starting "${prefix}"` });
            const first = under.get(key);
            if (first !== undefined && first !== conclusion) ctx.addIssue({ code: 'custom', path, message: `the ${name} review names "${l}" under both ${first} and ${conclusion}: each run would add it and take it off. Name it under one conclusion` });
            else if (first === undefined) under.set(key, conclusion);
            const other = owner.get(key);
            if (other !== undefined && other !== name) ctx.addIssue({ code: 'custom', path, message: `the ${other} and ${name} reviews both name "${l}" in their conclusions: one review's run would take off a label the other added. Give each review labels of its own` });
            else if (other === undefined) owner.set(key, name);
            const typed = typeKeys.get(key);
            if (typed !== undefined) ctx.addIssue({ code: 'custom', path, message: `the ${name} review names "${l}" under ${conclusion}, and a byLabel entry of the ${typed} review matches on it: applying it would change which entries the ticket matches. Give the conclusion a label no byLabel entry matches on` });
            // The claim label belongs in when.exclude, so the claim fault stands alone.
            const selector = selects.get(key);
            if (key === claimKey) ctx.addIssue({ code: 'custom', path, message: `the ${name} review names "${l}" under ${conclusion}, and it is pickup.claim: a run would add or take the claim off a ticket. Give the conclusion a label of its own` });
            else if (selector !== undefined) ctx.addIssue({ code: 'custom', path, message: `the ${name} review names "${l}" under ${conclusion}, and its own ${selector} names it too: applying it would change whether the review runs on the ticket again. Give the conclusion a label the review does not select on` });
            if (readyKeys.has(key) && !ready.has(l)) ready.set(l, at);
            if (key === waitKey && !waitClash) {
              waitClash = true;
              ctx.addIssue({ code: 'custom', path: ['waits', 'label'], message: `waits.label "${c.waits?.label}" is the label the ${name} review adds under ${conclusion}: the hourly fire takes the wait label off a ticket with no line where governor added it last, so it would take off the review's label too. Give the wait label a name no other governor feature writes` });
            }
          }
        }
      }
      const beyond = (when.by ?? ISSUE_REVIEW_BY).filter((a) => review.includes(a) && !auto.includes(a));
      if (beyond.length === 0) continue;
      for (const [l, path] of ready) {
        ctx.addIssue({ code: 'custom', path, message: `the ${name} review names the ready label "${l}", and its by, within trust.review, lets in ${beyond.join(', ')}, which trust.auto does not: a ticket from them could be readied with no person choosing it. Narrow the review's by to trust.auto, or give it labels that ready nothing` });
      }
    }
  })
  // The chain auto ⊆ task ⊆ relay ⊆ review, for each two lists the file sets, a bot's login
  // left aside. A list
  // the file leaves unset is narrowed instead (dispatch/trust.mjs).
  .superRefine((c, ctx) => {
    const auto = c.trust?.auto;
    const task = c.trust?.task;
    const relay = c.trust?.relay;
    /** @param {readonly string[] | undefined} inner @param {readonly string[] | undefined} outer */
    const outside = (inner, outer) => (inner === undefined || outer === undefined ? [] : inner.filter((a) => !BOT_LOGIN.test(a) && !outer.includes(a)));
    const autoTask = outside(auto, task);
    if (autoTask.length > 0) ctx.addIssue({ code: 'custom', path: ['trust', 'auto'], message: `names ${autoTask.join(', ')}, which trust.task does not: governor would set going by itself a ticket pickup may not start. Narrow trust.auto, or widen trust.task` });
    const autoRelay = outside(auto, relay);
    if (autoRelay.length > 0) ctx.addIssue({ code: 'custom', path: ['trust', 'auto'], message: `names ${autoRelay.join(', ')}, which trust.relay does not: governor would set work going on a ticket whose comments could not reach its session. Narrow trust.auto, or widen trust.relay` });
    const taskRelay = outside(task, relay);
    if (taskRelay.length > 0) ctx.addIssue({ code: 'custom', path: ['trust', 'task'], message: `names ${taskRelay.join(', ')}, which trust.relay does not: pickup would start a ticket whose author's comments could not reach its session. Narrow trust.task, or widen trust.relay` });
    const review = c.trust?.review;
    const relayReview = outside(relay, review);
    if (relayReview.length > 0) ctx.addIssue({ code: 'custom', path: ['trust', 'relay'], message: `names ${relayReview.join(', ')}, which trust.review does not: their comments would reach a session whose pull request the PR review may not read. Narrow trust.relay, or widen trust.review` });
    const taskReview = outside(task, review);
    if (taskReview.length > 0) ctx.addIssue({ code: 'custom', path: ['trust', 'task'], message: `names ${taskReview.join(', ')}, which trust.review does not: pickup would start work whose pull request the PR review may not read. Narrow trust.task, or widen trust.review` });
    const autoReview = outside(auto, review);
    if (autoReview.length > 0) ctx.addIssue({ code: 'custom', path: ['trust', 'auto'], message: `names ${autoReview.join(', ')}, which trust.review does not: governor would set work going whose pull request the PR review may not read. Narrow trust.auto, or widen trust.review` });
  });


/**
 * @typedef {{ ci?: string, triage: string[], tags: Record<string, string> }} Workflows
 *   `ci`: the CI workflow's file; without it, no run is CI. `triage`: the
 *   targets whose failure gets one fresh session. `tags`: each target's tag.
 * @typedef {{ labels: string[], unless: string[] }} TicketRule
 * @typedef {{ glob: string, reason: string, unless: string[] }} HumanOnly
 * @typedef {string | { name: string, app: string }} RequiredCheck A required check: a name any App or status may post, or a name and the slug of the App that must post it.
 * @typedef {{
 *   checklist: string,
 *   humanOnly: HumanOnly[],
 *   tickets: { require: TicketRule[], forbid: TicketRule[] },
 *   quote: string[],
 *   decides: string[],
 *   requireChecks: RequiredCheck[],
 *   waitForCi: boolean,
 *   merge: boolean,
 * }} Review The PR review's settings, its checklist read.
 * @typedef {{ file: string }} PromptFile
 * @typedef {{ issue: number }} Heartbeat
 * @typedef {{ labels: string[], environment?: string, bridge?: true } & RunSetting} PickupRoute One `byLabel` entry of pickup: its labels, and the keys its `runsOn` names. `bridge` is set by the repo's read (dispatch/repos.mjs), never by the file, where the login's environment list gives the entry's environment `kind: bridge`.
 * @typedef {{ labels: string[], path: string }} DroppedRoute A `byLabel` entry whose environment did not resolve this turn: its labels, and the file's path to its environment. Set by the repo's read (dispatch/repos.mjs), never by the file.
 * @typedef {{ sweepHours?: number, byLabel?: PickupRoute[], dropped?: DroppedRoute[] }} Pickup
 * @typedef {{ start?: string[], auto?: string[], task?: string[], relay?: string[], review?: string[] }} Trust
 * @typedef {{ model?: string, effort?: string }} RunSetting The model and effort one place sets, each only where it sets one.
 * @typedef {{ model: string, effort?: string }} Run The model a session or a review's run uses, and its effort where one is set.
 * @typedef {RunSetting & { sections: Record<string, RunSetting> }} Runs The file's own `model` and `effort`, and each section's.
 * @typedef {{ name: string, prompt: string, days?: number, hours?: number, monthDay?: number, weekDay?: number, dayHour?: number, counts?: Partial<Record<import('./webhook/fire.mjs').Count, number>>, filters?: Partial<Record<import('./webhook/fire.mjs').Count, Record<string, string[]>>>, gapHours?: number, connectors?: string[] } & RunSetting} Periodic
 *   A recurring session, its prompt read: its file's `when` read into its
 *   time limit, at most one of `days` and `hours` (the schema refuses
 *   both), or its calendar limit, `dayHour`, or one of `monthDay` and
 *   `weekDay`, alone or with `dayHour` (never beside a time limit), and its counts; at least one of them all. `filters`: what a
 *   count's object form set beside `count`, only for a count that set one.
 * @typedef {{ name: string, prompt: string, keyVersion: number, perHour?: number } & RunSetting} Hook A hook an outside system fires, its prompt read.
 * @typedef {{ success: string[], failure: string[], neutral: string[] }} Conclusions The labels each conclusion of an issue review adds.
 * @typedef {{ labels: string[], prompt?: string, conclusions?: Partial<Conclusions> }} ByLabel One `byLabel` entry of an issue review, its prompt read.
 * @typedef {{ name: string, when: { labels?: string[], exclude?: string[], by?: string[] }, conclusions: Conclusions, prompt?: string, byLabel?: ByLabel[] } & RunSetting} IssueReview
 *   One issue review, its name, its selector, its conclusions' labels, and
 *   its prompts read.
 * @typedef {{ enabled?: boolean, reviews: IssueReview[] }} IssueReviews
 *   The `issueReviews` section: `enabled` as the file sets it, and each
 *   review, in the order of the file's keys.
 * @typedef {{ environment: string, labels: { ready: string[], claim: string, claimRemoves: string[], exclude: string[] }, features: Record<string, boolean | undefined>, prompts: Record<string, string | undefined>, workflows: Workflows, review?: Review, heartbeat?: Heartbeat, waits?: { label: string }, pickup?: Pickup, trust?: Trust, signOff?: { heldMessage: true }, sessionRules?: { file: string }, runs?: Runs, periodics: Periodic[], hooks: Hook[], issueReviews?: IssueReviews }} RepoConfig
 *   `labels.ready`: every label a ready ticket carries. `labels.claim`: the
 *   label the dispatcher claims a ticket with. `labels.claimRemoves`: the
 *   ready labels the claim takes off, and a failed launch puts back.
 *   `labels.exclude`: the labels that keep a ticket out; `type: prd`
 *   when the file names none.
 *   `prompts`: the repo's instruction for each message kind it replaces.
 *   `workflows`: what the repo's workflows are to the dispatcher.
 *   `review`: the PR review's settings, where the file's `prReview`
 *   section has a prompt, which is `checklist` here.
 *   `heartbeat`: the issue governor's heartbeat goes into.
 *   `waits`: the label the hourly fire takes off a ticket whose date has
 *   passed, where the file names one.
 *   `pickup`: pickup's sweep interval, where the file sets it.
 *   `trust`: whose GitHub text governor acts on, where the file sets it.
 *   `signOff`: where the file sets `heldMessage`, the sweep tells a
 *   session the first time it holds it from its sign-off.
 *   `sessionRules`: where the file sets `file`, the file that carries the
 *   session rules' block in place of `CLAUDE.md`.
 *   `runs`: the file's `runsOn` model and effort and each section's own,
 *   where the file sets any ({@link runOf}).
 *   `periodics`: the recurring sessions the schedule fire starts.
 *   `hooks`: the hooks an outside system fires.
 *   `issueReviews`: the issue reviews section, where the file has one.
 * @typedef {Omit<IssueReview, 'prompt' | 'byLabel'> & { prompt?: string | PromptFile, byLabel?: Array<Omit<ByLabel, 'prompt'> & { prompt?: string | PromptFile }> }} FileIssueReview
 *   An issue review as the file holds it, before its prompt files are read.
 * @typedef {Omit<RepoConfig, 'prompts' | 'review' | 'periodics' | 'hooks' | 'issueReviews'> & { prompts: Record<string, string | PromptFile | undefined>, review?: Omit<Review, 'checklist'> & { checklist: string | PromptFile }, periodics: Array<Omit<Periodic, 'prompt'> & { prompt: string | PromptFile }>, hooks: Array<Omit<Hook, 'prompt'> & { prompt: string | PromptFile }>, issueReviews?: { enabled?: boolean, reviews: FileIssueReview[] } }} FileConfig
 *   The file as read, before {@link resolveFiles} reads the prompt files it names.
 */

/**
 * A schema fault's message, with the reason a record's key was refused,
 * which zod keeps in the fault's own issues.
 *
 * @param {z.core.$ZodIssue} issue
 * @returns {string}
 */
const messageOf = (issue) => (issue.code === 'invalid_key' ? `${issue.message}: ${issue.issues.map((i) => i.message).join(', ')}` : issue.message);

/**
 * The objects whose keys are entries' names (`section.key`), where a name
 * written twice would lose the first entry, since JSON.parse keeps the last
 * of two equal keys without a word.
 */
const NAMED_ENTRIES = ['periodics.sessions', 'hooks.sessions', 'issueReviews.reviews'];

/**
 * The faults for every name written more than once in one of
 * {@link NAMED_ENTRIES}, each named once, read from text JSON.parse has
 * already accepted. A key is compared as JSON reads it, escapes undone.
 * Keys repeated anywhere else are left as JSON.parse reads them.
 *
 * @param {string} text
 * @returns {string[]}
 */
const repeatedNames = (text) => {
  /** @type {string[]} */
  const faults = [];
  let i = 0;
  const space = () => {
    while (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r') i += 1;
  };
  /** Steps past the string at `i`, a key or a value, without reading it. */
  const pastString = () => {
    i += 1;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i += 1;
  };
  /** @returns {string} */
  const string = () => {
    const start = i;
    pastString();
    return JSON.parse(text.slice(start, i));
  };
  /**
   * Steps past a value no named entry lies in. It counts brackets rather
   * than recursing, since JSON.parse accepts nesting deeper than the stack.
   */
  const skip = () => {
    space();
    if (text[i] === '"') {
      pastString();
      return;
    }
    if (text[i] !== '{' && text[i] !== '[') {
      while (i < text.length && !' \t\n\r,]}'.includes(text.charAt(i))) i += 1;
      return;
    }
    let depth = 0;
    do {
      const c = text[i];
      if (c === '"') {
        pastString();
        continue;
      }
      if (c === '{' || c === '[') depth += 1;
      else if (c === '}' || c === ']') depth -= 1;
      i += 1;
    } while (depth > 0);
  };
  /**
   * Reads the value at `i` where it is an object at depth two or less, the
   * only depths a named entry's key sits at, and skips it otherwise.
   *
   * @param {string[]} path the keys down to the value
   */
  const value = (path) => {
    space();
    if (text[i] !== '{') {
      skip();
      return;
    }
    i += 1;
    const at = path.length === 2 ? path.join('.') : null;
    const named = at !== null && NAMED_ENTRIES.includes(at);
    const seen = new Set();
    const told = new Set();
    space();
    if (text[i] === '}') {
      i += 1;
      return;
    }
    for (;;) {
      space();
      const key = string();
      if (named && seen.has(key) && !told.has(key)) {
        faults.push(`${at}: ${JSON.stringify(key)} is repeated, and the file must name each entry once`);
        told.add(key);
      }
      seen.add(key);
      space();
      i += 1; // the colon
      if (path.length < 2) value([...path, key]);
      else skip();
      space();
      if (text[i++] === '}') return;
    }
  };
  value([]);
  return faults;
};

/**
 * A config file's text, read: the config, or the fault that keeps the repo
 * unserved. The schema is every repo's, so the repo does not enter.
 *
 * @param {string} text
 * @returns {{ ok: true, config: FileConfig } | { ok: false, fault: string }}
 */
export const readConfig = (text) => {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, fault: `not JSON: ${/** @type {Error} */ (error).message}` };
  }
  const repeated = repeatedNames(text);
  if (repeated.length > 0) return { ok: false, fault: repeated.join('; ') };
  const result = configSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, fault: result.error.issues.map((i) => `${i.path.join('.') || '(file)'}: ${messageOf(i)}`).join('; ') };
  }
  return { ok: true, config: result.data };
};

/**
 * A prompt file's text without a skill's frontmatter, which is the CLI's
 * metadata and nothing the model is to follow: a repo may point its
 * checklist at the skill its sessions run by hand. The file may open with a
 * byte order mark and may have CRLF line endings.
 *
 * @param {string} text
 */
export const withoutFrontmatter = (text) => text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n)+/, '').trim();

/**
 * The config with every prompt file it names read, through `read` (a path's
 * text on the default branch, null when GitHub says it is not there; any
 * other failure throws, and is never a missing file). A file that is
 * missing or empty, or a prompt naming a fact its kind lacks, is the fault
 * that keeps the repo unserved, naming the key and the path.
 *
 * @param {FileConfig} config
 * @param {(path: string) => Promise<string | null>} read
 * @returns {Promise<{ ok: true, config: RepoConfig } | { ok: false, fault: string }>}
 */
export const resolveFiles = async (config, read) => {
  /** @type {Map<string, Promise<string | null>>} */
  const reads = new Map();
  /** @param {string} path */
  const once = (path) => {
    let text = reads.get(path);
    if (text === undefined) reads.set(path, text = read(path));
    return text;
  };
  /**
   * @param {string} key
   * @param {string | PromptFile} value
   * @returns {Promise<{ text: string } | { fault: string }>}
   */
  const textOf = async (key, value) => {
    if (typeof value === 'string') return { text: value };
    const text = await once(value.file);
    if (text === null) return { fault: `${key}: ${value.file} is not on the default branch` };
    const body = withoutFrontmatter(text);
    return body === '' ? { fault: `${key}: ${value.file} is empty` } : { text: body };
  };
  /** @type {Record<string, string | undefined>} */
  const prompts = {};
  /** @type {string[]} */
  const faults = [];
  const entries = Object.entries(config.prompts).filter(/** @returns {e is [string, string | PromptFile]} */ (e) => e[1] !== undefined);
  /**
   * A value that may be unset: unset reads as unset.
   *
   * @param {string} key
   * @param {string | PromptFile | undefined} value
   * @returns {Promise<{ text?: string } | { fault: string }>}
   */
  const optionalTextOf = async (key, value) => (value === undefined ? {} : textOf(key, value));
  const [texts, checklist, periodicTexts, hookTexts, issueTexts] = await Promise.all([
    Promise.all(entries.map(([kind, value]) => textOf(PROMPT_KEYS[kind] ?? kind, value))),
    config.review === undefined ? null : textOf('prReview.prompt', config.review.checklist),
    Promise.all(config.periodics.map((p) => textOf(`periodics.sessions.${p.name}.prompt`, p.prompt))),
    Promise.all(config.hooks.map((h) => textOf(`hooks.sessions.${h.name}.prompt`, h.prompt))),
    Promise.all((config.issueReviews?.reviews ?? []).map((r) => Promise.all([
      optionalTextOf(`issueReviews.reviews.${r.name}.prompt`, r.prompt),
      Promise.all((r.byLabel ?? []).map((t, i) => optionalTextOf(`issueReviews.reviews.${r.name}.byLabel.${i}.prompt`, t.prompt))),
    ]))),
  ]);
  entries.forEach(([kind], i) => {
    const got = /** @type {{ text: string } | { fault: string }} */ (texts[i]);
    if ('fault' in got) { faults.push(got.fault); return; }
    const fault = fillsFault(kind, got.text);
    if (fault === null) prompts[kind] = got.text;
    else faults.push(`${PROMPT_KEYS[kind] ?? kind}: ${fault}`);
  });
  if (checklist !== null && 'fault' in checklist) faults.push(checklist.fault);
  /** @type {Periodic[]} */
  const periodics = [];
  config.periodics.forEach((p, i) => {
    const got = /** @type {{ text: string } | { fault: string }} */ (periodicTexts[i]);
    if ('fault' in got) faults.push(got.fault);
    else periodics.push({ ...p, prompt: got.text });
  });
  /** @type {Hook[]} */
  const hooks = [];
  config.hooks.forEach((h, i) => {
    const got = /** @type {{ text: string } | { fault: string }} */ (hookTexts[i]);
    if ('fault' in got) faults.push(got.fault);
    else hooks.push({ ...h, prompt: got.text });
  });
  /** @type {IssueReview[]} */
  const issueReviews = [];
  (config.issueReviews?.reviews ?? []).forEach((r, i) => {
    const [base, entryTexts] = /** @type {[{ text?: string } | { fault: string }, Array<{ text?: string } | { fault: string }>]} */ (issueTexts[i]);
    /** @type {(got: { text?: string } | { fault: string }) => string | undefined} */
    const textIn = (got) => {
      if ('fault' in got) { faults.push(got.fault); return undefined; }
      return got.text;
    };
    const { prompt: _base, byLabel, ...kept } = r;
    const text = textIn(base);
    const entries = byLabel?.map((t, j) => {
      const { prompt: _entry, ...entry } = t;
      const entryText = textIn(/** @type {{ text?: string } | { fault: string }} */ (entryTexts[j]));
      return entryText === undefined ? entry : { ...entry, prompt: entryText };
    });
    issueReviews.push({ ...kept, ...(text === undefined ? {} : { prompt: text }), ...(entries === undefined ? {} : { byLabel: entries }) });
  });
  if (faults.length > 0) return { ok: false, fault: faults.join('; ') };
  const review = config.review === undefined || checklist === null || 'fault' in checklist ? undefined : { ...config.review, checklist: checklist.text };
  const { review: _file, issueReviews: _reviews, ...rest } = config;
  return { ok: true, config: { ...rest, prompts, periodics, hooks, ...(review === undefined ? {} : { review }), ...(config.issueReviews === undefined ? {} : { issueReviews: { ...config.issueReviews, reviews: issueReviews } }) } };
};

/** A cloud environment ID: anything else in `runsOn.environment` is a name. */
const ENVIRONMENT_ID = /^env_[A-Za-z0-9]+$/;

/** Whether a file's `runsOn.environment` names its environment rather than giving its ID. */
export const namesEnvironment = (/** @type {string} */ environment) => !ENVIRONMENT_ID.test(environment);

const environmentList = z.object({
  environments: z.array(z.object({ environment_id: z.string().regex(ENVIRONMENT_ID), name: z.string(), kind: z.string().optional() })),
});

/**
 * Whether the environment `id` is judged a Remote Control bridge: the
 * login's list gives it `kind: bridge`, or does not hold it at all. A
 * session-create whose ID is not in the list falls back to the list's
 * first entry (dispatch/environment-list.mjs), which may be a bridge, so
 * an unknown ID is never taken for a cloud one. A list not in the shape
 * {@link environmentFrom} reads throws: a failed read, never a cloud
 * environment.
 *
 * @param {string} id
 * @param {unknown} listed The environment list's answer, parsed.
 */
export const isBridge = (id, listed) => {
  const read = environmentList.safeParse(listed);
  if (!read.success) throw new Error(`the login's environment list is not in the shape the CLI reads: ${read.error.issues[0]?.message ?? ''}`);
  const held = read.data.environments.find((e) => e.environment_id === id);
  return held === undefined || held.kind === BRIDGE_KIND;
};

/**
 * A file's `runsOn.environment` as an ID: an ID as it is, a name as the ID of the
 * one environment in the login's list (`GET /v1/environment_providers`,
 * which `/remote-env` lists) of that name. No match, or more than one, is
 * the fault that keeps the repo unserved. A list not in that shape throws:
 * a failed read, never no match.
 *
 * @param {string} environment
 * @param {unknown} listed The environment list's answer, parsed.
 * @returns {{ id: string } | { fault: string }}
 */
export const environmentFrom = (environment, listed) => {
  if (!namesEnvironment(environment)) return { id: environment };
  const read = environmentList.safeParse(listed);
  if (!read.success) throw new Error(`the login's environment list is not in the shape the CLI reads: ${read.error.issues[0]?.message ?? ''}`);
  const matches = read.data.environments.filter((e) => e.name === environment);
  if (matches.length === 1) return { id: /** @type {{ environment_id: string }} */ (matches[0]).environment_id };
  return { fault: matches.length === 0 ? `no cloud environment is named "${environment}"` : `${matches.length} cloud environments are named "${environment}"` };
};

/**
 * Whether `config` turns `name` on: a switch in `features` where it is
 * `true`, which {@link toConfig} sets from the switch's section, and the
 * issue reviews where the file has their section and its `enabled` is not
 * `false`.
 *
 * @param {{ features: Record<string, boolean | undefined>, issueReviews?: { enabled?: boolean | undefined } | undefined }} config
 * @param {string} name
 */
export const turnsOn = (config, name) => (name === 'issueReviews'
  ? config.issueReviews !== undefined && config.issueReviews.enabled !== false
  : config.features[name] === true);

/**
 * What a start runs on where no file says: governor's built-in model, and
 * no effort, so the run takes that model's own default.
 *
 * @type {Readonly<Run>}
 */
export const BUILT_IN_RUN = Object.freeze({ model: DEFAULT_MODEL });

/**
 * The model and effort for what `section` starts: the entry's own, where
 * the section holds entries and one is given (a periodic, a hook, an issue
 * review), then the section's, then the file's. With no model set anywhere
 * it is governor's built-in one, and with no effort set anywhere there is
 * none, so the run takes its model's own default.
 *
 * @param {{ runs?: Runs | undefined }} config
 * @param {string} section
 * @param {RunSetting} [entry]
 * @returns {Run}
 */
export const runOf = (config, section, entry = {}) => {
  const own = config.runs?.sections[section] ?? {};
  const effort = entry.effort ?? own.effort ?? config.runs?.effort;
  return { model: entry.model ?? own.model ?? config.runs?.model ?? BUILT_IN_RUN.model, ...(effort === undefined ? {} : { effort }) };
};

/**
 * What a ready ticket's session runs on, from the labels on it that count
 * (`countedLabels`, dispatch/start.mjs): each of `model`, `effort` and
 * `environment` from the first of pickup's `byLabel` entries that matches
 * a label, in any case, and names it, then as {@link runOf} gives it for
 * pickup. `environment` is left out where no matching entry names one, so
 * the launcher starts the session in the repo's own.
 *
 * @param {{ runs?: Runs | undefined, pickup?: Pickup | undefined }} config
 * @param {readonly string[]} labels
 * @returns {Run & { environment?: string }}
 */
export const routedRunOf = (config, labels) => {
  const on = new Set(labels.map((l) => l.toLowerCase()));
  const matching = (config.pickup?.byLabel ?? []).filter((entry) => entry.labels.some((l) => on.has(l.toLowerCase())));
  /** @param {'model' | 'effort' | 'environment'} key */
  const first = (key) => matching.find((entry) => entry[key] !== undefined)?.[key];
  const model = first('model');
  const effort = first('effort');
  const environment = first('environment');
  return { ...runOf(config, 'pickup', { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) }), ...(environment === undefined ? {} : { environment }) };
};
