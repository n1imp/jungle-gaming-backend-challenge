#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."

owner="jungle-imp-006-$(openssl rand -hex 8)"
export JUNGLE_MESSAGING_DISPOSABLE="$owner"
export JUNGLE_DB_ADMIN_PASSWORD=$(openssl rand -hex 24)
export JUNGLE_DB_MIGRATOR_PASSWORD=$(openssl rand -hex 24)
export JUNGLE_DB_RUNTIME_PASSWORD=$(openssl rand -hex 24)
compose=(docker compose --project-name "$owner" -f compose.yaml -f tests/integration/messaging/compose.yaml)
label="label=com.docker.compose.project=$owner"
owned_absent() {
  [[ -z $(docker container ls -aq --filter "$label") &&
     -z $(docker network ls -q --filter "$label") &&
     -z $(docker volume ls -q --filter "$label") ]]
}
owned_absent
cleanup() {
  local result=$?
  trap - EXIT
  "${compose[@]}" down --volumes || result=1
  if owned_absent; then
    printf 'Owned cleanup verified for %s\n' "$owner"
  else
    printf 'Owned cleanup incomplete for %s\n' "$owner" >&2
    result=1
  fi
  printf 'Messaging runner exit %s\n' "$result"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
"${compose[@]}" config --quiet
"${compose[@]}" up -d --wait --wait-timeout 60 --pull missing
database=$("${compose[@]}" port postgres 5432)
broker=$("${compose[@]}" port localstack 4566)
[[ $database =~ ^127\.0\.0\.1:[0-9]+$ && $broker =~ ^127\.0\.0\.1:[0-9]+$ ]]
printf 'Project %s PostgreSQL %s SQS %s\n' "$owner" "$database" "$broker"
docker container ls --filter "$label" --format '{{.ID}} {{.Image}} {{.Names}}'
docker network ls --filter "$label" --format '{{.ID}} {{.Name}}'
docker volume ls --filter "$label" --format '{{.Name}}'
"${compose[@]}" exec -T postgres postgres --version
curl -fsS --max-time 5 "http://$broker/_localstack/health" |
  bun -e 'const h = await new Response(Bun.stdin.stream()).json(); if (h.version !== "4.8.1" || h.services.sqs !== "running") process.exit(1); console.log("LocalStack", h.version, h.edition, h.services.sqs);'
export JUNGLE_DB_MIGRATION_URL="postgresql://jungle_migrator:${JUNGLE_DB_MIGRATOR_PASSWORD}@$database/jungle_imp_002"
export JUNGLE_DB_RUNTIME_URL="postgresql://jungle_runtime:${JUNGLE_DB_RUNTIME_PASSWORD}@$database/jungle_imp_002"
export JUNGLE_SQS_TEST_ENDPOINT="http://$broker"
export JUNGLE_MESSAGING_POSTGRES_ID=$("${compose[@]}" ps -q postgres)

tables() {
  local count
  count=$("${compose[@]}" exec -T postgres sh -c '
    PGPASSWORD="$JUNGLE_DB_MIGRATOR_PASSWORD" psql -XAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U jungle_migrator -d jungle_imp_002 \
      -c "SELECT count(*) FROM pg_tables WHERE schemaname = '\''jungle'\'' AND tablename <> '\''schema_migrations'\''"
  ')
  printf 'Product tables %s (expected %s)\n' "$count" "$1"
  [[ $count == "$1" ]]
}
bun run db:up
tables 7
bun run db:down --disposable
tables 0
bun run db:up
tables 7
bun tests/integration/messaging/acceptance.ts "$@"
