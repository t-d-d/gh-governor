#!/usr/bin/env python3
"""
Dispatch a cloud claude session from a non-interactive environment (e.g. CI).

Usage: launch-session.py <prompt-file>

Creating a cloud session requires a TTY. Without one claude falls back to local
execution — an unattended agent editing the runner's own checkout. This script
allocates a pseudo-TTY via pty.fork(), spawns claude in it, streams output, and
exits as soon as the session is confirmed (line starting with "Resume with:").

## Which flag, and where the prompt goes

The flag that dispatches to the cloud is named differently on either side of a
CLI rename: it was `--remote`, it is now `--cloud`, and `--remote`
survives only as a hidden deprecated alias that a later release will drop. So
the flag is not hard-coded — `claude --help` is read once and whichever of the
two it advertises is used. A CLI advertising neither dispatches nothing, and
says so: spawning claude anyway would run the prompt locally.

The prompt is that flag's VALUE, not a positional argument.
`--cloud [description|session_id|url]` is created FROM its value: the CLI
refuses a bare `--cloud` outright ("Error: --cloud requires a description"),
and claude's positional prompt is read only by a local session. So the prompt
sits immediately behind the flag, with nothing between them — the position
`--remote` took it in, which is why only the flag's NAME needed the probe.

## Why the session is pinned to origin's main

Before it creates anything, `claude --cloud` asks the Claude backend whether
the Claude GitHub App covers the repository the checkout's remote names. On a
"no" it does not fail. It uploads the working tree as a bundle and starts a
session with no GitHub source. That session cannot push or raise a PR, and it
still prints the confirmation line below, so this launcher reported it as
dispatched. That is what an overnight run looked like after the repository
moved to another organisation and the app's installation no longer
matched.

`--ref main` closes that path. With a revision named, the CLI refuses instead
of bundling ("--ref main cannot be honored: the GitHub App is not set up for
this repository, ...") and exits. That is "nothing started" below, with the
reason streamed to stdout for whichever log the caller keeps. (While the
workaround in the next section is in place, a failed preflight starts from
GitHub instead of refusing; the refusal returns with the workaround's
removal.) It is also the
revision every new worker should start from: origin's trunk, not whatever
branch the runner's checkout is on. A summons's prompt names the
PR branch to check out itself. A session that takes over a PR starts on that
PR's branch instead; see § Why a takeover starts on the PR's branch.

`claude --help` does not advertise the flag (it is registered hidden), so it
cannot be probed for, and `--help` and `--version` both exit 0 whatever
options precede them. It is newer than `--cloud`: 2.1.42 advertises `--cloud`
and dies on "unknown option '--ref'", 2.1.278 takes it. So a `--cloud` CLI
older than the flag fails every dispatch, loudly, before anything starts, and
the fix is to update the CLI. The `--remote` generation predates the flag and
the bundle path alike, so it gets no `--ref` at all: there the flag would buy
nothing and kill every dispatch.

## Why a takeover starts on the PR's branch

A session started from `main` is given a fresh branch of its own and a rule
to push only to it. A session that takes over a PR whose owner session
archived (told of a remark on it, or of a conflict) then works on that fresh
branch and opens a second PR beside the first, which is left as it was. So a launch that names a branch
in CLAUDE_ON_BRANCH passes `--on-branch <branch>` in place of `--ref main`:
the session checks that branch out and pushes to it. The CLI refuses the two
together. Like `--ref` it names a revision, so a failed GitHub preflight is
still a refusal rather than a bundle. It is hidden as `--ref` is, and the
`--remote` generation gets neither.

## Why the session runs in the auto permission mode

Nobody answers a permission prompt in a dispatched session, so it is launched
with `--permission-mode auto`, where the classifier decides. The `auto`
choice is newer than the flag: a CLI that predates it refuses the argv at
parsing, so every dispatch fails loudly before anything starts, as an old
`--cloud` CLI does on `--ref`, and the fix is the same, update the CLI.

## Why the effort is passed only where one is set

A served repo's config file may set the effort its sessions run at
(dispatch/repo-config.mjs). The caller hands it over in DISPATCH_EFFORT and
it goes on as `--effort <level>`, which the CLI puts in the cloud session's
create request beside the model. With none set the flag is left off, so the
session takes its model's own default. `claude --help` advertises the flag,
and a CLI too old to have it refuses the argv at parsing, so every dispatch
that names an effort fails loudly before anything starts, and the fix is to
update the CLI.

The variable is not CLAUDE_EFFORT, though the model's is CLAUDE_MODEL: Claude
Code sets CLAUDE_EFFORT itself, in every shell and hook command it runs, to
the effort of the session doing the running. A launcher started from inside
a session would read that session's effort as the one to dispatch at.

## Why the environment is passed as `--settings`

`claude --cloud` has no flag for the cloud environment: it takes the
`remote.defaultEnvironmentId` setting. The caller hands the environment over
in DISPATCH_ENVIRONMENT, and it goes on as `--settings`, the operator's own
word for this one launch. A project's settings file will not do: 2.1.354
refuses a machine (a Remote Control environment) that one names, so a ticket
sent to a machine by its label would never start.

## Why feature-flag evaluation is off for the child

The preflight above asks the Claude backend for the App's installation
status on the repository, and since that move
that answer has been `status: null` in every one of the account's Claude
organisations, with the app installed on GitHub and sessions created from
claude.ai attaching the repository fine. That is a backend record, not
anything this machine can fix, and it is with support.

Bundling on a failed preflight is switched on by a server-side feature gate.
With `DISABLE_GROWTHBOOK=1` the CLI evaluates no gates, so bundling reads as
unavailable, and on that combination it starts from GitHub anyway: the
checkout's remote goes up as the git source, the same request a session
created from claude.ai makes, and the backend clones it with the
credentials it already uses for those. Verified against the null answer:
the session came up with the repository at `main` as its source. The CLI
loses nothing the dispatch uses (Remote Control is the one feature that
refuses to run without gates), and the cloud session has its own
environment. Remove this once the preflight answers `app_installed: true`:
the assignment below, this section, and the `feature-flag evaluation off` test in
test/scripts/launch-session.test.ts, which asserts the variable is set.

## Why the child writes a debug log

`claude --cloud` can fail with "Cloud session create failed:" and nothing
after the colon. The request and the backend's answer are in its debug log,
which nothing kept, so an operator could not tell a backend blip from a
refused login, a lost App record or a limit on the account. The child is
given `--debug-file` in a private temporary folder. On a launch that never
confirmed, the launcher reads the log's lines about the create and prints
their HTTP status, error type and error message to stdout, after its own
verdict, so the end of the output the caller logs carries the reason. It
prints those fields alone, never a whole line: the log can hold request
headers and tokens. The folder is removed however the launch ends. A
confirmed launch prints nothing more. The flag goes only to a CLI whose
`--help` lists it, so a CLI without it still starts sessions. 2.1.347 lists
it.

## Exit status

The exit code is all either caller gets. The child's OWN status cannot serve,
because the success path kills it by closing the pty.

    0  confirmed: the marker arrived and a session is running.
    3  unconfirmed: a clock ran out with claude still running. The marker
       is the only signal there is, so this does NOT mean nothing started.
       The session may exist and the line have been lost.
    anything else  nothing started: claude exited, or the pty closed, before
       confirming; or it stopped at the workspace trust prompt; or the flag
       probe above refused to spawn one at all. A death on an unrecognised
       flag, say.

Unconfirmed is 3 rather than 2 because the status is python's as well as this
script's. Python exits 2 when it cannot open this file, and 1 on an uncaught
exception, both before any claude runs. Those belong with "nothing started",
so unconfirmed has to be a code the interpreter never returns. Sharing one
would send an operator to claude.ai/code after a run that spawned nothing.

None of the three is a dispatch anyone can vouch for, so all are non-zero.
Unconfirmed is separate because a caller that reports it as a failure states
something it cannot know, and each caller decides how loudly to say
it. dispatch/turn.mjs logs a line per outcome and leaves a marker comment on
the ticket for anything but a failure.

Two clocks reach "unconfirmed", because one cannot. The confirmation window is
idle time — how long the child may say nothing — and every readable chunk
restarts it, so a claude that writes without confirming (a spinner, a
repainting TUI frame) outlasts it forever, and neither caller ever gets a code
at all. The caller BLOCKS on this process: the turn awaits it before
the next issue in the batch. So a deadline for the whole dispatch is taken once before
the loop, and each wait is the smaller of the two. Either clock running out is
the same event — the marker never came while claude carried on — so both are
UNCONFIRMED.

DISPATCH_CONFIRM_TIMEOUT overrides the window, DISPATCH_DEADLINE the
deadline and DISPATCH_CONFIRM_GRACE the 5-second hold after the marker, all in
seconds. Neither caller sets them; the tests do, so a path that costs 30
seconds or four minutes in an overnight run costs a few here.
"""

import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import pty

CONFIRMED = 0
NOT_STARTED = 1
UNCONFIRMED = 3  # not 2: python exits 2 itself when it cannot open this file.

MARKER = b"Resume with:"

# The workspace-trust prompt `claude` shows in a directory it has not been told
# to trust. It waits there for an answer nothing here gives, so reading it ends
# the dispatch as nothing started instead of an unconfirmed timeout. Matched
# with escape sequences and whitespace removed: the TUI positions each word
# with a cursor move rather than separating them with spaces. The answer line,
# not the question, so output that merely mentions trusting a folder does not
# end a dispatch.
TRUST_PROMPT = b"yes,itrustthisfolder"
ESCAPE = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]")
# Enough raw output to hold the prompt's line with its escapes.
TRUST_TAIL = 4096

# Newest first: a CLI carrying both is a CLI where the older one is deprecated.
CLOUD_FLAGS = ("--cloud", "--remote")
# The revision every session starts from; see the module docstring.
CLOUD_REF = "main"


def cloud_flag(help_text):
    """The flag this CLI takes to dispatch a session to the cloud, or None.

    Matched on a whole flag rather than a prefix, because `--remote-control` is
    a different feature that merely starts with the old name: a prefix match
    reads a current CLI's help as offering `--remote` and composes the argv of
    a generation that is gone.
    """
    for flag in CLOUD_FLAGS:
        if re.search(rf"(?<![\w-]){re.escape(flag)}(?![\w-])", help_text):
            return flag
    return None


# The start of one debug-log entry: a timestamp, a level, the message. A line
# without them continues the entry above it (pretty-printed JSON, a stack).
DEBUG_ENTRY = re.compile(r"^\d{4}-\d\d-\d\dT\S+\s+\[([A-Z]+)\]\s?(.*)$")
# A line about creating the cloud session, rather than a hook or an MCP server.
ABOUT_CREATE = re.compile(r"teleport|/v1/code|cloud session|session create", re.I)
# A header that carries a credential, or a credential's own shape. An entry's
# free text that holds one is not printed; its structured fields still are.
CREDENTIAL = re.compile(
    r"""(authorization|cookie|x-api-key|api[_-]?key)["']?\s*[:=]|bearer\s+\S|sk-ant-""", re.I
)
# A long unbroken run of token characters: masked wherever it turns up.
OPAQUE = re.compile(r"[A-Za-z0-9_\-+/=.]{32,}")
# A session id. The caller takes the first one in the output as the session
# this launch started (dispatch/launcher.mjs, sessionUrlFrom), so a reason
# must not carry one.
SESSION_ID = re.compile(r"\bsession_[A-Za-z0-9]+")
HTTP_STATUS = re.compile(r"""\bstatus(?:[_\s]*code)?["']?\s*[=:]?\s*["']?([1-5]\d\d)\b""", re.I)
ERROR_OBJECT = re.compile(r'"error"\s*:\s*\{')
ERROR_TYPE = re.compile(r'"type"\s*:\s*"([A-Za-z0-9_.-]{1,64})"')
ERROR_MESSAGE = re.compile(r'"message"\s*:\s*"((?:[^"\\]|\\.)*)"')
# How long a printed message may be, and how many reasons a launch prints.
MESSAGE_CHARS = 300
REASONS = 5


def debug_entries(log):
    """The log's entries as (level, text), each with its continuation lines."""
    entries = []
    for raw in log.splitlines():
        start = DEBUG_ENTRY.match(raw.strip())
        if start:
            entries.append([start.group(1), start.group(2)])
        elif entries:
            entries[-1][1] += " " + raw.strip()
    return entries


def create_failure(log):
    """Why the create went wrong, as short lines of status, type and message.

    Reads only entries about the create that are errors or carry an HTTP
    status of 400 or more. From each it takes the status, and the type and
    message of its "error" object where it has one (so a request echoed
    before it cannot stand in for the error), and the text before any JSON
    for an [ERROR] entry that names no credential. Never a whole entry: a
    header cannot reach the output.
    """
    reasons = []
    for level, text in debug_entries(log):
        if not ABOUT_CREATE.search(text):
            continue
        status = HTTP_STATUS.search(text)
        status = status.group(1) if status else ""
        if level != "ERROR" and not (status and int(status) >= 400):
            continue
        error = ERROR_OBJECT.search(text)
        fields = text[error.end():] if error else text
        kinds = [k for k in ERROR_TYPE.findall(fields) if k != "error"]
        messages = [m for m in ERROR_MESSAGE.findall(fields) if not CREDENTIAL.search(m)]
        said = text.split("{", 1)[0].strip()
        if CREDENTIAL.search(said) or messages or level != "ERROR":
            said = ""
        parts = [f"status {status}"] if status else []
        parts += kinds[:1] + [m[:MESSAGE_CHARS] for m in messages[:1]]
        if said:
            parts.append(said[:MESSAGE_CHARS])
        reason = SESSION_ID.sub("session_[…]", OPAQUE.sub("[…]", ", ".join(parts)))
        if reason and reason not in reasons:
            reasons.append(reason)
    return reasons[-REASONS:]


def report_create_failure(path):
    """Print why the create failed, from the child's debug log, to stdout."""
    try:
        with open(path, errors="replace") as log:
            reasons = create_failure(log.read())
    except OSError:
        reasons = []
    if reasons:
        lines = ["claude's debug log on the create:"] + [f"   {r}" for r in reasons]
    else:
        lines = ["claude's debug log holds no error from the create."]
    sys.stdout.write("\n".join(lines) + "\n")
    sys.stdout.flush()


def hold_open(fd, seconds):
    """Keep the pty open for `seconds`, or until claude closes it.

    Reads and forwards all the while. A pty nobody reads fills after a few KB,
    and claude's next write then blocks until the pty closes, so a hold that
    only slept would stall the very transmission it waits for.
    """
    until = time.monotonic() + seconds
    while True:
        remaining = until - time.monotonic()
        if remaining <= 0:
            return
        try:
            if not select.select([fd], [], [], remaining)[0]:
                return
            chunk = os.read(fd, 4096)
            if not chunk:
                return  # macOS's closed pty; Linux raises EIO below.
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
        except OSError:
            return


if len(sys.argv) != 2:
    print(f"Usage: {sys.argv[0]} <prompt-file>", file=sys.stderr)
    sys.exit(NOT_STARTED)

prompt = open(sys.argv[1]).read()
model = os.environ.get("CLAUDE_MODEL", "")
# The effort the session runs at, where the repo's config file sets one; see
# the module docstring § Why the effort is passed only where one is set.
effort = os.environ.get("DISPATCH_EFFORT", "")
# The environment the session starts in; see the module docstring § Why the
# environment is passed as `--settings`.
environment = os.environ.get("DISPATCH_ENVIRONMENT", "")
session_name = os.environ.get("CLAUDE_SESSION_NAME", "")
# The branch a session takes over, when it is given one; see the module
# docstring § Why a takeover starts on the PR's branch.
on_branch = os.environ.get("CLAUDE_ON_BRANCH", "")
# How long the child may stay SILENT before the dispatch is unconfirmed.
confirm_timeout = float(os.environ.get("DISPATCH_CONFIRM_TIMEOUT") or 30.0)
# The budget for the whole dispatch, silent or not. A real one confirms in
# seconds and the success path holds up to 5 afterwards, so four minutes is
# generous by a wide margin: it is here to end a hang, not to race a
# slow-but-working launch.
deadline_timeout = float(os.environ.get("DISPATCH_DEADLINE") or 240.0)
# How long the pty stays open after the marker; see where it is spent.
confirm_grace = float(os.environ.get("DISPATCH_CONFIRM_GRACE") or 5.0)

# Probe before forking: a failure here must leave nothing running, and the
# child cannot report one back through the pty in any way the caller reads.
try:
    probe = subprocess.run(
        ["claude", "--help"],
        capture_output=True,
        text=True,
        timeout=60,
    )
except FileNotFoundError:
    print("❌ claude is not on PATH — nothing was started", file=sys.stderr)
    sys.exit(NOT_STARTED)
except (OSError, subprocess.SubprocessError) as err:
    print(f"❌ Could not run `claude --help` ({err}) — nothing was started", file=sys.stderr)
    sys.exit(NOT_STARTED)

if probe.returncode != 0:
    # Repeat what claude said. A broken install prints its own reason and
    # nothing else does, and this stderr is the whole record either caller
    # keeps of an overnight batch that dispatched nothing.
    reason = (probe.stderr.strip() or probe.stdout.strip()).splitlines()
    print(
        "\n".join(
            [f"❌ `claude --help` exited {probe.returncode} — nothing was started"]
            + [f"   {line}" for line in reason]
        ),
        file=sys.stderr,
    )
    sys.exit(NOT_STARTED)

flag = cloud_flag(probe.stdout + probe.stderr)
if flag is None:
    print(
        "❌ This claude CLI advertises neither --cloud nor --remote, so there is no way "
        "to dispatch to the cloud — nothing was started. Running it anyway would execute "
        "the prompt locally on this machine.",
        file=sys.stderr,
    )
    sys.exit(NOT_STARTED)

# The child's debug log, in a folder only this user can read; see the module
# docstring § Why the child writes a debug log. Only a CLI whose help lists
# `--debug-file` is given one.
debug_dir = (
    tempfile.mkdtemp(prefix="claude-launch-")
    if re.search(r"(?<![\w-])--debug-file(?![\w-])", probe.stdout + probe.stderr)
    else None
)
debug_file = os.path.join(debug_dir, "debug.log") if debug_dir else None


def remove_debug_log():
    if debug_dir:
        shutil.rmtree(debug_dir, ignore_errors=True)


def finish(code):
    """Exit the parent with `code`, removing the debug log."""
    remove_debug_log()
    sys.exit(code)


# A launcher stopped from outside still removes the log: the signal becomes an
# exit, and the `finally` around the parent below runs. The child's exec
# resets these to the default.
for stop in (signal.SIGTERM, signal.SIGHUP):
    signal.signal(stop, lambda signum, _frame: sys.exit(128 + signum))


launcher_pid = os.getpid()
try:
    pid, fd = pty.fork()
    if pid == 0:
        # Close every fd the runner gave us (> stderr). If we don't do this,
        # claude and its Node.js children inherit the step's stdout/stderr
        # pipes and the GitHub Actions step hangs until every last grandchild
        # exits — even after we kill the main claude process.
        os.closerange(3, 1024)
        cmd = ["claude"]
        if model:
            cmd += ["--model", model]
        if effort:
            cmd += ["--effort", effort]
        if environment:
            settings = {"remote": {"defaultEnvironmentId": environment}}
            cmd += ["--settings", json.dumps(settings)]
        # Naming the session outright is the only way an issue number survives into
        # the sessions pane: the namer summarises the prompt rather than copying it,
        # and an identifier reads as boilerplate to a summariser. Optional, so the
        # workflow that sets no name keeps the behaviour it has.
        if session_name:
            cmd += ["--name", session_name]
        # Pinned to origin's trunk, or to a takeover's PR branch, ahead of the
        # cloud flag so the prompt stays that flag's value. Naming a revision is what makes a failed GitHub
        # preflight a refusal rather than a bundle. Only the `--cloud` generation
        # has the flag or the bundle path; see the module docstring.
        if flag == "--cloud":
            # Unattended: nobody answers a permission prompt, so the session runs
            # in the auto mode, where the classifier decides. This generation
            # only: the `--remote` one predates the `auto` choice and would refuse
            # the argv, as it does `--ref`.
            cmd += ["--permission-mode", "auto"]
            # A takeover starts on the PR's own branch instead, and pushes there.
            # The CLI refuses the two flags together.
            if on_branch:
                cmd += ["--on-branch", on_branch]
            else:
                cmd += ["--ref", CLOUD_REF]
            # Temporary; see the module docstring § Why feature-flag evaluation is
            # off for the child. Same generation as `--ref`: only this one has the
            # bundle path the variable steers.
            os.environ["DISABLE_GROWTHBOOK"] = "1"
        # Where the create's errors go; see the module docstring § Why the child
        # writes a debug log.
        if debug_file:
            cmd += ["--debug-file", debug_file]
        # The prompt is the cloud flag's VALUE, never a positional. See the module
        # docstring: that value is what the new cloud session is created from, and
        # a positional prompt is read only by a local session.
        cmd += [flag, prompt]
        os.execvp("claude", cmd)
    else:
        buf = b""
        tail = b""
        untrusted = False
        status = NOT_STARTED
        deadline = time.monotonic() + deadline_timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                # The budget is spent however loudly claude has been writing.
                status = UNCONFIRMED
                break
            try:
                r, _, _ = select.select([fd], [], [], min(confirm_timeout, remaining))
                if not r:
                    # claude is still running; we simply never saw the marker.
                    status = UNCONFIRMED
                    break
                chunk = os.read(fd, 4096)
                if not chunk:
                    # The other way a platform says the pty closed. Linux raises
                    # EIO below; macOS returns b"" and select goes on calling the
                    # fd readable, so an empty read there is the end, not a lull —
                    # and a loop that carried on would spin at full CPU until the
                    # deadline and then call a dead claude UNCONFIRMED.
                    break
                # Keep only what a marker split across two reads needs. The
                # streaming child the deadline exists for now runs the whole
                # budget, and a buffer that only grew would be rescanned entire on
                # every chunk: ~100 MB held and a core pegged for four minutes.
                buf = buf[-(len(MARKER) - 1) :] + chunk
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
                tail = (tail + chunk)[-TRUST_TAIL:]
                if TRUST_PROMPT in re.sub(rb"\s+", b"", ESCAPE.sub(b"", tail)).lower():
                    untrusted = True
                    break  # claude waits on the prompt; nothing will start.
                if MARKER in buf:
                    # Give claude time to finish transmitting the prompt to the
                    # remote session.  "Resume with:" can appear before the task
                    # payload is fully delivered; killing too early drops it.
                    hold_open(fd, confirm_grace)
                    status = CONFIRMED
                    break  # Session dispatched
            except OSError:
                break  # pty closed: claude is gone and never confirmed.
        if status == UNCONFIRMED:
            print(
                "⚠️  Timed out waiting for dispatch confirmation. A session may or "
                "may not be running; check claude.ai/code",
                file=sys.stderr,
            )
        elif untrusted:
            print(
                f"❌ claude stopped at the workspace trust prompt for {os.getcwd()} — nothing "
                "was started. Run `claude` there once and accept the prompt, or run the "
                "dispatch from a directory under one that is already trusted.",
                file=sys.stderr,
            )
        elif status == NOT_STARTED:
            print("⚠️  No dispatch confirmation — nothing was started", file=sys.stderr)
        if status != CONFIRMED and debug_file and not untrusted:
            sys.stderr.flush()
            report_create_failure(debug_file)
        # Closing the PTY master sends SIGHUP to claude's foreground process
        # group — the normal "terminal closed" signal — which is usually enough
        # for a clean exit. SIGKILL is the guaranteed fallback.
        try:
            os.close(fd)
        except OSError:
            pass

        # Wait up to 2 s for SIGHUP to take effect. Look before each nap: a claude
        # that closed the pty by exiting is already waiting to be reaped.
        for _ in range(200):
            try:
                if os.waitpid(pid, os.WNOHANG)[0]:
                    finish(status)
            except ChildProcessError:
                finish(status)
            time.sleep(0.01)

        try:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
        except (ProcessLookupError, OSError):
            pass
        try:
            os.waitpid(pid, 0)
        except ChildProcessError:
            pass
        finish(status)
finally:
    # The child either execs or exits with the parent's folder still in use.
    if os.getpid() == launcher_pid:
        remove_debug_log()
