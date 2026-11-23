-- TEST ONLY. Creates the fixture role used by the tenancy tests to write test data.
-- Never run against a non-test database; never part of production setup or migrations.
--
-- Run as a superuser, connected to gym_platform_test, AFTER migrations (rerun after each one):
--   psql -d gym_platform_test -v fixtures_password=<generated> -f test-fixtures-role.sql
--
-- Design (approved 2026-11-22):
--   * PostgreSQL roles are cluster-wide. The role is NOBYPASSRLS; all of its data access exists
--     only as grants + policies INSIDE gym_platform_test, on an explicit table allow-list.
--   * It is explicitly denied CONNECT on gym_platform. PUBLIC CONNECT/TEMPORARY on other
--     databases is deliberately left unchanged; the isolation tests prove it gains no access.
--   * The API refuses to start as this role (assertRestrictedRuntimeRole).

\set ON_ERROR_STOP on

-- 1. Exact target check, before anything else (role creation is cluster-wide).
SELECT current_database() = 'gym_platform_test' AS on_test_db \gset
\if :on_test_db
\else
  \echo 'ABORT: test-fixtures-role.sql must run against gym_platform_test only. Nothing changed.'
  -- Deliberate error: with ON_ERROR_STOP psql exits non-zero, so CI fails loudly.
  DO $$ BEGIN RAISE EXCEPTION 'wrong target database'; END $$;
\endif

\if :{?fixtures_password}
\else
  \echo 'ABORT: pass -v fixtures_password=<generated password>. Nothing changed.'
  DO $$ BEGIN RAISE EXCEPTION 'fixtures_password not provided'; END $$;
\endif

-- 2. Role with fixed attributes (re-applied on every run to correct drift).
SELECT 'CREATE ROLE gym_test_fixtures LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gym_test_fixtures') \gexec
SELECT format('ALTER ROLE gym_test_fixtures LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', :'fixtures_password') \gexec

-- 3. Databases: CONNECT to the test database only; explicitly none on the dev database.
GRANT CONNECT ON DATABASE gym_platform_test TO gym_test_fixtures;
REVOKE TEMPORARY ON DATABASE gym_platform_test FROM gym_test_fixtures;
SELECT 'REVOKE CONNECT, TEMPORARY ON DATABASE gym_platform FROM gym_test_fixtures'
WHERE EXISTS (SELECT FROM pg_database WHERE datname = 'gym_platform') \gexec

-- 4. Reset every object privilege in this database, then grant the explicit allow-list.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM gym_test_fixtures;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM gym_test_fixtures;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM gym_test_fixtures;
REVOKE CREATE ON SCHEMA public FROM gym_test_fixtures;
GRANT USAGE ON SCHEMA public TO gym_test_fixtures;

-- Fixture-table allow-list (keep in sync with FIXTURE_TABLES in the isolation test).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.gyms TO gym_test_fixtures;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.gym_memberships TO gym_test_fixtures;
GRANT SELECT, INSERT, DELETE ON TABLE public.gym_membership_roles TO gym_test_fixtures;

-- 5. Test-only policies, on the allow-listed tables only (FORCE RLS stays on).
DROP POLICY IF EXISTS fixtures_all ON public.gyms;
DROP POLICY IF EXISTS fixtures_all ON public.gym_memberships;
DROP POLICY IF EXISTS fixtures_all ON public.gym_membership_roles;
CREATE POLICY fixtures_all ON public.gyms FOR ALL TO gym_test_fixtures USING (true) WITH CHECK (true);
CREATE POLICY fixtures_all ON public.gym_memberships FOR ALL TO gym_test_fixtures USING (true) WITH CHECK (true);
CREATE POLICY fixtures_all ON public.gym_membership_roles FOR ALL TO gym_test_fixtures USING (true) WITH CHECK (true);

\echo 'gym_test_fixtures ready (test database only).'
