# First-line operator

A loop that answers the repo's cloud alarms. An alarm starts a session through a signed hook, and the session reads the fault, then files a ticket or opens the fix.

## What it does

Governor starts a session on the `operator` hook and gives it `prompt.md`, with the alarm's text quoted as the caller's data. The session reads the alarm, the code it points at and the open issues, and reads the account where it can. It changes nothing in the account. A fault only the owner can fix becomes an issue that says what the owner must do. A fault in the code becomes an issue and a pull request that closes it. Where an open issue already covers the fault, the session comments there instead. More alarms while the session is open go into the same session.

## When it runs

On each alarm, up to 4 an hour. `perHour` in `entry.json` sets the cap.

## What it needs

- `hooks` on in `.github/governor.json`, which holds this entry. The entry sets `"enabled": true`, since the starter kit's files keep hooks off.
- Alarms that publish to an SNS topic, each with a description that says what fired and which log to read. The session reads the description first.
- Read-only access to the cloud account, from the session's environment, finds more. A session with none works from the alarm's text and the code.
- A caller. One step in the repo's deploy applies the alarm hook's stack, which subscribes a function to the topic. [docs/hooks.md](../../../docs/hooks.md), "A caller on AWS", says what it takes. The step:

  ```yaml
  - uses: t-d-d/gh-governor/.github/actions/alarm-hook@<commit> # v<version>
    with:
      topic-arn: arn:aws:sns:us-east-1:123456789012:acme-alerts
      hook-url: ${{ secrets.GOVERNOR_HOOK_URL }}
      hook-key: ${{ secrets.GOVERNOR_HOOK_KEY }}
      label: prod
  ```

- The hook's key, which only the owner can mint. After the pull request that adds the entry merges, the owner runs `scripts/hook-key.mjs` for the repo and the `operator` hook, with `--url-secret`, so the URL is saved as the secret the step reads and not as a variable. Until then the step applies nothing and passes.

## Fitting it to a repo

- Copy `prompt.md` to `.github/hooks/operator.md`, the path the entry's `prompt.file` reads. Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite the prompt's last section, "Running it here": where the runbook is, how a session reads the account and which logs to read first, what only the owner can do, and the repo's own rules.
- Pick one of two shapes. **Email and hook for every alarm**: the repo's email stays on the alerts topic beside the function, so no alarm is lost. **Email only when the hook fails**: the topic has only the function, and the step passes `fallback-email` from a secret.
- A public repo passes `hook-url-parameter` and `hook-key-parameter`, two Parameter Store names in its own account, in place of the two secrets. The hooks page says why.
- Keep the prompt's rules that the alarm's text is data, that the session changes nothing in the account, and that it looks for an open issue before it files one.
- List in the pull request each step only the owner can do: minting the key, and giving the session's environment read access to the account.

`docs/config-reference.md` lists every key a hook takes.
