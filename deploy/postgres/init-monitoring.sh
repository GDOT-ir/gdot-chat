#!/bin/sh
# PERF-14 (Option 2): PostgreSQL monitoring bootstrap.
#
#  * Enables the pg_stat_statements extension (needs shared_preload_libraries=pg_stat_statements,
#    which deploy/docker-compose.prod.yml sets).
#  * When POSTGRES_EXPORTER_PASSWORD is non-empty, creates or updates the dedicated
#    least-privilege monitoring role (${POSTGRES_EXPORTER_USER:-gdot_exporter}) used by
#    postgres_exporter. The role gets LOGIN and membership in pg_monitor only, and every
#    privilege on the public schema tables/sequences/functions is revoked from it, so it can
#    read database statistics but can never read or write application tables.
#
# The password is never placed on a command line (visible in `ps`): psql reads it from the
# container environment with \getenv, and the role statements are built server-side with
# format(%I/%L) so both the role name and the password are quoted safely.
#
# The postgres image runs this file automatically ONLY when the pgdata volume is first
# initialized. For an existing volume, run it manually (it is idempotent and safe to repeat):
#   docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod \
#     exec -T postgres sh /docker-entrypoint-initdb.d/10-init-monitoring.sh
# (then restart postgres_exporter if it was already running with the old credentials).
set -eu

: "${POSTGRES_USER:=gdot}"
: "${POSTGRES_DB:=gdotchat}"
: "${POSTGRES_EXPORTER_USER:=gdot_exporter}"
: "${POSTGRES_EXPORTER_PASSWORD:=}"
export POSTGRES_EXPORTER_USER POSTGRES_EXPORTER_PASSWORD

run_sql() {
  psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" "$@"
}

run_sql -q <<'SQL'
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
SQL
echo "init-monitoring: pg_stat_statements extension is enabled in database ${POSTGRES_DB}"

if [ -z "$POSTGRES_EXPORTER_PASSWORD" ]; then
  echo "init-monitoring: POSTGRES_EXPORTER_PASSWORD is empty; skipping monitoring role"
  exit 0
fi

case "$POSTGRES_EXPORTER_USER" in
  *[!A-Za-z0-9_]* | [0-9]* | '')
    echo "init-monitoring: POSTGRES_EXPORTER_USER must match [A-Za-z_][A-Za-z0-9_]*" >&2
    exit 1
    ;;
esac

if [ "$POSTGRES_EXPORTER_USER" = "$POSTGRES_USER" ] || [ "$POSTGRES_EXPORTER_USER" = "postgres" ]; then
  echo "init-monitoring: POSTGRES_EXPORTER_USER must not be the application or superuser role" >&2
  exit 1
fi

run_sql -q <<'SQL'
\getenv exporter_user POSTGRES_EXPORTER_USER
\getenv exporter_password POSTGRES_EXPORTER_PASSWORD

SELECT format('CREATE ROLE %I', :'exporter_user')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'exporter_user')
\gexec

-- Least privilege: login only, no superuser/createdb/createrole/replication/bypassrls,
-- small connection cap so monitoring can never starve the API of connections.
SELECT format(
  'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT 5 PASSWORD %L',
  :'exporter_user', :'exporter_password')
\gexec

-- Drop any elevated predefined-role memberships, then grant statistics access only.
SELECT format('REVOKE %I FROM %I', r.rolname, :'exporter_user')
  FROM pg_auth_members m
  JOIN pg_roles r ON r.oid = m.roleid
  JOIN pg_roles u ON u.oid = m.member
 WHERE u.rolname = :'exporter_user' AND r.rolname <> 'pg_monitor'
\gexec
SELECT format('GRANT pg_monitor TO %I', :'exporter_user')
\gexec

-- Never read or write application data.
SELECT format('REVOKE ALL ON SCHEMA public FROM %I', :'exporter_user')
\gexec
SELECT format('REVOKE CREATE ON SCHEMA public FROM %I', :'exporter_user')
\gexec
SELECT format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', :'exporter_user')
\gexec
SELECT format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', :'exporter_user')
\gexec
SELECT format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', :'exporter_user')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', :'exporter_user')
\gexec

-- Future tables created by the application owner must not become readable either.

-- Schema usage is needed only to resolve names; grant it back explicitly (no CREATE).
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'exporter_user')
\gexec
SQL

echo "init-monitoring: monitoring role ${POSTGRES_EXPORTER_USER} is configured (pg_monitor only)"
