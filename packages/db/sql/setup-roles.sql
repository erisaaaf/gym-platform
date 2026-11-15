-- Database roles and privileges for the Gym platform (TD-022, foundation for TD-006).
--
-- Run as a PostgreSQL superuser / admin, once per cluster, with psql variables:
--   psql -v migrator_password=... -v app_password=... -v db_name=... -f setup-roles.sql
--
-- Local dev runs this automatically via docker/postgres/init. CI runs it in the workflow.
-- Production: run it (with strong secrets) when provisioning the managed database.
--
--   gym_migrator  owns the schema and runs migrations. Never used by the running API.
--   gym_app       used by the API at runtime. Not a superuser, cannot bypass RLS,
--                 cannot create or alter tables. Gets read/write on tables only.

\set ON_ERROR_STOP on

SELECT format('CREATE ROLE gym_migrator LOGIN CREATEDB PASSWORD %L', :'migrator_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gym_migrator') \gexec

SELECT format('CREATE ROLE gym_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gym_app') \gexec

-- Enforce the security-relevant attributes even if the roles already existed.
ALTER ROLE gym_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
ALTER ROLE gym_migrator NOSUPERUSER NOBYPASSRLS;

SELECT format('CREATE DATABASE %I OWNER gym_migrator', :'db_name')
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db_name') \gexec

\connect :db_name

-- Nobody but the owner may create objects in the public schema.
REVOKE ALL ON DATABASE :"db_name" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"db_name" TO gym_migrator;
GRANT CONNECT ON DATABASE :"db_name" TO gym_app;

ALTER SCHEMA public OWNER TO gym_migrator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO gym_app;

-- Every table/sequence the migrator creates in the future is usable (not alterable) by gym_app.
ALTER DEFAULT PRIVILEGES FOR ROLE gym_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO gym_app;
ALTER DEFAULT PRIVILEGES FOR ROLE gym_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO gym_app;
ALTER DEFAULT PRIVILEGES FOR ROLE gym_migrator IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO gym_app;
