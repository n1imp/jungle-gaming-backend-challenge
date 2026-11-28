#!/usr/bin/env bash
set -euo pipefail

# Only this invocation owns these resources. Publish PostgreSQL on a fresh loopback port.
run_id=$(openssl rand -hex 8)
project="jungle-imp-002-${run_id}"
export JUNGLE_DB_ADMIN_PASSWORD=$(openssl rand -hex 24)
export JUNGLE_DB_MIGRATOR_PASSWORD=$(openssl rand -hex 24)
export JUNGLE_DB_RUNTIME_PASSWORD=$(openssl rand -hex 24)

compose=(docker compose --project-name "$project" --file compose.yaml)
if [[ -n $(docker ps -aq --filter "label=com.docker.compose.project=$project") ||
      -n $(docker volume ls -q --filter "label=com.docker.compose.project=$project") ||
      -n $(docker network ls -q --filter "label=com.docker.compose.project=$project") ]]; then
  echo "Disposable project already exists: $project" >&2
  exit 1
fi
cleanup() {
  local result=$?
  trap - EXIT
  if ! "${compose[@]}" down --volumes; then result=1; fi
  if [[ -n $(docker ps -aq --filter "label=com.docker.compose.project=$project") ||
        -n $(docker volume ls -q --filter "label=com.docker.compose.project=$project") ||
        -n $(docker network ls -q --filter "label=com.docker.compose.project=$project") ]]; then
    echo "Resource cleanup incomplete: $project" >&2
    result=1
  else
    echo "No remaining containers, volumes or networks for $project"
  fi
  exit "$result"
}
trap cleanup EXIT

"${compose[@]}" config --quiet
"${compose[@]}" up -d --wait --wait-timeout 45 --pull missing
endpoint=$("${compose[@]}" port postgres 5432)
echo "Disposable project $project; PostgreSQL endpoint $endpoint"
"${compose[@]}" exec -T postgres postgres --version
"${compose[@]}" exec -T postgres sh -c '
  PGPASSWORD="$POSTGRES_PASSWORD" psql -XAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d jungle_imp_002 \
    -c "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method NOT IN ('\''scram-sha-256'\'') OR error IS NOT NULL"
' | { read -r invalid; echo "Non-SCRAM or invalid authentication rules: $invalid"; [[ $invalid == 0 ]]; }
export JUNGLE_DB_MIGRATION_URL="postgresql://jungle_migrator:${JUNGLE_DB_MIGRATOR_PASSWORD}@$endpoint/jungle_imp_002"
export JUNGLE_DB_RUNTIME_URL="postgresql://jungle_runtime:${JUNGLE_DB_RUNTIME_PASSWORD}@$endpoint/jungle_imp_002"

verify_table_count() {
  "${compose[@]}" exec -T postgres sh -c '
    PGPASSWORD="$JUNGLE_DB_MIGRATOR_PASSWORD" psql -XAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U jungle_migrator -d jungle_imp_002 \
      -c "SELECT count(*) FROM pg_tables WHERE schemaname = '\''jungle'\'' AND tablename <> '\''schema_migrations'\''"
  ' | { read -r count; echo "Product tables after migration: $count"; [[ $count == "$1" ]]; }
}

bun run db:up
verify_table_count 7
bun run db:down --disposable
verify_table_count 0
bun run db:up
verify_table_count 7
bun test tests/integration "$@"
