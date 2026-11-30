#!/usr/bin/env bash
# Future operator entry point. Sourcing this file leaves the caller and services untouched.
val001_main() (
  set -euo pipefail
  if [[ $# != 6 || $1 != --execute || $2 != --authorized-head || $4 != --authorization || -z $5 || ! -s $6 ]]; then
    printf 'Usage: bash tests/integration/val001-run.sh --execute --authorized-head SHA --authorization REF VAL-R5-EVIDENCE\n' >&2
    printf 'Separate runtime authorization and applicable VAL-R5 evidence are required.\n' >&2
    exit 64
  fi
  local expected_head=$3 authorization=$5
  local preflight
  preflight=$(realpath -- "$6")
  cd "$(dirname "${BASH_SOURCE[0]}")/../.."
  local head tree preflight_digest
  head=$(git rev-parse HEAD)
  tree=$(git rev-parse 'HEAD^{tree}')
  [[ $expected_head == "$head" && -z $(git status --porcelain) ]] || {
    printf 'Authorized head must match the clean checkout.\n' >&2
    exit 65
  }
  # The operator supplies the digest and limits from the future execution authorization.
  local expected_digest=${VAL001_R5_SHA256:-} max_age=${VAL001_R5_MAX_AGE_SECONDS:-}
  local deadline=${VAL001_DEADLINE_UTC_EPOCH:-}
  if [[ ! $expected_digest =~ ^[a-f0-9]{64}$ || ! $max_age =~ ^[1-9][0-9]{0,8}$ ||
        ! $deadline =~ ^[1-9][0-9]{9}$ || ! -s /etc/machine-id ]]; then
    printf 'Required: VAL001_R5_SHA256, VAL001_R5_MAX_AGE_SECONDS, VAL001_DEADLINE_UTC_EPOCH and host identity.\n' >&2
    exit 65
  fi
  if ! grep -Eq '^VAL-R5 PASS samples=(7[5-9]|[89][0-9]|[1-9][0-9]{2,}) elapsed=(1(6[5-9]|7[0-9])\.[0-9]+|180\.0+)s$' "$preflight" ||
     [[ $(grep -c '^VAL-R5 PASS' "$preflight") != 1 ]] || grep -q '^VAL-R5 FAIL' "$preflight"; then
    printf 'Applicable VAL-R5 PASS transcript required.\n' >&2
    exit 65
  fi
  preflight_digest=$(sha256sum < "$preflight")
  local host now finished expected_marker
  local -a markers
  host=$(sha256sum < /etc/machine-id)
  mapfile -t markers < <(grep '^VAL-001-R5 ' "$preflight")
  expected_marker="VAL-001-R5 head=$head host_sha256=${host%% *} finished_epoch="
  finished=${markers[0]-}
  finished=${finished#"$expected_marker"}
  now=$(date -u +%s)
  if [[ ${preflight_digest%% *} != "$expected_digest" || ${#markers[@]} != 1 ||
        ! $finished =~ ^[1-9][0-9]{9}$ ]] || (( finished > now || now - finished > max_age || deadline - now <= 300 )); then
    printf 'VAL-R5 transcript digest, head, host, freshness or execution deadline is invalid.\n' >&2
    exit 65
  fi
  printf 'VAL-001 head=%s tree=%s authorization=%s VAL-R5_sha256=%s preflight_finished_epoch=%s deadline_epoch=%s\n' \
    "$head" "$tree" "$authorization" "$expected_digest" "$finished" "$deadline"

  run_phase() {
    local name=$1 status remaining
    shift
    remaining=$((deadline - $(date -u +%s)))
    if (( remaining <= 0 )) || { [[ $name == VAL-DEDUP-WINDOW ]] && (( remaining <= 300 )); }; then
      printf '%s exit=124 reason=insufficient-approved-time\n' "$name" >&2
      return 124
    fi
    printf '%s start=%s command=' "$name" "$(date -u +%FT%TZ)"
    printf ' %q' "$@"
    printf '\n'
    if timeout --signal=TERM "${remaining}s" "$@"; then status=0; else status=$?; fi
    printf '%s end=%s exit=%s\n' "$name" "$(date -u +%FT%TZ)" "$status"
    return "$status"
  }

  run_phase POSTGRES bash tests/integration/run-postgres.sh
  run_phase MESSAGING-AGGREGATE bash tests/integration/messaging/run-aggregate.sh
  run_phase VAL-CONSUMERS bash tests/integration/messaging/run.sh VAL-CONSUMERS
  run_phase VAL-DEDUP-WINDOW bash tests/integration/messaging/run.sh VAL-DEDUP-WINDOW
  run_phase FINAL-RUNTIME env JUNGLE_VAL001_FINAL_RUNTIME=1 bash tests/integration/runtime/run.sh
)
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  val001_main "$@"
fi
