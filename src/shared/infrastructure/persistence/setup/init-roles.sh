#!/usr/bin/env bash
# Sourced by the official image only when initializing the mission-owned volume.
docker_process_sql <<'SQL'
\getenv migrator_password JUNGLE_DB_MIGRATOR_PASSWORD
\getenv runtime_password JUNGLE_DB_RUNTIME_PASSWORD
CREATE ROLE jungle_migrator LOGIN PASSWORD :'migrator_password';
CREATE ROLE jungle_runtime LOGIN PASSWORD :'runtime_password';
REVOKE ALL ON DATABASE jungle_imp_002 FROM PUBLIC;
GRANT CONNECT ON DATABASE jungle_imp_002 TO jungle_migrator, jungle_runtime;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA jungle AUTHORIZATION jungle_migrator;
GRANT USAGE ON SCHEMA jungle TO jungle_runtime;
SQL
