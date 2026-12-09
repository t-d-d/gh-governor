/**
 * A `message` fire's handler: write the message from what the fire says
 * happened (dispatch/message-text.mjs), or take the text a fire sent by hand
 * or by the PR review carries, and relay it to the session the PR or issue
 * names, or the one on the PR's head branch, with its fallback; then,
 * as the message asks, offer an issue whose owner refused, confirm a take,
 * or nudge a body edit's editor. Its faults, and why each counts, are
 * `messageFaults`. The turn (dispatch/turn.mjs) admits the fire and runs
 * this from its entry in `FIRE_KINDS`.
 */

import { GITHUB_SOURCE, refusedAs } from './deliveries.mjs';
import { tellEditor } from './editor.mjs';
import { messageText, takeoverPrompt } from './message-text.mjs';
import { offerAfterRefusal } from './offer.mjs';
import { runOf, switchOf, turnsOn } from './repo-config.mjs';
import { takeAfterNotice } from './take.mjs';
import { faultedSend } from './faults.mjs';

/**
 * The message, and what follows a refusal or a body edit.
 *
 * @param {import('./webhook/fire.mjs').MessageFire & { repo?: string }} invocation
 * @param {import('./turn.mjs').KindContext} ctx
 */
export const handleMessage = async (invocation, ctx) => {
  const { repo } = ctx;
  const { on, event, commit } = invocation;
  const about = 'about' in invocation ? invocation.about : null;
  // A merge into the default branch: its deploys to come, by the repo's
  // switches and workflows, or null where none will come, which makes it
  // closing as a close is.
  const merge = about?.what === 'close' ? about.merge : undefined;
  const deploys = merge !== undefined && repo !== undefined ? await ctx.deploysOf(merge, on) : undefined;
  const closing = invocation.closing === true || deploys === null;
  // A remark's takeover: the fresh session's prompt is the message, told
  // to take the PR over.
  const fallback = about === null ? invocation.fallback
    : invocation.takeover === undefined ? undefined
      : { prompt: takeoverPrompt(about), ...invocation.takeover, ...(on === undefined ? {} : { issue: on }) };
  // What governor asks of a session the body edit search below finds, to
  // comment instead of editing, runs only under sessionRules: a session
  // follows rules only where it was told them. The search itself runs
  // whatever the switch says. An unsigned post is relayed with its
  // UNSIGNED line, and a close to the session that may have made it:
  // nobody is searched for either.
  const asks = repo !== undefined && turnsOn(ctx.configOf(repo), 'sessionRules');
  /** The body edit's editor's nudge, or each candidate's. @type {import('./deliveries.mjs').Delivery[]} */
  let nudged = [];
  /** @type {import('./deliveries.mjs').Delivery} */
  let told = { ok: false, answered: null, refused: false, sessionUrl: null, error: null, fallback: null, skipped: null, relinked: null };
  /** The offer of the issue to the session that commented, where its owner refused. @type {import('./deliveries.mjs').Delivery | null} */
  let offered = null;
  // A body edit that moved the issue's owner link, under sessionRules: the
  // notice goes to the old owner, not to the session the new body names,
  // which made the edit (dispatch/take.mjs).
  const moved = invocation.moved !== undefined && 'session' in invocation && on !== undefined && asks ? invocation.moved : null;
  /** The take's confirmation or the correction. @type {import('./deliveries.mjs').Delivery | null} */
  let took = null;
  // A body edit that left the owner link in place: who made it is
  // searched for, the owner first, and the owner is not told of its own
  // edit (dispatch/editor.mjs).
  const edit = invocation.edited !== undefined && moved === null && 'session' in invocation && on !== undefined && repo !== undefined ? invocation.edited : null;
  /** @type {import('./editor.mjs').EditFound | null} */
  let edited = null;
  if (edit !== null && on !== undefined && 'session' in invocation) edited = await ctx.findEditor(on, edit, invocation.session);
  if (moved !== null && moved.from === undefined) {
    told = { ...told, skipped: 'the old body named no owner to tell of the edit' };
  } else if (edited?.by === 'owner') {
    told = { ...told, skipped: 'the session made the edit itself: it is not told of its own edit' };
  } else told = await ctx.delivery().deliver(
    'byBranch' in invocation ? { pr: invocation.on, ...(invocation.poster === undefined ? {} : { poster: invocation.poster }) } : { session: moved?.from ?? invocation.session },
    about === null ? /** @type {{ text: string }} */ (invocation).text : messageText(about, { deploys, edited, asks }),
    {
      source: GITHUB_SOURCE,
      kind: 'relay',
      fallback,
      // The session that takes the PR over runs on what the file sets for
      // the feature whose message this is.
      ...(repo === undefined ? {} : { run: runOf(ctx.configOf(repo), switchOf(invocation) ?? '') }),
      takeover: true,
      on: on === undefined ? [] : [on],
      closing,
      // A merge may lead to a sign-off, after its deploys where they
      // come, so it carries the standing line as a close does.
      standing: closing || merge !== undefined,
      commit,
      // The PR owner's message, not an issue filer's: an archived
      // owner's goes to the live session on the PR's head branch.
      owns: on === undefined || invocation.subscribed === true ? [] : [on],
      // An issue's owner, its spec owner: kept for trusted devices, it is
      // noted on the issue (dispatch/kept.mjs). An edit that moved the
      // owner link goes to the old owner, which a kept refusal makes a
      // take, so nothing is noted.
      ...(on !== undefined && invocation.subscribed === true && 'session' in invocation && moved === null ? { specOwnerOf: on } : {}),
    },
  );
  // An issue's owner refused, archived or kept for trusted devices: nobody
  // owns the issue, so the session that signed the comment is offered it,
  // unless it builds the ticket (dispatch/offer.mjs). The ticket is read
  // only here.
  if (told.refused && invocation.offer !== undefined && on !== undefined && repo !== undefined) {
    offered = await offerAfterRefusal({ repo, issue: on, session: invocation.offer, refusal: told, config: ctx.configOf(repo), reader: ctx.reader, deliveries: ctx.delivery(), log: ctx.log });
  }
  if (moved !== null && 'session' in invocation && on !== undefined && repo !== undefined) {
    took = await takeAfterNotice({
      repo,
      issue: on,
      editor: invocation.session,
      moved,
      notice: moved.from === undefined ? null : told,
      config: ctx.configOf(repo),
      reader: ctx.reader,
      tellOnce: (session, kind) => ctx.state.recordTold(session, kind),
      deliveries: ctx.delivery(),
      log: ctx.log,
    });
  }
  if (edit !== null && edited !== null && on !== undefined && repo !== undefined) {
    nudged = await tellEditor({ repo, on, edit, edited, asks, tellOnce: (session, kind) => ctx.state.recordTold(session, kind), deliveries: ctx.delivery(), log: ctx.log });
  }
  // The session is gone and nothing else was tried: the dispatcher reached
  // it with a live login, so the refusal is the caller's to read, not a
  // dispatcher failure (`messageFaults`). Any other answer with ok:false
  // (a revoked login, a 5xx), or a fallback that was tried, stays one.
  // `event`: what the message told of on an issue or PR, where the
  // receiver queued it; a session gone since is told enough, and exits 0.
  const archived = told.refused && told.fallback === null;
  return { kind: 'message', ...told, archived, ...(event === undefined || on === undefined ? {} : { event }), ...(offered === null ? {} : { offered }), ...(took === null ? {} : { took }), ...(nudged.length === 0 ? {} : { nudged }) };
};

/**
 * A message's faults. A takeover's session whose link the PR body did not
 * take: the body still names the archived owner, so the operator is told.
 * The offer that followed an issue owner's refusal, the take's confirmation
 * or the correction that followed a body edit, or a nudge to a body edit's
 * editor or a candidate, that faulted. And the message itself, unless it
 * landed, was held at the ceiling, was skipped (a session's own push), or
 * started its fallback, or was refused by a gone session about an event the
 * receiver queued it for, which is owed nothing. A by-hand message refused
 * with no fallback is still a fault for its caller, but a quiet one: the
 * dispatcher reached the session, so the alarm hears nothing
 * (dispatch/cli.mjs).
 *
 * @param {import('./faults.mjs').Sends & { relinked?: boolean | null, archived?: boolean, kept?: boolean, event?: string, skipped?: string | null, capped?: boolean, offered?: import('./faults.mjs').Send | null, took?: import('./faults.mjs').Send | null, nudged?: import('./faults.mjs').Send[] }} result
 * @returns {import('./faults.mjs').Fault[]}
 */
export const messageFaults = (result) => {
  const landed = result.ok === true || result.capped === true || result.skipped != null || (result.archived === true && result.event != null)
    || (result.fallback != null && result.fallback.outcome !== 'failed');
  return [
    ...(result.relinked === false ? [{ reason: 'the takeover\'s session started, and the PR body still names the archived owner' }] : []),
    ...(result.offered != null && faultedSend(result.offered) ? [{ reason: 'the offer that followed the owner\'s refusal faulted' }] : []),
    ...(result.took != null && faultedSend(result.took) ? [{ reason: 'the take\'s confirmation or correction faulted' }] : []),
    ...(result.nudged ?? []).filter(faultedSend).map(() => ({ reason: 'a nudge to a body edit\'s editor or candidate faulted' })),
    ...(landed ? [] : [{ reason: result.archived === true ? `the session is ${refusedAs({ refused: true, kept: result.kept === true })}, and nothing else was tried` : 'the message did not land, and no fallback started', ...(result.archived === true ? { quiet: /** @type {const} */ (true) } : {}) }]),
  ];
};
