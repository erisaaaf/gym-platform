-- CreateEnum
CREATE TYPE "gym_status" AS ENUM ('PENDING', 'ACTIVE', 'SUSPENDED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "membership_status" AS ENUM ('INVITED', 'ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "gym_role" AS ENUM ('OWNER', 'ADMIN', 'RECEPTIONIST', 'TRAINER', 'MEMBER');

-- CreateTable
CREATE TABLE "gyms" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "gym_status" NOT NULL DEFAULT 'PENDING',
    "timezone" TEXT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "default_locale" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gyms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gym_memberships" (
    "id" UUID NOT NULL,
    "gym_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "status" "membership_status" NOT NULL DEFAULT 'INVITED',
    "joined_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gym_memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gym_membership_roles" (
    "gym_id" UUID NOT NULL,
    "membership_id" UUID NOT NULL,
    "role" "gym_role" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gym_membership_roles_pkey" PRIMARY KEY ("membership_id","role")
);

-- CreateIndex
CREATE UNIQUE INDEX "gyms_slug_key" ON "gyms"("slug");

-- CreateIndex
CREATE INDEX "gym_memberships_user_id_idx" ON "gym_memberships"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "gym_memberships_gym_id_user_id_key" ON "gym_memberships"("gym_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "gym_memberships_gym_id_id_key" ON "gym_memberships"("gym_id", "id");

-- CreateIndex
CREATE INDEX "gym_membership_roles_gym_id_idx" ON "gym_membership_roles"("gym_id");

-- AddForeignKey
ALTER TABLE "gym_memberships" ADD CONSTRAINT "gym_memberships_gym_id_fkey" FOREIGN KEY ("gym_id") REFERENCES "gyms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gym_memberships" ADD CONSTRAINT "gym_memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gym_membership_roles" ADD CONSTRAINT "gym_membership_roles_gym_id_membership_id_fkey" FOREIGN KEY ("gym_id", "membership_id") REFERENCES "gym_memberships"("gym_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- =============================================================================================
-- Hand-written tenancy security (Phase 2 Step 1, approved design). Reviewed SQL.
--
-- Threat model (TD-006 implementation note): RLS here relies on the transaction-local setting
-- app.current_gym_id, which ANY role can set. It protects against application queries that
-- forget the gym filter; it does NOT protect against arbitrary SQL run as gym_app or against
-- compromised application code. The application authenticates the user and validates the
-- membership BEFORE it sets the tenant context.
--
-- This migration contains NO test-only objects. Test fixtures use a separate role and policies
-- created only in gym_platform_test by packages/db/sql/test-fixtures-role.sql.
-- =============================================================================================

-- 0. Required roles (created by packages/db/sql/setup-roles.sql). Fail loudly, not silently.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gym_app')
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gym_auth_reader') THEN
    RAISE EXCEPTION 'tenancy_core requires roles gym_app and gym_auth_reader: run packages/db/sql/setup-roles.sql first';
  END IF;
END
$$;

-- 1. CHECK constraints (kept identical to @gym/validation, tested).
ALTER TABLE "gyms" ADD CONSTRAINT "gyms_slug_format"
  CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length("slug") BETWEEN 3 AND 50);
ALTER TABLE "gyms" ADD CONSTRAINT "gyms_slug_not_reserved"
  CHECK ("slug" NOT IN ('api', 'admin', 'platform', 'www', 'app', 'auth', 'static', 'assets'));
ALTER TABLE "gyms" ADD CONSTRAINT "gyms_name_valid"
  CHECK ("name" = btrim("name") AND char_length("name") BETWEEN 1 AND 200 AND "name" !~ '[[:cntrl:]]');
ALTER TABLE "gyms" ADD CONSTRAINT "gyms_currency_supported" CHECK ("currency" IN ('EUR'));
ALTER TABLE "gyms" ADD CONSTRAINT "gyms_locale_supported" CHECK ("default_locale" IN ('en', 'sq', 'de'));
ALTER TABLE "gyms" ADD CONSTRAINT "gyms_timezone_format"
  CHECK ("timezone" ~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$' AND char_length("timezone") <= 64);
ALTER TABLE "gym_memberships" ADD CONSTRAINT "gym_memberships_active_joined"
  CHECK ("status" <> 'ACTIVE' OR "joined_at" IS NOT NULL);

-- 2. Tenant-context helper. Missing/empty setting -> NULL -> no rows; invalid value -> error.
CREATE FUNCTION public.app_current_gym_id() RETURNS uuid
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT NULLIF(pg_catalog.current_setting('app.current_gym_id', true), '')::uuid $$;

-- 3. Membership lookup functions (SECURITY DEFINER, owned by gym_auth_reader). Pure SQL, no
--    dynamic SQL, pinned search_path, schema-qualified names, role names only as output.
--    They trust the p_user_id passed by the application (documented limitation).
CREATE FUNCTION public.auth_active_gym_roles(p_user_id uuid, p_gym_id uuid)
  RETURNS public.gym_role[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(pg_catalog.array_agg(r.role ORDER BY r.role), '{}'::public.gym_role[])
  FROM public.gym_membership_roles r
  JOIN public.gym_memberships m ON m.gym_id = r.gym_id AND m.id = r.membership_id
  JOIN public.gyms g ON g.id = m.gym_id
  WHERE m.user_id = p_user_id
    AND m.gym_id = p_gym_id
    AND m.status = 'ACTIVE'::public.membership_status
    AND g.status = 'ACTIVE'::public.gym_status
$$;

CREATE FUNCTION public.auth_active_roles_any_gym(p_user_id uuid)
  RETURNS public.gym_role[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(pg_catalog.array_agg(DISTINCT r.role ORDER BY r.role), '{}'::public.gym_role[])
  FROM public.gym_membership_roles r
  JOIN public.gym_memberships m ON m.gym_id = r.gym_id AND m.id = r.membership_id
  JOIN public.gyms g ON g.id = m.gym_id
  WHERE m.user_id = p_user_id
    AND m.status = 'ACTIVE'::public.membership_status
    AND g.status = 'ACTIVE'::public.gym_status
$$;

-- Functions are executable by PUBLIC by default (and by gym_app via default privileges).
-- Reset to exactly gym_app BEFORE changing ownership: the default PUBLIC grant is recorded with
-- the owner as grantor, so a REVOKE issued by the migrator after the ownership change would
-- not remove it. The cleaned ACL is carried over to the new owner.
REVOKE ALL ON FUNCTION public.app_current_gym_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_active_gym_roles(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_active_roles_any_gym(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_current_gym_id() TO gym_app;
GRANT EXECUTE ON FUNCTION public.auth_active_gym_roles(uuid, uuid) TO gym_app;
GRANT EXECUTE ON FUNCTION public.auth_active_roles_any_gym(uuid) TO gym_app;

-- PostgreSQL requires the new owner to hold CREATE on the schema while ownership changes.
-- Granted only for these two statements and revoked immediately; tests verify no CREATE remains.
GRANT CREATE ON SCHEMA public TO gym_auth_reader;
ALTER FUNCTION public.auth_active_gym_roles(uuid, uuid) OWNER TO gym_auth_reader;
ALTER FUNCTION public.auth_active_roles_any_gym(uuid) OWNER TO gym_auth_reader;
REVOKE CREATE ON SCHEMA public FROM gym_auth_reader;

-- 4. Row-Level Security, forced (applies to the table owner too).
ALTER TABLE "gyms" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "gyms" FORCE ROW LEVEL SECURITY;
ALTER TABLE "gym_memberships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "gym_memberships" FORCE ROW LEVEL SECURITY;
ALTER TABLE "gym_membership_roles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "gym_membership_roles" FORCE ROW LEVEL SECURITY;

-- 5. Policies. Runtime: read only, current gym only. Lookup role: read all (used only inside
--    the SECURITY DEFINER functions; it cannot log in). No write policies, no migrator policy.
CREATE POLICY "gyms_tenant_read" ON "gyms"
  FOR SELECT TO gym_app USING ("id" = public.app_current_gym_id());
CREATE POLICY "gym_memberships_tenant_read" ON "gym_memberships"
  FOR SELECT TO gym_app USING ("gym_id" = public.app_current_gym_id());
CREATE POLICY "gym_membership_roles_tenant_read" ON "gym_membership_roles"
  FOR SELECT TO gym_app USING ("gym_id" = public.app_current_gym_id());

CREATE POLICY "gyms_auth_reader" ON "gyms" FOR SELECT TO gym_auth_reader USING (true);
CREATE POLICY "gym_memberships_auth_reader" ON "gym_memberships" FOR SELECT TO gym_auth_reader USING (true);
CREATE POLICY "gym_membership_roles_auth_reader" ON "gym_membership_roles" FOR SELECT TO gym_auth_reader USING (true);

-- 6. Table privileges: remove the default-privilege write grants; SELECT only.
REVOKE ALL ON TABLE "gyms", "gym_memberships", "gym_membership_roles" FROM PUBLIC;
REVOKE ALL ON TABLE "gyms", "gym_memberships", "gym_membership_roles" FROM gym_app;
GRANT SELECT ON TABLE "gyms", "gym_memberships", "gym_membership_roles" TO gym_app;
GRANT SELECT ON TABLE "gyms", "gym_memberships", "gym_membership_roles" TO gym_auth_reader;
