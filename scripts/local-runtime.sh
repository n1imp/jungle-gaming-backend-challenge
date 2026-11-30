#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

project=${JUNGLE_RUNTIME_PROJECT:-}
if [[ ! $project =~ ^jungle-imp-007-[a-f0-9]{16}$ ]]; then
  printf 'Set JUNGLE_RUNTIME_PROJECT to the owned disposable project name\n' >&2
  exit 64
fi
compose=(docker compose --project-name "$project" -f compose.yaml -f tests/integration/messaging/compose.yaml)
label="label=com.docker.compose.project=$project"

inventory_empty() {
  local containers networks volumes
  containers=$(docker container ls -aq --filter "$label") || return 2
  networks=$(docker network ls -q --filter "$label") || return 2
  volumes=$(docker volume ls -q --filter "$label") || return 2
  [[ -z $containers && -z $networks && -z $volumes ]]
}

configuration() {
  local postgres broker
  postgres=$("${compose[@]}" port postgres 5432)
  broker=$("${compose[@]}" port localstack 4566)
  [[ $postgres =~ ^127\.0\.0\.1:[0-9]+$ && $broker =~ ^127\.0\.0\.1:[0-9]+$ ]]
  [[ ${JUNGLE_DB_MIGRATOR_PASSWORD:-} =~ ^[a-f0-9]{48}$ && ${JUNGLE_DB_RUNTIME_PASSWORD:-} =~ ^[a-f0-9]{48}$ ]]
  export JUNGLE_DB_MIGRATION_URL="postgresql://jungle_migrator:$JUNGLE_DB_MIGRATOR_PASSWORD@$postgres/jungle_imp_002"
  export JUNGLE_DB_RUNTIME_URL="postgresql://jungle_runtime:$JUNGLE_DB_RUNTIME_PASSWORD@$postgres/jungle_imp_002"
  export JUNGLE_SQS_ENDPOINT="http://$broker"
}

case "${1:-}:$#" in
  up:1)
    inventory_empty || { printf 'Project resources already exist or cannot be inspected\n' >&2; exit 1; }
    "${compose[@]}" config --quiet
    "${compose[@]}" up -d --wait --wait-timeout 60 --pull missing
    printf 'Started owned disposable project %s\n' "$project"
    ;;
  migrate:1)
    configuration
    exec bun run db:up
    ;;
  provision:1)
    configuration
    exec bun scripts/provision-local-sqs.ts
    ;;
  run:2)
    configuration
    exec bun src/main.ts "$2"
    ;;
  down:1)
    "${compose[@]}" down --volumes
    inventory_empty || { printf 'Owned cleanup could not be verified for %s\n' "$project" >&2; exit 1; }
    printf 'Owned cleanup verified for %s\n' "$project"
    ;;
  *)
    printf 'Usage: bash scripts/local-runtime.sh up|migrate|provision|run ROLE|down\n' >&2
    exit 64
    ;;
esac
