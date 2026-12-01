#!/usr/bin/env bash
# Future operator entry point. Sourcing this file leaves the caller and services untouched.
val001_main() {
  set -euo pipefail
  local recovery_stages=VAL-DEDUP-WINDOW,FINAL-RUNTIME,RECOVERY-EXAMPLES
  local runtime_stages=FINAL-RUNTIME,RECOVERY-EXAMPLES
  local consolidated_stages=POSTGRES,MESSAGING-AGGREGATE,VAL-CONSUMERS,VAL-DEDUP-WINDOW,FINAL-RUNTIME,RECOVERY-EXAMPLES
  if [[ ( $# != 6 && $# != 8 ) || $1 != --execute || $2 != --authorized-head || $4 != --authorization ||
        -z $5 || ! -s ${!#} ]] ||
     [[ $# == 8 && ( $6 != --stages || ( $7 != "$recovery_stages" && $7 != "$consolidated_stages" && $7 != "$runtime_stages" ) ) ]]; then
    printf 'Usage: bash tests/integration/val001-run.sh --execute --authorized-head SHA --authorization REF [--stages {%s|%s|%s}] VAL-R5-EVIDENCE\n' "$recovery_stages" "$consolidated_stages" "$runtime_stages" >&2
    printf 'Separate runtime authorization and applicable VAL-R5 evidence are required.\n' >&2
    exit 64
  fi
  local expected_head=$3 authorization=$5
  local profile=full expected_projects=17 expected_limits=5
  if [[ $# == 8 ]]; then
    profile=$7
    if [[ $profile == "$consolidated_stages" ]]; then
      expected_projects=18
      expected_limits=6
    elif [[ $profile == "$runtime_stages" ]]; then
      expected_projects=2
      expected_limits=2
    else
      expected_projects=3
      expected_limits=3
    fi
  fi
  local preflight
  preflight=$(realpath -- "${!#}")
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

  # Every budget is supplied by the separate runtime authorization.
  local phase_limits=${VAL001_PHASE_SECONDS:-} grace=${VAL001_TERM_GRACE_SECONDS:-}
  local reserve=${VAL001_CLEANUP_RESERVE_SECONDS:-}
  local limits_pattern="^[1-9][0-9]{0,5}(,[1-9][0-9]{0,5}){$((expected_limits - 1))}$"
  if [[ ! $phase_limits =~ $limits_pattern ||
        ! $grace =~ ^[1-9][0-9]{0,3}$ || ! $reserve =~ ^[1-9][0-9]{0,5}$ ]] ||
     (( reserve <= grace + 2 )); then
    printf 'Required: %s VAL001_PHASE_SECONDS limits, VAL001_TERM_GRACE_SECONDS and VAL001_CLEANUP_RESERVE_SECONDS.\n' "$expected_limits" >&2
    exit 65
  fi
  if [[ $profile != full ]] &&
     [[ $max_age -gt 120 || ${JUNGLE_RUNTIME_TEST_POSTGRES_PORT-} != 24071 ||
        ${JUNGLE_RUNTIME_TEST_LOCALSTACK_PORT-} != 24072 ]]; then
    printf 'Selective stages require the reviewed port pair and VAL-R5 max age <=120s.\n' >&2
    exit 65
  fi
  if [[ $profile == "$consolidated_stages" ]] &&
     { [[ $phase_limits != 600,3600,600,900,1200,480 || $grace != 45 || $reserve != 180 ]] ||
       (( deadline - now <= 7560 || deadline - now > 7800 )); }; then
    printf 'Consolidated stages require the approved limits and execution window.\n' >&2
    exit 65
  fi
  if [[ $profile == "$runtime_stages" ]] &&
     { [[ $phase_limits != 1200,480 || $grace != 45 || $reserve != 180 ]] ||
       (( deadline - now <= 1860 || deadline - now > 2040 )); }; then
    printf 'Runtime stages require the approved limits and execution window.\n' >&2
    exit 65
  fi

  # Inventory failures must propagate even if the Docker command printed no IDs.
  val001_inventory() {
    local kind ids label="label=com.docker.compose.project=$1"
    for kind in container network volume; do
      if [[ $kind == container ]]; then
        ids=$(command docker container ls -aq --filter "$label") || return
      else
        ids=$(command docker "$kind" ls -q --filter "$label") || return
      fi
      printf '%s' "$ids"
    done
  }

  # The pinned legacy runners invoke Compose from Bash. Record an empty project
  # privately before its first up and reject any down without that ownership record.
  docker() {
    local project action inventory binding expected_binding
    if [[ $1 == compose ]]; then
      if [[ ${2-} != --project-name || ! ${3-} =~ ^jungle-imp-00[267]-[a-f0-9]{16}$ ]]; then
        printf 'Unexpected Compose invocation in VAL-001\n' >&2
        return 65
      fi
      project=$3
      if [[ $VAL001_SELECTED_PROFILE == "$runtime_stages" && $project != jungle-imp-007-* ]]; then
        printf 'Unexpected runtime Compose project: %s\n' "$project" >&2
        return 65
      fi
      if [[ $project == jungle-imp-002-* ]]; then
        [[ ${4-} == --file && ${5-} == compose.yaml ]] || return 65
        action=${6-}
      else
        [[ ${4-} == -f && ${5-} == compose.yaml && ${6-} == -f &&
          ${7-} == tests/integration/messaging/compose.yaml ]] || return 65
        action=${8-}
      fi
      case $action in
        up)
          if [[ $VAL001_SELECTED_PROFILE == "$consolidated_stages" || $VAL001_SELECTED_PROFILE == "$runtime_stages" ]]; then
            if [[ $project == jungle-imp-002-* ]]; then
              [[ $# == 12 && ${7-} == -d && ${8-} == --wait && ${9-} == --wait-timeout && ${10-} == 45 && ${11-} == --pull && ${12-} == missing ]] || return 65
            else
              [[ $# == 14 && ${9-} == -d && ${10-} == --wait && ${11-} == --wait-timeout && ${12-} == 60 && ${13-} == --pull ]] || return 65
              if [[ $project == jungle-imp-006-* ]]; then
                [[ ${14-} == missing ]] || return 65
              else
                [[ ${14-} == never ]] || return 65
              fi
            fi
            if [[ ${!#} == missing ]]; then set -- "${@:1:$(($#-1))}" never; fi
          fi
          inventory=$(val001_inventory "$project") || return
          [[ -z $inventory ]] || { printf 'Project already exists: %s\n' "$project" >&2; return 65; }
          (umask 077; set -o noclobber; : > "$VAL001_PROJECTS/$project") || return
          printf 'Owned Compose project %s\n' "$project"
          if [[ $VAL001_SELECTED_PROFILE == "$consolidated_stages" || $VAL001_SELECTED_PROFILE == "$runtime_stages" ]]; then
            command docker "$@" || return
            local id identity service image private_port host_port prefix=7
            local -a services=(postgres localstack)
            if [[ $project == jungle-imp-002-* ]]; then
              prefix=5
              services=(postgres)
            fi
            for service in "${services[@]}"; do
              if [[ $service == postgres ]]; then
                image=sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777
                private_port=5432 host_port=24071
              else
                image=sha256:8c9756bddc44625cd6e890f5e4bcc29b045eebe108b268482b848f4f832ec153
                private_port=4566 host_port=24072
              fi
              id=$(command docker "${@:1:prefix}" ps -q "$service") || return
              [[ $id =~ ^[a-f0-9]{64}$ ]] || return 65
              identity=$(command docker inspect --format '{{.Image}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' "$id") || return
              binding=$(command docker port "$id") || return
              [[ $identity == "$image $project $service" && $binding == "$private_port/tcp -> 127.0.0.1:$host_port" ]] || {
                printf 'Unexpected image, owner or binding for %s service %s\n' "$project" "$service" >&2
                return 65
              }
              printf 'Verified Compose dependency %s %s %s %s %s\n' "$project" "$service" "$id" "$image" "$binding"
            done
            return 0
          fi
          ;;
        down)
          [[ -f $VAL001_PROJECTS/$project ]] || {
            printf 'Unverified Compose ownership: %s\n' "$project" >&2
            return 65
          }
          ;;
        port)
          if [[ $VAL001_SELECTED_PROFILE != full && ( $project != jungle-imp-002-* || $VAL001_SELECTED_PROFILE == "$consolidated_stages" ) ]]; then
            local service port
            if [[ $project == jungle-imp-002-* ]]; then
              [[ $# == 8 ]] || return 65
              service=${7-} port=${8-}
            else
              if [[ $VAL001_SELECTED_PROFILE == "$consolidated_stages" || $VAL001_SELECTED_PROFILE == "$runtime_stages" ]]; then
                [[ $# == 10 ]] || return 65
              fi
              service=${9-} port=${10-}
            fi
            case "$service:$port" in
              postgres:5432) expected_binding=127.0.0.1:24071 ;;
              localstack:4566) [[ $project != jungle-imp-002-* ]] || return 65; expected_binding=127.0.0.1:24072 ;;
              *) return 65 ;;
            esac
            binding=$(command docker "$@") || return
            [[ $binding == "$expected_binding" ]] || {
              printf 'Unexpected binding for owned project %s service %s\n' "$project" "$service" >&2
              return 65
            }
            printf '%s\n' "$binding"
            return
          fi
          ;;
        config|ps|exec) ;;
        *) return 65 ;;
      esac
    fi
    command docker "$@"
  }

  val001_cleanup() {
    set -euo pipefail
    shopt -s nullglob
    # Compose only needs these placeholders to parse the configuration for down.
    export JUNGLE_DB_ADMIN_PASSWORD=unused JUNGLE_DB_MIGRATOR_PASSWORD=unused JUNGLE_DB_RUNTIME_PASSWORD=unused
    local marker project inventory pass repaired=0 count=0
    for pass in 1 2; do
      for marker in "$VAL001_PROJECTS"/*; do
        project=${marker##*/}
        [[ -f $marker && $project =~ ^jungle-imp-00[267]-[a-f0-9]{16}$ ]] || return 65
        inventory=$(val001_inventory "$project") || return
        if [[ -n $inventory ]]; then
          if [[ $pass == 2 ]]; then
            printf 'Owned resources remain: %s\n' "$project" >&2
            return 1
          fi
          printf 'Recovering residual resources for %s\n' "$project" >&2
          repaired=1
          if [[ $project == jungle-imp-002-* ]]; then
            docker compose --project-name "$project" --file compose.yaml down --volumes
          else
            docker compose --project-name "$project" -f compose.yaml -f tests/integration/messaging/compose.yaml down --volumes
          fi
          inventory=$(val001_inventory "$project") || return
          [[ -z $inventory ]] || return 1
        fi
        if [[ $pass == 2 ]]; then
          printf 'Verified no Compose resources for %s\n' "$project"
          count=$((count + 1))
        fi
      done
      if [[ $pass == 1 ]]; then sleep 1; fi
    done
    printf 'Verified Compose project inventory count=%s\n' "$count"
    if [[ ( $1 == 0 && $count != "$2" ) ||
          ( $VAL001_SELECTED_PROFILE == "$runtime_stages" && $count -gt $2 ) ]]; then
      printf 'Unexpected owned Compose inventory count: expected %s, got %s\n' "$2" "$count" >&2
      return 65
    fi
    # Recovery cannot convert a legacy runner's incomplete cleanup into PASS.
    return "$repaired"
  }

  export -f docker val001_inventory val001_cleanup
  export consolidated_stages runtime_stages
  exec python3 - "$deadline" "$phase_limits" "$grace" "$reserve" "$profile" "$expected_projects" <<'PY'
import datetime
import os
from pathlib import Path
import shlex
import signal
import stat
import subprocess
import sys
import tempfile
import time


def log(message):
    stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    print(f"{stamp} {message}", flush=True)


received_signal = None


def cancel(signum, _frame):
    global received_signal
    if received_signal is None:
        received_signal = signum


for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, cancel)


def members(leader):
    group, other = [], []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdecimal() or int(entry.name) == leader:
            continue
        try:
            fields = (entry / "stat").read_text().rpartition(") ")[2].split()
        except (FileNotFoundError, ProcessLookupError):
            continue
        if len(fields) > 3 and int(fields[3]) == leader and fields[0] not in ("Z", "X"):
            (group if int(fields[2]) == leader else other).append(int(entry.name))
    return group, other


def supervise(name, command, stop_at, final_at, *, cleanup=False):
    if time.monotonic() >= stop_at:
        log(f"{name} exit=124 reason=insufficient-approved-time")
        return 124, True
    log(f"{name} start command={shlex.join(command)}")
    # Keep the session leader unreaped while inspecting or signalling its group.
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL, start_new_session=True)
    pid = process.pid

    def state():
        exited = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
        try:
            group, other = members(pid)
        except OSError as error:
            log(f"{name} process inventory failed: {error}")
            group, other = [], None
        return exited, group, other

    def send(sig):
        log(f"{name} group={pid} signal={sig.name}")
        try:
            os.killpg(pid, sig)
        except ProcessLookupError:
            pass
        except PermissionError as error:
            log(f"{name} group signal failed: {error}")

    def settle(until):
        while time.monotonic() < until:
            exited, group, other = state()
            if exited and not group and other == []:
                return True
            time.sleep(0.05)
        exited, group, other = state()
        return bool(exited and not group and other == [])

    reason = None
    while reason is None:
        exited, group, other = state()
        if received_signal is not None and not cleanup:
            reason = f"interrupted-by-{signal.Signals(received_signal).name}"
        elif time.monotonic() >= stop_at:
            reason = "deadline"
        elif other != [] or (exited and group):
            reason = "unexpected-descendants"
        elif exited:
            status = process.wait()
            log(f"{name} end child_status={status} group={pid} descendants=none")
            return (status if status >= 0 else 128 - status), True
        else:
            time.sleep(0.05)

    send(signal.SIGTERM)
    graceful = settle(min(final_at - 1, time.monotonic() + term_grace))
    if not graceful:
        send(signal.SIGKILL)
    verified = graceful or settle(final_at)
    exited, group, other = state()
    child_status = process.wait() if exited else None
    log(f"{name} end reason={reason} child_status={child_status} group={pid} "
        f"remaining_group_pids={group} other_session_pids={other} cleanup_verified={verified}")
    return (128 + received_signal if reason.startswith("interrupted-by-") else 124), verified


deadline_epoch, phase_limits, grace, reserve, profile, expected_projects = sys.argv[1:]
term_grace = int(grace)
overall = time.monotonic() + (int(deadline_epoch) - time.time())
stage_cutoff = overall - int(reserve)
stages = [
    ("POSTGRES", ["bash", "tests/integration/run-postgres.sh"]),
    ("MESSAGING-AGGREGATE", ["bash", "tests/integration/messaging/run-aggregate.sh"]),
    ("VAL-CONSUMERS", ["bash", "tests/integration/messaging/run.sh", "VAL-CONSUMERS"]),
    ("VAL-DEDUP-WINDOW", ["bash", "tests/integration/messaging/run.sh", "VAL-DEDUP-WINDOW"]),
    ("FINAL-RUNTIME", ["env", "JUNGLE_VAL001_FINAL_RUNTIME=1", "bash", "tests/integration/runtime/run.sh"]),
]
recovery = ("RECOVERY-EXAMPLES", ["env", "JUNGLE_VAL001_RECOVERY_EXAMPLES=1", "bash", "tests/integration/runtime/run.sh"])
if profile == "VAL-DEDUP-WINDOW,FINAL-RUNTIME,RECOVERY-EXAMPLES":
    stages = stages[-2:] + [recovery]
elif profile == "POSTGRES,MESSAGING-AGGREGATE,VAL-CONSUMERS,VAL-DEDUP-WINDOW,FINAL-RUNTIME,RECOVERY-EXAMPLES":
    stages = stages + [recovery]
elif profile == "FINAL-RUNTIME,RECOVERY-EXAMPLES":
    stages = stages[-1:] + [recovery]
elif profile != "full":
    sys.exit("Unknown VAL-001 execution profile")

# Bind stages and cleanup to the same explicitly authorized local daemon.
socket = os.environ.get("VAL001_DOCKER_SOCKET", "")
try:
    local_socket = socket.startswith("/") and stat.S_ISSOCK(os.stat(socket).st_mode)
except OSError:
    local_socket = False
if not local_socket:
    sys.exit("VAL001_DOCKER_SOCKET must name the authorized local Unix socket")
os.environ["DOCKER_HOST"] = f"unix://{os.path.realpath(socket)}"
os.environ.pop("DOCKER_CONTEXT", None)
os.environ.pop("BASH_ENV", None)
os.environ.pop("ENV", None)
os.environ.pop("JUNGLE_VAL001_FINAL_RUNTIME", None)
os.environ.pop("JUNGLE_VAL001_RECOVERY_EXAMPLES", None)
os.environ["VAL001_SELECTED_PROFILE"] = profile

with tempfile.TemporaryDirectory(prefix="jungle-val001-projects-", dir="/tmp") as registry:
    os.environ["VAL001_PROJECTS"] = registry
    status, verified = 0, True
    try:
        for (name, command), limit in zip(stages, map(int, phase_limits.split(",")), strict=True):
            if received_signal is not None:
                status = 128 + received_signal
                break
            now = time.monotonic()
            stop_at = min(now + limit, stage_cutoff) - term_grace - 1
            if name == "VAL-DEDUP-WINDOW" and stop_at - now <= 300:
                log(f"{name} exit=124 reason=insufficient-approved-time")
                status = 124
                break
            status, verified = supervise(name, command, stop_at, min(stage_cutoff, stop_at + term_grace + 1))
            if status:
                break
    finally:
        result, cleanup_verified = supervise("COMPOSE-CLEANUP",
                                           ["bash", "-c", 'val001_cleanup "$1" "$2"', "_", str(status), expected_projects],
                                           overall - term_grace - 1, overall, cleanup=True)
        log(f"VAL-001 stages_exit={status} stage_descendants_verified={verified} "
            f"compose_cleanup_exit={result} cleanup_descendants_verified={cleanup_verified} wrapper_signal={received_signal}")
    sys.exit(status or (128 + received_signal if received_signal is not None else 0)
             or result or (0 if verified and cleanup_verified else 1))
PY
}
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  val001_main "$@"
fi
