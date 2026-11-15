-- Baseline migration (Phase 1). Creates no business tables.
--
-- Hardening: Prisma's own migration history table must not be writable by the
-- API runtime role. Default privileges would otherwise grant gym_app read/write on it.
-- Guarded so it also applies cleanly in Prisma's temporary shadow database.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gym_app')
     AND to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public._prisma_migrations FROM gym_app;
  END IF;
END
$$;
