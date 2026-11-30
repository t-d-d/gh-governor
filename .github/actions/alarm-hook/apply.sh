#!/usr/bin/env bash
# Applies alarm-hook.cfn.yml, beside this file, as the stack STACK_NAME. The
# action (action.yml) sets each input in the environment. The parameters go
# to aws in a file only this user may read, under the runner's temporary
# folder, so the key is in no command's arguments. The file is removed
# whether the apply passes or fails. Every parameter is passed, an empty
# FallbackTopicArn or FallbackEmail too: deploy keeps a stack's previous
# value for one it is not given, so a fallback the caller removed would stay.
set -euo pipefail

if [ -z "${HOOK_URL:-}" ] || [ -z "${HOOK_KEY:-}" ]; then
  echo "No hook URL or key yet, so the alarm hook's stack is not applied."
  exit 0
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
params="$(umask 077 && mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/alarm-hook-params.XXXXXX")"
trap 'rm -f "$params"' EXIT

python3 -I -c '
import json, os, sys
names = [("TopicArn", "TOPIC_ARN"), ("HookUrl", "HOOK_URL"), ("HookKey", "HOOK_KEY"),
         ("Label", "LABEL"), ("FallbackTopicArn", "FALLBACK_TOPIC_ARN"),
         ("FallbackEmail", "FALLBACK_EMAIL")]
params = [{"ParameterKey": key, "ParameterValue": os.environ.get(env, "")} for key, env in names]
with open(sys.argv[1], "w") as f:
    json.dump(params, f)
' "$params"

aws cloudformation deploy \
  --template-file "$here/alarm-hook.cfn.yml" \
  --stack-name "${STACK_NAME:-alarm-hook}" \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "file://$params"
