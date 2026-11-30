#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."

# Keep both sockets open during selection so the kernel assigns distinct ports.
# Docker owns the actual reservation. A collision during startup fails this run.
if [[ -v JUNGLE_RUNTIME_TEST_POSTGRES_PORT || -v JUNGLE_RUNTIME_TEST_LOCALSTACK_PORT ]]; then
  postgres_port="${JUNGLE_RUNTIME_TEST_POSTGRES_PORT-}"
  localstack_port="${JUNGLE_RUNTIME_TEST_LOCALSTACK_PORT-}"
else
ports=$(python3 - <<'PY'
from socket import AF_INET, SOCK_STREAM, socket

with socket(AF_INET, SOCK_STREAM) as postgres, socket(AF_INET, SOCK_STREAM) as localstack:
    postgres.bind(("127.0.0.1", 0))
    localstack.bind(("127.0.0.1", 0))
    print(postgres.getsockname()[1], localstack.getsockname()[1])
PY
)
read -r postgres_port localstack_port <<< "$ports"
fi
if [[ ! $postgres_port =~ ^[1-9][0-9]{3,4}$ || ! $localstack_port =~ ^[1-9][0-9]{3,4}$ ]] ||
   (( postgres_port < 1024 || postgres_port > 65535 ||
      localstack_port < 1024 || localstack_port > 65535 || postgres_port == localstack_port )); then
  printf 'Invalid or duplicate runtime test ports\n' >&2
  exit 1
fi
export JUNGLE_RUNTIME_TEST_POSTGRES_PORT="$postgres_port"
export JUNGLE_RUNTIME_TEST_LOCALSTACK_PORT="$localstack_port"

export JUNGLE_RUNTIME_PROJECT="jungle-imp-007-$(openssl rand -hex 8)"
export JUNGLE_DB_ADMIN_PASSWORD=$(openssl rand -hex 24)
export JUNGLE_DB_MIGRATOR_PASSWORD=$(openssl rand -hex 24)
export JUNGLE_DB_RUNTIME_PASSWORD=$(openssl rand -hex 24)
compose=(docker compose --project-name "$JUNGLE_RUNTIME_PROJECT" -f compose.yaml -f tests/integration/messaging/compose.yaml)
label="label=com.docker.compose.project=$JUNGLE_RUNTIME_PROJECT"

containers=$(docker container ls -aq --filter "$label")
networks=$(docker network ls -q --filter "$label")
volumes=$(docker volume ls -q --filter "$label")
[[ -z $containers && -z $networks && -z $volumes ]]
cleanup() {
  local result=$?
  trap - EXIT
  bash scripts/local-runtime.sh down || result=1
  printf 'Runtime runner exit %s\n' "$result"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
"${compose[@]}" config --quiet
"${compose[@]}" up -d --wait --wait-timeout 60 --pull never
docker container ls --filter "$label" --format '{{.ID}} {{.Image}} {{.Names}}'
docker network ls --filter "$label" --format '{{.ID}} {{.Name}}'
docker volume ls --filter "$label" --format '{{.Name}}'
"${compose[@]}" exec -T postgres postgres --version
postgres=$("${compose[@]}" port postgres 5432)
broker=$("${compose[@]}" port localstack 4566)
[[ $postgres == "127.0.0.1:$postgres_port" && $broker == "127.0.0.1:$localstack_port" ]] ||
  { printf 'Runtime test endpoint differs from its requested loopback binding\n' >&2; exit 1; }
JUNGLE_RUNTIME_POSTGRES=$("${compose[@]}" ps -q postgres)
JUNGLE_RUNTIME_LOCALSTACK=$("${compose[@]}" ps -q localstack)
export JUNGLE_RUNTIME_POSTGRES JUNGLE_RUNTIME_LOCALSTACK
for service in postgres localstack; do
  if [[ $service == postgres ]]; then
    id=$JUNGLE_RUNTIME_POSTGRES
    binding="5432/tcp -> $postgres"
  else
    id=$JUNGLE_RUNTIME_LOCALSTACK
    binding="4566/tcp -> $broker"
  fi
  [[ $id =~ ^[0-9a-f]{64}$ ]] &&
    [[ $(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' "$id") == "$JUNGLE_RUNTIME_PROJECT $service" ]] &&
    [[ $(docker port "$id") == "$binding" ]] ||
    { printf 'Unexpected runtime test container or binding for %s\n' "$service" >&2; exit 1; }
  printf 'Owned dependency binding %s %s %s\n' "$service" "${id:0:12}" "$binding"
done
export JUNGLE_DB_RUNTIME_URL="postgresql://jungle_runtime:$JUNGLE_DB_RUNTIME_PASSWORD@$postgres/jungle_imp_002"
export JUNGLE_SQS_ENDPOINT="http://$broker"
curl -fsS --max-time 5 "http://$broker/_localstack/health" |
  bun -e 'const h = await new Response(Bun.stdin.stream()).json(); if (h.version !== "4.8.1" || h.services.sqs !== "running") process.exit(1); console.log("LocalStack", h.version, h.edition, h.services.sqs);'
bash scripts/local-runtime.sh migrate
bash scripts/local-runtime.sh provision
bun tests/integration/runtime/acceptance.ts
