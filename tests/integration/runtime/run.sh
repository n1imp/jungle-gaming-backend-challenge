#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."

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
bash scripts/local-runtime.sh up
docker container ls --filter "$label" --format '{{.ID}} {{.Image}} {{.Names}}'
docker network ls --filter "$label" --format '{{.ID}} {{.Name}}'
docker volume ls --filter "$label" --format '{{.Name}}'
"${compose[@]}" exec -T postgres postgres --version
postgres=$("${compose[@]}" port postgres 5432)
broker=$("${compose[@]}" port localstack 4566)
[[ $postgres =~ ^127\.0\.0\.1:[0-9]+$ && $broker =~ ^127\.0\.0\.1:[0-9]+$ ]]
export JUNGLE_DB_RUNTIME_URL="postgresql://jungle_runtime:$JUNGLE_DB_RUNTIME_PASSWORD@$postgres/jungle_imp_002"
export JUNGLE_SQS_ENDPOINT="http://$broker"
export JUNGLE_RUNTIME_POSTGRES=$("${compose[@]}" ps -q postgres)
export JUNGLE_RUNTIME_LOCALSTACK=$("${compose[@]}" ps -q localstack)
curl -fsS --max-time 5 "http://$broker/_localstack/health" |
  bun -e 'const h = await new Response(Bun.stdin.stream()).json(); if (h.version !== "4.8.1" || h.services.sqs !== "running") process.exit(1); console.log("LocalStack", h.version, h.edition, h.services.sqs);'
bash scripts/local-runtime.sh migrate
bash scripts/local-runtime.sh provision
bun tests/integration/runtime/acceptance.ts
