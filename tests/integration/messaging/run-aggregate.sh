#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."

phases=(
  R2-RECOVERY R2-HEARTBEAT TECH-D01 INBOX CONSUMERS C8 ACK-FAILURE
  OUTAGE CROSS PUBLISHERS REARM CLAIM SEND-MARK
)
failed=0
for phase in "${phases[@]}"; do
  printf 'Aggregate phase %s start\n' "$phase"
  if bash tests/integration/messaging/run.sh "$phase"; then
    printf 'Aggregate phase %s exit 0\n' "$phase"
  else
    result=$?
    printf 'Aggregate phase %s exit %s\n' "$phase" "$result" >&2
    failed=1
  fi
done
printf 'Aggregate exit %s\n' "$failed"
exit "$failed"
