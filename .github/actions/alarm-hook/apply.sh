#!/usr/bin/env bash
# Applies alarm-hook.cfn.yml, beside this file, as the stack STACK_NAME. The
# action (action.yml) sets each input in the environment. The parameters go
# to aws in a file only this user may read, under the runner's temporary
# folder, so the key is in no command's arguments. The file is removed
# whether the apply passes or fails. Every parameter is passed, an empty
# FallbackTopicArn or FallbackEmail too: deploy keeps a stack's previous
# value for one it is not given, so a fallback the caller removed would stay,
# and so would parameter names the caller has gone back from.
#
# The hook's URL and key come as values, or as the names of two Parameter
# Store parameters, each pair whole and never both. Given the names, it asks
# Parameter Store whether both exist, by name alone, so no value is read.
set -euo pipefail

if [ -n "${HOOK_URL_PARAMETER:-}${HOOK_KEY_PARAMETER:-}" ]; then
  if [ -n "${HOOK_URL:-}${HOOK_KEY:-}" ] || [ -z "${HOOK_URL_PARAMETER:-}" ] || [ -z "${HOOK_KEY_PARAMETER:-}" ]; then
    echo "Give hook-url and hook-key, or hook-url-parameter and hook-key-parameter, each pair whole and not both." >&2
    exit 1
  fi
  if [ "$HOOK_URL_PARAMETER" = "$HOOK_KEY_PARAMETER" ]; then
    echo "hook-url-parameter and hook-key-parameter name the same parameter. Give the URL's and the key's names." >&2
    exit 1
  fi
  # JSON, not text: text output applies the query to each page, and a filtered
  # describe can split its matches over pages, so the count would be per page.
  found="$(aws ssm describe-parameters \
    --parameter-filters "Key=Name,Option=Equals,Values=$HOOK_URL_PARAMETER,$HOOK_KEY_PARAMETER" \
    --query 'length(Parameters)' --output json)"
  if [ "$found" != 2 ]; then
    echo "The hook's URL and key are not both in Parameter Store yet, so the alarm hook's stack is not applied."
    exit 0
  fi
elif [ -z "${HOOK_URL:-}" ] || [ -z "${HOOK_KEY:-}" ]; then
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
         ("FallbackEmail", "FALLBACK_EMAIL"), ("HookUrlParameter", "HOOK_URL_PARAMETER"),
         ("HookKeyParameter", "HOOK_KEY_PARAMETER")]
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
