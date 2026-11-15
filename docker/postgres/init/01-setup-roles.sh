#!/bin/sh
# Runs once, the first time the local Postgres volume is created.
# Creates the dev database and the test database with the same role setup.
set -eu

for db in "$GYM_DB_NAME" "$GYM_TEST_DB_NAME"; do
  echo "Setting up roles and database: $db"
  psql -v ON_ERROR_STOP=1 \
    --username "$POSTGRES_USER" --dbname postgres \
    -v migrator_password="$GYM_MIGRATOR_PASSWORD" \
    -v app_password="$GYM_APP_PASSWORD" \
    -v db_name="$db" \
    -f /gym-sql/setup-roles.sql
done
