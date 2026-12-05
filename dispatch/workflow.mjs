/**
 * What a finished run on the default branch tells whom: the
 * workflow turn's plan.
 *
 * The receiver queues a `job` fire for every shipping job that succeeded on
 * the default branch, and a `workflow` fire for every run that failed
 * (dispatch/webhook/route.mjs); the turn plans messages here for
 * a red CI, for a shipping job (its name carries the label, `deployed:
 * <target>`, and its file `TICKET_LABEL_PATHS`) and for a red
 * run of a workflow whose jobs earn one, from what dispatch/coverage.mjs
 * read of the fire: the
 * merges it covers, the PRs its paths pick, and each PR's sessions, the one
 * its body's Claude Code footer names (the owner a remark on the PR
 * reaches). A PR whose body names none, or
 * whose named owner is archived, has the newest live session holding its
 * head branch as its owner (dispatch/deliveries.mjs). The turn
 * labels tickets from the same reading.
 *
 * - A red CI run (the repo's `workflows.ci`) is its merges' to
 *   fix only when the CI run before it on the default branch was green.
 *   One that failed after a failure was broken already, and its
 *   breaker was told. With one suspect, its session is asked for a fix on a
 *   new branch, with a fallback, so an archived session's fix is still
 *   started. With several, none is told: one fresh session gets the run and
 *   the suspects, finds the culprit and owns the fix, so one break is one
 *   session's. One suspect Dependabot raised has no session, and the review
 *   merged it with nobody watching: one fresh session owns its fix too.
 * - A shipping job tells each PR it shipped whose files the target's paths
 *   pick (every PR for `all`) that its change is on the target, naming the
 *   job; a red run tells them the deploy after its merge failed. No
 *   fallback: a gone session owes no
 *   check. Every success asks for sign-off (the turn's standing line),
 *   unless the session knows otherwise: one whose change another target a
 *   merge starts (`on.push` or `on.workflow_run`) has still to ship waits
 *   for it by the github-tooling rule, since it knows from its own diff
 *   what it changed. Sessions sign off before a target the repo's config
 *   triages (`workflows.triage`, a repo's prod, say), so a failed deploy to one
 *   tells none of its merges' sessions: one fresh
 *   session gets the run and every merge it shipped, and owns the fix. A
 *   failed release dispatched by hand tells nobody: whoever dispatched it
 *   is watching it.
 *
 * A session hears of a run once: one message naming every PR of its
 * in the run's range it wrote, and asking for one report, on the newest it wrote. One message is one
 * standing-line search, so a busy range does not spend the App's search
 * limit a PR at a time.
 *
 * A run covers every PR merged since its baseline (dispatch/coverage.mjs).
 * A reading that stopped short (a stale runs list, a cursor that cannot be
 * read, no baseline) tells nobody; the plan's `stale`
 * says when the turn logs it as its own event for an alarm to count.
 *
 * Each label's cursor under its workflow (dispatch/runs.mjs) is
 * the newest run whose news a turn planned: a green job's range, a red CI's
 * suspects. A refused turn leaves it. The plan names the cursor a
 * turn moves to (`advance`), which the turn writes after its sends.
 *
 * `planWorkflow` reads nothing but the branch lookups of the PRs it tells
 * and writes nothing; dispatch/turn.mjs sends what it plans.
 */

import { byMerge } from './coverage.mjs';
import { NO_WORKFLOWS, isCi } from './repo-config.mjs';
import { short } from './runs.mjs';
import { DEPENDABOT, FAILED, LABEL_PREFIX, deployedTarget, upTo } from './webhook/fire.mjs';
import { UNATTENDED } from './session-lines.mjs';
import { oneLine } from './webhook/wording.mjs';
import { sameSession } from './webhook/subscribe.mjs';
import { linkWords, listed, rolesOf, rolesText, titleLink } from './roles.mjs';
import { instruction } from './prompts.mjs';
import { relayOf } from './trust.mjs';
import { deployedComment } from './webhook/deployed-comment.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';

/**
 * @typedef {Record<string, string | undefined>} Prompts A served repo's config file's prompts (dispatch/prompts.mjs).
 * @typedef {import('./repo-config.mjs').Workflows} Workflows A served repo's config file's `workflows`.
 * @typedef {Workflows['tags']} Tags The tag each target's deploy moves.
 */

/**
 * @typedef {import('./webhook/fire.mjs').WorkflowFire} WorkflowFire
 * @typedef {import('./webhook/fire.mjs').JobFire} JobFire
 * @typedef {WorkflowFire & { job?: string }} RunView
 *   What the texts read of a fire: a workflow fire as it is, or a job fire
 *   as the green run it is of, with `job`, the job's page.
 * @typedef {import('../scripts/lib/github-app.mjs').PullRow} PullRow
 * @typedef {import('../scripts/lib/github-app.mjs').JobRow} JobRow
 * @typedef {import('../scripts/lib/github-app.mjs').RunRow} RunRow
 * @typedef {{
 *   run: (runId: number) => Promise<import('../scripts/lib/github-app.mjs').RunDetail>,
 *   pullsForCommit: (sha: string) => Promise<PullRow[]>,
 *   runJobs: (runId: number) => Promise<JobRow[]>,
 *   workflowRuns: (file: string, options: { page?: number }) => Promise<RunRow[]>,
 *   compareCommits: (base: string, head: string) => Promise<import('../scripts/lib/github-app.mjs').CommitRow[]>,
 *   fileAt: (path: string, ref: string) => Promise<string>,
 *   pullFiles: (n: number) => Promise<import('../scripts/lib/github-app.mjs').FileRow[]>,
 * }} WorkflowReader
 * @typedef {{ prs: number[], session: string, closing: boolean, text: string, fallback?: { prompt: string, sessionName: string, issue: number }, tickets?: number[], owns?: number[], about?: number[] }} Note
 *   `prs`: every PR the message is about, oldest merge first.
 *   `tickets`: the tickets it is told of as a role holder ({@link withTickets}),
 *   which the message is about too. `owns`: the PRs the session owns, where
 *   that is not every PR in `prs`. `about`: a
 *   ticket's other PRs the message names, outside `prs`, which keys what
 *   the session was told.
 * @typedef {import('./coverage.mjs').Range} Range
 * @typedef {import('./coverage.mjs').Coverage} Coverage
 * @typedef {{ newest: { id: number, created: string } | null }} Stale
 * @typedef {{ reason: string | null, notes: Note[], unnamed: Array<{ pr: number, reason: string }>, triage: { prompt: string, sessionName: string } | null, range: Range | null, stale: Stale | null, advance: import('./runs.mjs').Cursor | null }} Plan
 *   `advance`: the workflow's cursor once the turn has sent, when it planned this run's news.
 *   `deploy`: on a green deploy, what {@link withTickets} needs to tell a
 *   ticket's roles of it.
 * @typedef {Plan & { deploy?: Deploy }} TargetPlan
 * @typedef {{ run: RunView, target: string, end: string, tags: Tags }} Deploy
 */

/** A target without its article, for `<target> deploy`: `the dispatcher` is `dispatcher`. @param {string} target */
const bare = (target) => target.replace(/^the /, '');

/** @param {string} reason @param {Range | null} [range] @returns {Plan} */
const nobody = (reason, range = null) => ({ reason, notes: [], unnamed: [], triage: null, range, stale: null, advance: null });


/** @param {JobRow[]} failed */
export const jobList = (failed) =>
  (failed.length === 0 ? ['- none named; the run page says what stopped it'] : failed.map((j) => `- [${linkWords(j.name)}](${j.html_url})`));

/** @param {PullRow} pr */
const prLine = (pr) => titleLink(`#${pr.number}`, pr.title, pr.html_url);

/** A CI run's page and the commit it tested. @param {WorkflowFire} run */
const runLine = (run) => `[Run](${run.url}) at commit ${short(run.headSha)}`;


/**
 * @param {WorkflowFire} run
 * @param {PullRow} pr
 * @param {JobRow[]} failed
 * @param {Prompts} prompts
 */
const breakerText = (run, pr, failed, prompts) => [
  `${run.name} on ${run.branch} failed after your pull request merged, and the ${run.name} run before it was green: your merge is the likely cause.`,
  '',
  prLine(pr),
  runLine(run),
  'Failed jobs:',
  ...jobList(failed),
  '',
  instruction(prompts, 'ciBreaker', { pr: pr.number }),
].join('\n');

/**
 * The prompt for the one fresh session a red run with several suspects
 * gets: it finds the culprit among them and owns the fix.
 *
 * @param {WorkflowFire} run
 * @param {PullRow[]} suspects
 * @param {JobRow[]} failed
 * @param {Prompts} prompts
 */
const triageText = (run, suspects, failed, prompts) => [
  `${run.name} on ${run.branch} failed, and the ${run.name} run before it was green. The run tested ${suspects.length} merges; one of them is the likely cause. None of their sessions has been told: this fix is yours.`,
  '',
  runLine(run),
  'Failed jobs:',
  ...jobList(failed),
  'Merges it tested:',
  ...suspects.map((p) => `- ${prLine(p)}`),
  '',
  instruction(prompts, 'ciTriage'),
  UNATTENDED,
].join('\n');

/**
 * The prompt for the one fresh session a red run gets when its one suspect
 * is a Dependabot bump: no session wrote it to be asked.
 *
 * @param {WorkflowFire} run
 * @param {PullRow} pr
 * @param {JobRow[]} failed
 * @param {Prompts} prompts
 */
const bumpTriageText = (run, pr, failed, prompts) => [
  `${run.name} on ${run.branch} failed after a Dependabot bump merged, and the ${run.name} run before it was green: the bump is the likely cause. No session wrote it: this fix is yours.`,
  '',
  prLine(pr),
  runLine(run),
  'Failed jobs:',
  ...jobList(failed),
  '',
  instruction(prompts, 'ciBumpTriage', { pr: pr.number }),
  UNATTENDED,
].join('\n');

/**
 * Where a triaged target's merges were when their sessions signed off:
 * each tagged target no triage holds, and every other target a merge
 * deploys. Sessions sign off before any triaged target.
 *
 * @param {Workflows} workflows
 */
const shippedBefore = ({ triage, tags }) => [...Object.keys(tags).filter((t) => !triage.includes(t)), 'every other target a merge deploys'].join(' and ');

/**
 * The prompt for the one fresh session a failed deploy to a target the
 * repo triages gets: the sessions of the merges it shipped signed off once
 * each was on every other target a merge deploys.
 *
 * @param {WorkflowFire} run
 * @param {string} target
 * @param {string} end The commit the marked job built.
 * @param {Workflows} workflows
 * @param {PullRow[]} shipped
 * @param {JobRow[]} failed
 * @param {Prompts} prompts
 */
const prodTriageText = (run, target, end, workflows, shipped, failed, prompts) => [
  `${failedAt(run, target, end, workflows.tags)} It shipped ${shipped.length === 1 ? 'one merge' : `${shipped.length} merges`} since the last successful ${bare(target)} deploy. Their sessions signed off once their changes were on ${shippedBefore(workflows)}: this fix is yours.`,
  '',
  'Failed jobs:',
  ...jobList(failed),
  'Merges it shipped:',
  ...shipped.map((p) => `- ${prLine(p)}`),
  '',
  instruction(prompts, 'prodTriage'),
  UNATTENDED,
].join('\n');

/** @param {PullRow[]} prs The last merged. */
const newest = (prs) => /** @type {PullRow} */ (prs[prs.length - 1]);

/** @param {PullRow[]} prs */
const prList = (prs) => (prs.length === 1 ? [prLine(newest(prs))] : prs.map((p) => `- ${prLine(p)}`));

/** A name as code: a target, a label, a tag or a workflow. @param {string} name */
const code = (name) => `\`${name}\``;

/** A commit as a deploy's opening sentence names it. @param {string} sha */
const commit = (sha) => sha.slice(0, 7);

/**
 * The workflow a deploy's opening sentence names, linked to the job's page
 * where the fire was a job's, else the run's.
 *
 * @param {RunView} run
 */
const byWorkflow = (run) => `the [${linkWords(run.name)}](${run.job ?? run.url}) workflow`;

/**
 * How a green deploy's opening sentence ends: the tag the repo's config
 * names for the target and the commit it moved to, or the commit alone.
 *
 * @param {string} target
 * @param {string} sha
 * @param {Tags} tags
 */
const shippedAt = (target, sha, tags) => (Object.hasOwn(tags, target) ? `, which moved the ${code(String(tags[target]))} tag to ${commit(sha)}.` : ` at ${commit(sha)}.`);

/**
 * A green deploy's opening sentence: `who` (`Your change is`) deployed to the target by the workflow.
 *
 * @param {string} who
 * @param {RunView} run
 * @param {{ target: string, end: string, tags: Tags }} at
 */
const deployedTo = (who, run, { target, end, tags }) => `${who} deployed to ${code(target)} by ${byWorkflow(run)}${shippedAt(target, end, tags)}`;

/**
 * A red deploy's opening sentence, to every session it tells: the workflow
 * failed at the commit, so the target's tag did not move, or the commit
 * did not reach the target.
 *
 * @param {RunView} run
 * @param {string} target
 * @param {string} sha
 * @param {Tags} tags
 */
const failedAt = (run, target, sha, tags) => `The [${linkWords(run.name)}](${run.url}) workflow failed at ${commit(sha)}, ${Object.hasOwn(tags, target) ? `so the ${code(String(tags[target]))} tag did not move.` : `so it did not reach ${code(target)}.`}`;

/** Numbers as a sentence lists them: `#1`, `#1 and #2`, `#1, #2 and #3`. @param {number[]} ns */
const andList = (ns) => {
  const all = ns.map((n) => `#${n}`);
  return all.length === 1 ? String(all[0]) : `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
};

/**
 * A deploy's message to a session that wrote `own`, oldest merge first: one
 * report asked for, on the newest. A green one names the job that
 * published the change: the news is the job's, not a run's.
 *
 * @param {RunView} run
 * @param {{ target: string, end: string, tags: Tags }} at
 * @param {PullRow[]} own
 * @param {JobRow[]} failed
 * @param {Prompts} prompts
 */
const deployText = (run, { target, end, tags }, own, failed, prompts) => {
  const one = own.length === 1;
  const last = newest(own).number;
  if (run.conclusion === 'success') {
    return [
      deployedTo(one ? 'Your change is' : 'Your changes are', run, { target, end, tags }),
      '',
      ...prList(own),
      '',
      instruction(prompts, one ? 'deployGreen' : 'deployGreenMany', { pr: last, target: bare(target) }),
    ].join('\n');
  }
  return [
    failedAt(run, target, end, tags),
    '',
    ...prList(own),
    'Failed jobs:',
    ...jobList(failed),
    '',
    instruction(prompts, one ? 'deployRed' : 'deployRedMany', { pr: last }),
  ].join('\n');
};

/**
 * Who hears of `invocation`, and what: a shipping job that succeeded, a red
 * CI run, or a red run of a workflow whose jobs earn a label, read off what
 * it covers. A job fire is read as the green run it is of, with the job's
 * page; its attempt is not held against it, since a re-run's first attempt
 * never succeeded, and the cursor keeps a re-fire to once
 * (dispatch/coverage.mjs).
 *
 * @param {{ invocation: WorkflowFire | JobFire, coverage: Coverage, prompts?: Prompts, workflows?: Workflows }} args
 *   `prompts`: the repo's config file's, which replace each text's
 *   instruction. `workflows`: its CI, triage targets and tags.
 * @returns {Promise<TargetPlan>}
 */
export const planWorkflow = async ({ invocation, coverage, prompts = {}, workflows = NO_WORKFLOWS }) => {
  if (invocation.kind === 'job') {
    const { workflow, branch, runId, url, headSha, runAttempt } = invocation;
    return planTarget({ kind: 'workflow', name: workflow, branch, runId, url, conclusion: 'success', headSha, job: url, ...(runAttempt === undefined ? {} : { runAttempt }) }, coverage, prompts, workflows);
  }
  const run = invocation;
  const { name, runId, conclusion } = run;
  // A re-run completes the same run again; its first attempt told whom it
  // had to, and a second telling is a second session on one break.
  if ((run.runAttempt ?? 1) > 1) return nobody(`${name} run ${runId} attempt ${run.runAttempt}: its first attempt was told`);
  if (isCi(run, workflows)) {
    return conclusion === 'failure' ? planCi(run, coverage, prompts) : nobody(`${name} run ${runId} ended ${conclusion}: nothing to tell`);
  }
  if (conclusion !== 'failure') return nobody(`${name} run ${runId} ended ${conclusion}: ${conclusion === 'success' ? 'each shipping job in it is told on its own' : 'nothing to tell'}`);
  return planTarget(run, coverage, prompts, workflows);
};

/**
 * A reading that stopped short tells nobody: a stale list or an unread
 * cursor as its own event, the rest with the range it read, if any.
 *
 * @param {Coverage} coverage One whose `reason` is set.
 * @returns {Plan}
 */
const stoppedShort = ({ reason, stale, range }) => ({ ...nobody(String(reason), range), stale });

/**
 * A red CI run: its one suspect's session, or one fresh session for
 * several.
 *
 * @param {WorkflowFire} run
 * @param {Coverage} coverage
 * @param {Prompts} prompts
 * @returns {Promise<Plan>}
 */
const planCi = async (run, coverage, prompts) => {
  const { name, runId, headSha } = run;
  if (coverage.reason !== null) return stoppedShort(coverage);
  const { baseline, at: advance, range, shipped: pulls } = coverage;
  if (baseline === null) return nobody(`${name} run ${runId}: no baseline`);
  if (baseline.conclusion !== 'success') return { ...nobody(`${name} on ${run.branch} was already red before run ${runId} (${baseline.url}): its breaker was told`), advance };
  const failed = coverage.jobs.filter((j) => FAILED.has(String(j.conclusion)));
  if (pulls.length === 0) return { ...nobody(`${name} run ${runId}: no merged PR at ${short(headSha)}, so nobody to tell (a commit pushed to ${run.branch})`, range), advance };
  // Several suspects: telling each would set several sessions on one break.
  if (pulls.length > 1) {
    return {
      reason: null,
      notes: [],
      unnamed: [],
      triage: { prompt: triageText(run, pulls, failed, prompts), sessionName: upTo(oneLine(`${name} red ${short(headSha)}: ${pulls.length} merges`), 100) },
      range,
      stale: null,
      advance,
    };
  }
  const bump = /** @type {PullRow} */ (pulls[0]);
  if (bump.author === DEPENDABOT) {
    return {
      reason: null,
      notes: [],
      unnamed: [],
      triage: { prompt: bumpTriageText(run, bump, failed, prompts), sessionName: upTo(oneLine(`${name} red #${bump.number} ${bump.title}`), 100) },
      range,
      stale: null,
      advance,
    };
  }
  const { sessions, unnamed } = await coverage.sessions(pulls, 'ci');
  /** @type {Plan} */
  const plan = { reason: null, notes: [], unnamed, triage: null, range, stale: null, advance };
  // A red CI run tells only a run of one merge, so each session has the one PR.
  for (const { session, own } of sessions.values()) {
    const pr = newest(own);
    const text = breakerText(run, pr, failed, prompts);
    plan.notes.push({
      prs: own.map((p) => p.number),
      session,
      closing: false,
      text,
      fallback: {
        prompt: `${text}\nThe session that wrote PR #${pr.number} is gone; this fix is yours.\n${UNATTENDED}`,
        sessionName: upTo(oneLine(`${name} red #${pr.number} ${pr.title}`), 100),
        issue: pr.number,
      },
    });
  }
  return plan;
};

/**
 * A shipping job that succeeded, or a red run of a workflow whose jobs earn
 * a label: the sessions of the merges it shipped, or
 * failed to, that its paths pick.
 *
 * @param {RunView} run
 * @param {Coverage} coverage
 * @param {Prompts} prompts
 * @param {Workflows} workflows
 * @returns {Promise<TargetPlan>}
 */
const planTarget = async (run, coverage, prompts, workflows) => {
  const { triage, tags } = workflows;
  const { name, runId, conclusion, headSha } = run;
  if (coverage.reason !== null) return stoppedShort(coverage);
  const { label, declared, range, picked: pulls } = coverage;
  if (label === null || declared === null || range === null) return nobody(`${name} run ${runId}: no deploy target`);
  const target = label.slice(LABEL_PREFIX.length);
  const { end } = range;
  const failed = coverage.jobs.filter((j) => FAILED.has(String(j.conclusion)));
  // A green job's news is planned from here; a red run's merges are still
  // owed the next green job's.
  const advance = conclusion === 'success' ? coverage.at : null;
  if (coverage.shipped.length === 0) return { ...nobody(`${name} run ${runId}: no merged PR at ${short(end)}, so nobody to tell (a dispatch, or a commit pushed to ${run.branch})`, range), advance };
  if (pulls.length === 0) return { ...nobody(`${name} run ${runId}: no merge it covers changed a file ${coverage.workflow} picks for ${label}, so nobody to tell`, range), advance };
  if (triage.includes(target) && conclusion === 'failure') {
    const sorted = [...pulls].sort(byMerge);
    const deploy = bare(target);
    return {
      reason: null,
      notes: [],
      unnamed: [],
      triage: { prompt: prodTriageText(run, target, end, workflows, sorted, failed, prompts), sessionName: upTo(oneLine(`${deploy.charAt(0).toUpperCase()}${deploy.slice(1)} deploy red ${short(headSha)}: ${sorted.length} merge${sorted.length === 1 ? '' : 's'}`), 100) },
      range,
      stale: null,
      advance,
    };
  }

  const { sessions, unnamed } = await coverage.sessions(pulls, 'deploys');
  /** @type {TargetPlan} */
  const plan = { reason: null, notes: [], unnamed, triage: null, range, stale: null, advance, ...(conclusion === 'success' ? { deploy: { run, target, end, tags } } : {}) };
  for (const { session, own } of sessions.values()) {
    const prs = [...own].sort(byMerge);
    if (prs.length === 0) continue;
    plan.notes.push({
      prs: prs.map((p) => p.number),
      session,
      // Every success asks for sign-off, with its exceptions: a session whose
      // change another target still has to ship waits for it by the
      // github-tooling rule.
      closing: conclusion === 'success',
      text: deployText(run, { target, end, tags }, prs, failed, prompts),
    });
  }
  return plan;
};

/**
 * @typedef {{ ticket: number, title: string, url: string, repo: string, prs: number[], roles: import('./roles.mjs').TicketRoles }} ShippedTicket
 *   A ticket a green deploy commented on (`labelTickets`): its repo,
 *   the PRs it shipped that close it, and its roles
 *   as every path finds them (`rolesOf`, dispatch/roles.mjs).
 */

/**
 * One entry naming a ticket and the PRs that closed it, with the role
 * lines every path writes for the recipient (`holder`). A deploy calls on
 * no role's duty. `notice`: the message asks nothing else of the
 * recipient, which has no PR of its own in it.
 *
 * @param {ShippedTicket} ticket
 * @param {import('./roles.mjs').RoleHolder} holder
 * @param {boolean} notice
 */
const ticketLine = ({ ticket, title, url, repo, prs, roles }, holder, notice) => [
  `- ${titleLink(`#${ticket}`, title, url)}, which ${listed(prs.map((n) => `[PR #${n}](https://github.com/${repo}/pull/${n})`))} closed.`,
  ...rolesText(roles, holder, { notice }).split('\n').map((line) => `  ${line}`),
].join('\n');

/**
 * A green deploy's plan with the roles of each ticket the turn commented
 * on added: the shipping turn alone tells everyone who hears the deploy,
 * each session once. A session that already has a note, as a PR's
 * session, has the ticket added to it; any other gets a note of its own.
 * Each note names every PR and ticket the session hears of, and its role
 * on each ticket, and asks it to sign off where nothing else names it,
 * whether the ticket is open or closed. A plan with no green deploy is
 * returned as it is.
 *
 * @param {TargetPlan} plan
 * @param {ShippedTicket[]} tickets
 * @returns {TargetPlan}
 */
export const withTickets = (plan, tickets) => {
  const { deploy } = plan;
  if (deploy === undefined || tickets.length === 0) return plan;
  const { run, target, end, tags } = deploy;
  /** @type {Array<{ note: Note, lines: string[], added: boolean }>} */
  const touched = plan.notes.map((note) => ({ note: { ...note }, lines: [], added: false }));
  /** @param {string} session */
  const noteOf = (session) => {
    const found = touched.find((t) => sameSession(t.note.session, session));
    if (found !== undefined) return found;
    const fresh = { note: /** @type {Note} */ ({ prs: [], session, closing: true, text: '', owns: [] }), lines: [], added: true };
    touched.push(fresh);
    return fresh;
  };
  for (const shipped of tickets) {
    for (const holder of shipped.roles.holders) {
      const entry = noteOf(holder.session);
      const { note } = entry;
      // The PRs a session owns stay its own: a ticket's PR is not.
      note.owns ??= [...note.prs];
      for (const n of holder.owns) if (!note.owns.includes(n)) note.owns.push(n);
      // A PR's session keeps the PRs it was planned with, which its told
      // record is keyed by: a ticket's other PRs are named to it, not news
      // of its own, so a later turn does not tell it the deploy again.
      const into = entry.added ? note.prs : (note.about ??= []);
      for (const n of shipped.prs) if (!note.prs.includes(n) && !into.includes(n)) into.push(n);
      note.tickets = [...(note.tickets ?? []), shipped.ticket];
      entry.lines.push(ticketLine(shipped, holder, entry.added));
    }
  }
  // The ticket's label is the news to its roles, so it names the label.
  const label = code(`${LABEL_PREFIX}${target}`);
  const notes = touched.map(({ note, lines, added }) => {
    if (lines.length === 0) return note;
    const heading = `Ticket${lines.length === 1 ? '' : 's'} you hold a role on, now labelled ${label}:`;
    if (!added) return { ...note, text: [note.text, '', heading, ...lines].join('\n') };
    const tickets = note.tickets ?? [];
    return {
      ...note,
      text: [
        `${andList(tickets)} ${tickets.length === 1 ? 'is' : 'are'} labelled ${label} by ${byWorkflow(run)}${shippedAt(target, end, tags)}`,
        '',
        ...lines,
      ].join('\n'),
    };
  });
  return { ...plan, notes };
};

/**
 * The prompt a red scheduled run's fresh session opens with: the run's
 * facts, as the receiver carried them (dispatch/webhook/route.mjs), then
 * the repo's `redScheduledRun` prompt or the default. The task writes all
 * of it: the receiver reads no config file and writes no prose.
 *
 * @param {import('./webhook/fire.mjs').ScheduledRun} run
 * @param {Prompts} [prompts]
 */
export const redRunPrompt = (run, prompts = {}) => [
  `A scheduled run of ${run.name} on ${run.branch} ended ${run.conclusion}. Nobody dispatched it, so no session is watching it: it is yours.`,
  '',
  `[Run](${run.url}) at commit ${run.commit}`,
  ...(run.path === undefined ? [] : [`Workflow: ${run.path}`]),
  '',
  instruction(prompts, 'redScheduledRun'),
  UNATTENDED,
].join('\n');

/**
 * @typedef {{ label: string | null, tickets: Array<{ ticket: number, prs: number[] }>, reason: string | null, range: import('./coverage.mjs').Range | null }} LabelPlan
 */

/**
 * The label a shipping job that succeeded on main adds, and the tickets it
 * adds it to, or why none, read off what the job covers
 * (dispatch/coverage.mjs): each ticket a merged PR its paths pick closes,
 * as GitHub reads the PR body (a `Closes #N` at the top or in prose). A run
 * fire names no label: a run earns none, its shipping jobs do. Labels are
 * only added; nothing is backfilled.
 *
 * @param {import('./webhook/fire.mjs').WorkflowFire | import('./webhook/fire.mjs').JobFire} invocation
 * @param {import('./coverage.mjs').Coverage} coverage
 * @returns {LabelPlan}
 */
export const ticketsOf = (invocation, coverage) => {
  if (invocation.kind !== 'job') return { label: null, tickets: [], reason: `${invocation.name} run ${invocation.runId} ended ${invocation.conclusion}: a run earns no label, its shipping jobs do`, range: null };
  const { workflow: name, runId, label } = invocation;
  const { range } = coverage;
  if (coverage.reason !== null || range === null) return { label, tickets: [], reason: coverage.reason, range };
  // A label needs a merge to close a ticket.
  if (coverage.merges.length === 0) return { label, tickets: [], reason: `${name} run ${runId} shipped no merge since run ${range.baseline.id}`, range };
  /** @type {Map<number, number[]>} */
  const tickets = new Map();
  for (const pr of coverage.picked) {
    for (const ticket of coverage.closes.get(pr.number) ?? []) tickets.set(ticket, [...(tickets.get(ticket) ?? []), pr.number]);
  }
  return {
    label,
    tickets: [...tickets].map(([ticket, prs]) => ({ ticket, prs })),
    reason: tickets.size === 0 ? `${name} run ${runId}: no merge it shipped closes a ticket its paths pick` : null,
    range,
  };
};

/**
 * The tickets a shipping job on main shipped get the label its name carries
 * ({@link ticketsOf}). A `dispatch-labels` line says what was added, or why
 * nothing was. A write that failed is kept, not thrown: the job's messages
 * are still to send, and the turn's faults report it (`workflowFaults`,
 * dispatch/workflow-fire.mjs).
 *
 * @param {import('./webhook/fire.mjs').WorkflowFire | import('./webhook/fire.mjs').JobFire} invocation
 * @param {import('./turn.mjs').Reader} reader
 * @param {import('./coverage.mjs').Coverage} coverage
 * @param {{ log: (event: string, context?: Record<string, unknown>) => void }} deps
 * @param {Record<string, unknown>} about
 * @returns {Promise<{ label: string, added: number[], failed: Array<{ ticket: number, error: string }>, commented: Commented[] } | null>}
 *   `commented`: each ticket the turn commented on, as read before its label.
 */
export const labelTickets = async (invocation, reader, coverage, deps, about) => {
  const plan = ticketsOf(invocation, coverage);
  if (plan.label === null || plan.tickets.length === 0) {
    if (invocation.kind === 'job') deps.log('dispatch-labels', { ...about, label: plan.label, ...(plan.range ?? {}), reason: plan.reason });
    return null;
  }
  const target = deployedTarget(plan.label);
  // The one comment each newly labelled ticket gets; a label that names no
  // target, or a run, gets none.
  const note = target !== null && invocation.kind === 'job' ? deployedComment({ target, workflow: invocation.workflow, url: invocation.url, commit: invocation.commit }) : null;
  const added = [];
  /** @type {Commented[]} */
  const commented = [];
  const failed = [];
  for (const { ticket, prs } of plan.tickets) {
    // Whether the ticket had the label before this turn: one that did was
    // told already, by the turn that added it.
    /** @type {boolean | null} */
    let had = null;
    /** @type {import('../scripts/lib/github-app.mjs').TicketRow | null} */
    let row = null;
    if (note !== null) {
      try {
        row = await reader.ticket(ticket);
        had = row.labels.includes(plan.label);
      } catch (error) {
        failed.push({ ticket, error: messageOf(error) });
        deps.log('dispatch-labels', { ...about, label: plan.label, ticket, prs, error: `could not read its labels, so no comment: ${messageOf(error)}` });
      }
    }
    try {
      await reader.addLabels(ticket, [plan.label]);
      added.push(ticket);
    } catch (error) {
      failed.push({ ticket, error: messageOf(error) });
      deps.log('dispatch-labels', { ...about, label: plan.label, ticket, prs, error: messageOf(error) });
      continue;
    }
    if (had !== false || note === null || row === null) continue;
    try {
      await reader.comment(ticket, note);
      commented.push({ ticket, prs, row });
    } catch (error) {
      failed.push({ ticket, error: messageOf(error) });
      deps.log('dispatch-labels', { ...about, label: plan.label, ticket, prs, error: `comment refused: ${messageOf(error)}` });
    }
  }
  deps.log('dispatch-labels', { ...about, label: plan.label, ...plan.range, added, commented: commented.map((c) => c.ticket) });
  return { label: plan.label, added, failed, commented };
};

/**
 * @typedef {{ ticket: number, prs: number[], row: import('../scripts/lib/github-app.mjs').TicketRow }} Commented
 *   A ticket a shipping job commented on, the PRs it shipped that close it,
 *   and the ticket as read before the turn labelled it.
 */

/**
 * The roles of each ticket a green deploy owes its news (`tickets`), found
 * as every path finds a ticket's roles (`rolesOf`, dispatch/roles.mjs): the
 * spec owner its body names, read under the repo's `trust.relay` with a
 * ticket governor's App filed let in as the receiver lets it in, and on a
 * claimed ticket each builder the one lookup finds. Each ticket is looked up once a turn. A ticket
 * the turn commented on is read as it was before its label; any other is
 * read again. A read that fails names nobody: it is returned as failed, so
 * the turn holds its cursor and the next turn looks again.
 *
 * @param {number[]} tickets
 * @param {{ invocation: import('./webhook/fire.mjs').WorkflowFire | import('./webhook/fire.mjs').JobFire, repo: string, coverage: import('./coverage.mjs').Coverage, commented: Commented[], reader: import('./turn.mjs').Reader, config: import('./repo-config.mjs').RepoConfig, ownerOf: (pr: number) => Promise<{ session: string | null }> }} ctx
 * @returns {Promise<{ found: ShippedTicket[], failed: Array<{ ticket: number, error: string }>, skipped: number[] }>}
 *   `skipped`: each ticket no PR of the range closes, which names nobody.
 */
export const shippedRolesOf = async (tickets, { invocation, repo, coverage, commented, reader, config, ownerOf }) => {
  /** @type {ShippedTicket[]} */
  const found = [];
  /** @type {Array<{ ticket: number, error: string }>} */
  const failed = [];
  /** @type {number[]} */
  const skipped = [];
  if (tickets.length === 0) return { found, failed, skipped };
  const relay = relayOf(config);
  const { claim } = config.labels;
  const shipped = new Map(ticketsOf(invocation, coverage).tickets.map((t) => [t.ticket, t.prs]));
  for (const ticket of tickets) {
    const prs = shipped.get(ticket) ?? commented.find((c) => c.ticket === ticket)?.prs ?? [];
    if (prs.length === 0) {
      skipped.push(ticket);
      continue;
    }
    try {
      const row = commented.find((c) => c.ticket === ticket)?.row ?? await reader.ticket(ticket);
      const roles = await rolesOf({ issue: ticket, relay, claim, ticket: row, reader, ownerOf });
      found.push({ ticket, title: row.title, url: `https://github.com/${repo}/issues/${ticket}`, repo, prs, roles });
    } catch (error) {
      failed.push({ ticket, error: messageOf(error) });
    }
  }
  return { found, failed, skipped };
};

/**
 * How many turns may fail to send one session a range's news before the
 * range gives up on it and the cursor moves past: a session that
 * answers 5xx every time otherwise holds the cursor for good.
 */
export const WORKFLOW_SEND_TRIES = 3;
