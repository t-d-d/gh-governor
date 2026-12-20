# The task: starts Claude Code cloud sessions from a stored claude.ai login.
# Built from the repo root by .github/workflows/deploy.yml through
# .github/actions/image, arm64, for the Fargate task in the governor stack
# (infra/governor.cfn.yml). A plain node image, not a Lambda base: Lambda has
# no pseudo-terminal devices, and `claude --cloud` refuses to run without one.
#
# What it carries, and why each:
#   - python3 and git: the launcher (dispatch/launch-session.py) is Python
#     and allocates the pseudo-terminal `claude --cloud` needs; the CLI reads
#     `git remote get-url origin` off the working directory.
#   - the Claude Code CLI, pinned: what the launcher runs. An npm install,
#     which fetches the platform binary in its postinstall.
#   - the scripts/ modules the entrypoint imports, transitively: the
#     selection, the GitHub client, the login helpers, unbundled. Only that
#     closure, file by file, so a change elsewhere in scripts/ does not
#     rebuild the image; test/dispatch-stack.test.ts holds the list equal to
#     the closure.
#
# No served repo's checklist, lists or code: each review turn reads the
# repo's own review settings and checklist from its default branch
# (docs/constraints/pr-review.md), and each repo's file names the
# issue its heartbeat goes into (docs/constraints/heartbeat.md).
#
# Runs as its own user: the CLI writes its config and the login under HOME,
# and nothing here needs root. The entrypoint takes its fires off the lane
# (dispatch/lane.mjs), or runs the one event in DISPATCH_EVENT, which only a
# probe sets (dispatch/cli.mjs).

FROM public.ecr.aws/docker/library/node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code@2.1.282

RUN useradd --create-home --shell /bin/sh dispatch

WORKDIR /app

COPY dispatch/package.json dispatch/package-lock.json ./
RUN npm ci --omit=dev

COPY scripts/lib/claude-login.mjs scripts/lib/cli-entry.mjs scripts/lib/dispatch-prompt.mjs scripts/lib/dispatch-router.mjs scripts/lib/environment-aliases.mjs scripts/lib/error-message.mjs scripts/lib/github-app.mjs scripts/lib/ready-work.mjs scripts/lib/session-branch.mjs scripts/lib/session-signoff.mjs ./scripts/lib/
COPY dispatch/launch-session.py ./dispatch/launch-session.py
COPY dispatch/lane.mjs dispatch/clock.mjs dispatch/turn.mjs dispatch/real-deps.mjs dispatch/state-table.mjs dispatch/launcher.mjs dispatch/deliveries.mjs dispatch/unblocked.mjs dispatch/waits.mjs dispatch/cli.mjs dispatch/workflow.mjs dispatch/runs.mjs dispatch/coverage.mjs dispatch/labels.mjs dispatch/branch-run.mjs dispatch/review.mjs dispatch/checklist.mjs dispatch/pr-body.mjs dispatch/conflicts.mjs dispatch/prompts.mjs dispatch/repo-config.mjs dispatch/repos.mjs dispatch/heartbeat.mjs dispatch/periodics.mjs dispatch/periodics-fire.mjs dispatch/pickup.mjs dispatch/hooks.mjs dispatch/dispatch-fire.mjs dispatch/unblocked-fire.mjs dispatch/builders.mjs dispatch/ticket-fire.mjs dispatch/told.mjs dispatch/kept.mjs dispatch/roles.mjs dispatch/sweep.mjs dispatch/launch-plan.mjs dispatch/environment-list.mjs dispatch/launch-failed.mjs dispatch/held.mjs dispatch/uncounted.mjs dispatch/routines.mjs dispatch/trust.mjs dispatch/start.mjs dispatch/ticket-verdict.mjs dispatch/cli-answer.mjs dispatch/issue-review.mjs dispatch/session-rules.mjs dispatch/offer.mjs dispatch/take.mjs dispatch/editor.mjs dispatch/stopped.mjs dispatch/merge-notice.mjs dispatch/task-memory.mjs dispatch/parameter-store.mjs dispatch/turn-login.mjs dispatch/faults.mjs dispatch/message-fire.mjs dispatch/message-text.mjs dispatch/session-lines.mjs dispatch/workflow-fire.mjs dispatch/login-pause.mjs dispatch/wake.mjs ./dispatch/
# The fire the receiver builds and the task parses (fire.mjs), the switch each
# fire needs (switches.mjs), the bodies the turn reads the way the
# receiver does, the error text the task logs the way the receiver does
# (error-text.mjs), the closing-keyword grammar both read PR bodies by
# (closing.mjs), the label matching both read ready and claim labels by
# (label-names.mjs), the wording both write into messages (wording.mjs), and
# the summons handle both read and write (handle.mjs).
COPY dispatch/webhook/error-text.mjs dispatch/webhook/fire.mjs dispatch/webhook/measures.mjs dispatch/webhook/wording.mjs dispatch/webhook/subscribe.mjs dispatch/webhook/owner.mjs dispatch/webhook/review-comment.mjs dispatch/webhook/deployed-comment.mjs dispatch/webhook/hook-table.mjs dispatch/webhook/switches.mjs dispatch/webhook/closing.mjs dispatch/webhook/roles-text.mjs dispatch/webhook/label-names.mjs dispatch/webhook/handle.mjs ./dispatch/webhook/
# The markdown parser subscribe.mjs reads quotes with, and the notices of the
# three packages it carries (dispatch/webhook/vendor/README.md).
COPY dispatch/webhook/vendor/commonmark.cjs dispatch/webhook/vendor/LICENSE.commonmark dispatch/webhook/vendor/LICENSE.entities dispatch/webhook/vendor/LICENSE.mdurl ./dispatch/webhook/vendor/

USER dispatch
ENV HOME=/home/dispatch

CMD ["node", "dispatch/cli.mjs"]
