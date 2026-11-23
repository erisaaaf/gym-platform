-- Phase 2 Step 2: audit log (docs/AUDIT_LOG_DESIGN.md, approved). Reviewed SQL.
--
-- Append-only: only the SECURITY DEFINER function audit_record (owner gym_audit_writer) inserts;
-- unconditional triggers block UPDATE, DELETE and TRUNCATE for every role, owner included.
-- Step 2 accepts ACCOUNT-scope USER events only (SESSION_REVOKED, OTHER_SESSIONS_REVOKED).
--
-- Limitation (TD-006 note): app.current_actor_id, like app.current_gym_id, can be set by any role.
-- The database checks that the claimed actor owns the session; it cannot prove that the request
-- really came from that actor. Authentication stays in the API (Better Auth).
--
-- No test-only objects here.

-- 0. Required roles (packages/db/sql/setup-roles.sql).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gym_app')
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gym_auth_reader')
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gym_audit_writer') THEN
    RAISE EXCEPTION 'audit_log requires roles gym_app, gym_auth_reader and gym_audit_writer: run packages/db/sql/setup-roles.sql first';
  END IF;
END
$$;

-- 1. Enums.
CREATE TYPE "audit_scope" AS ENUM ('GYM', 'PLATFORM', 'ACCOUNT');
CREATE TYPE "audit_actor_type" AS ENUM ('USER', 'SYSTEM');
CREATE TYPE "audit_action" AS ENUM (
  'SESSION_REVOKED', 'OTHER_SESSIONS_REVOKED',
  'GYM_CREATED', 'GYM_STATUS_CHANGED', 'MEMBERSHIP_INVITED', 'MEMBERSHIP_ACTIVATED',
  'MEMBERSHIP_DISABLED', 'ROLE_GRANTED', 'ROLE_REVOKED', 'OWNER_CHANGED',
  'SENSITIVE_ACTION_DENIED', 'SUPPORT_ACCESS_STARTED', 'SUPPORT_ACCESS_ENDED',
  'AUDIT_RETENTION_PURGED'
);

-- 2. Table, constraints, indexes.
CREATE TABLE "audit_log" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "scope" "audit_scope" NOT NULL,
    "gym_id" UUID,
    "actor_type" "audit_actor_type" NOT NULL,
    "actor_user_id" UUID,
    "actor_membership_id" UUID,
    "action" "audit_action" NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" UUID,
    "request_id" UUID,
    "metadata" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "audit_log_gym_id_occurred_at_idx" ON "audit_log"("gym_id", "occurred_at" DESC);
CREATE INDEX "audit_log_actor_user_id_occurred_at_idx" ON "audit_log"("actor_user_id", "occurred_at" DESC);
CREATE INDEX "audit_log_target_type_target_id_idx" ON "audit_log"("target_type", "target_id");
CREATE INDEX "audit_log_scope_occurred_at_idx" ON "audit_log"("scope", "occurred_at" DESC);
CREATE INDEX "audit_log_request_id_idx" ON "audit_log"("request_id");

ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_gym_id_fkey" FOREIGN KEY ("gym_id") REFERENCES "gyms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- USER actors only (SYSTEM reserved until a separately authorized writing path exists).
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_user_actor_only"
  CHECK ("actor_type" = 'USER' AND "actor_user_id" IS NOT NULL);
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_scope_gym"
  CHECK (("scope" = 'GYM') = ("gym_id" IS NOT NULL));
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_scope_membership"
  CHECK (("scope" = 'GYM') = ("actor_membership_id" IS NOT NULL));
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_metadata_object"
  CHECK (jsonb_typeof("metadata") = 'object');
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_metadata_size"
  CHECK (octet_length("metadata"::text) <= 4096);
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_target_type"
  CHECK ("target_type" IN ('session', 'user', 'gym', 'membership', 'membership_role'));

-- 3. Actor-context helper. Missing/empty -> NULL; invalid -> error.
CREATE FUNCTION public.app_current_actor_id() RETURNS uuid
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT NULLIF(pg_catalog.current_setting('app.current_actor_id', true), '')::uuid $$;

REVOKE ALL ON FUNCTION public.app_current_actor_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_current_actor_id() FROM gym_app;
GRANT EXECUTE ON FUNCTION public.app_current_actor_id() TO gym_app;
GRANT EXECUTE ON FUNCTION public.app_current_actor_id() TO gym_audit_writer;
GRANT EXECUTE ON FUNCTION public.app_current_gym_id() TO gym_audit_writer;

-- 4. Session-ownership check (owner gym_auth_reader). Only id and user_id are readable for it.
GRANT SELECT ("id", "user_id") ON TABLE "sessions" TO gym_auth_reader;

CREATE FUNCTION public.auth_session_owned_by(p_session uuid, p_user uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM public.sessions s WHERE s.id = p_session AND s.user_id = p_user)
$$;

-- ACL first (the default PUBLIC/gym_app grants are recorded with the owner as grantor), then owner.
REVOKE ALL ON FUNCTION public.auth_session_owned_by(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_session_owned_by(uuid, uuid) FROM gym_app;
GRANT EXECUTE ON FUNCTION public.auth_session_owned_by(uuid, uuid) TO gym_audit_writer;
GRANT CREATE ON SCHEMA public TO gym_auth_reader;
ALTER FUNCTION public.auth_session_owned_by(uuid, uuid) OWNER TO gym_auth_reader;
REVOKE CREATE ON SCHEMA public FROM gym_auth_reader;

-- 5. The only write path. ID generated into a local variable and returned (no INSERT ... RETURNING,
--    which would require read access the writer must not have).
CREATE FUNCTION public.audit_record(
  p_scope public.audit_scope,
  p_action public.audit_action,
  p_target_type text,
  p_target_id uuid,
  p_request_id uuid,
  p_metadata jsonb
) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_id    uuid := pg_catalog.gen_random_uuid();
  v_actor uuid := public.app_current_actor_id();
  v_keys  text[];
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'audit_record: actor context is not set' USING ERRCODE = '42501';
  END IF;
  IF p_scope IS DISTINCT FROM 'ACCOUNT'::public.audit_scope THEN
    RAISE EXCEPTION 'audit_record: scope % is not supported yet', p_scope USING ERRCODE = '22023';
  END IF;
  IF public.app_current_gym_id() IS NOT NULL THEN
    RAISE EXCEPTION 'audit_record: ACCOUNT events must not be written inside a gym context' USING ERRCODE = '22023';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('SESSION_REVOKED'::public.audit_action, 'OTHER_SESSIONS_REVOKED'::public.audit_action) THEN
    RAISE EXCEPTION 'audit_record: action % is not supported yet', p_action USING ERRCODE = '22023';
  END IF;
  IF p_target_type IS DISTINCT FROM 'session' OR p_target_id IS NULL THEN
    RAISE EXCEPTION 'audit_record: target must be a session' USING ERRCODE = '22023';
  END IF;
  IF NOT public.auth_session_owned_by(p_target_id, v_actor) THEN
    RAISE EXCEPTION 'audit_record: target session does not belong to the actor' USING ERRCODE = '42501';
  END IF;

  -- Strict metadata: exact key set and types per action.
  IF p_metadata IS NULL OR pg_catalog.jsonb_typeof(p_metadata) <> 'object' THEN
    RAISE EXCEPTION 'audit_record: metadata must be an object' USING ERRCODE = '22023';
  END IF;
  SELECT COALESCE(pg_catalog.array_agg(k ORDER BY k), '{}') INTO v_keys
  FROM pg_catalog.jsonb_object_keys(p_metadata) AS k;
  IF p_action = 'SESSION_REVOKED'::public.audit_action THEN
    IF v_keys <> ARRAY['current']::text[]
       OR pg_catalog.jsonb_typeof(p_metadata -> 'current') <> 'boolean' THEN
      RAISE EXCEPTION 'audit_record: SESSION_REVOKED metadata must be exactly {"current": boolean}' USING ERRCODE = '22023';
    END IF;
  ELSE
    IF v_keys <> ARRAY['count']::text[]
       OR pg_catalog.jsonb_typeof(p_metadata -> 'count') <> 'number'
       OR (p_metadata ->> 'count') !~ '^[0-9]{1,9}$' THEN
      RAISE EXCEPTION 'audit_record: OTHER_SESSIONS_REVOKED metadata must be exactly {"count": non-negative integer}' USING ERRCODE = '22023';
    END IF;
  END IF;

  INSERT INTO public.audit_log
    (id, scope, gym_id, actor_type, actor_user_id, actor_membership_id,
     action, target_type, target_id, request_id, metadata)
  VALUES
    (v_id, p_scope, NULL, 'USER'::public.audit_actor_type, v_actor, NULL,
     p_action, p_target_type, p_target_id, p_request_id, p_metadata);
  RETURN v_id;
END
$$;

REVOKE ALL ON FUNCTION public.audit_record(public.audit_scope, public.audit_action, text, uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.audit_record(public.audit_scope, public.audit_action, text, uuid, uuid, jsonb) FROM gym_app;
GRANT EXECUTE ON FUNCTION public.audit_record(public.audit_scope, public.audit_action, text, uuid, uuid, jsonb) TO gym_app;
GRANT CREATE ON SCHEMA public TO gym_audit_writer;
ALTER FUNCTION public.audit_record(public.audit_scope, public.audit_action, text, uuid, uuid, jsonb) OWNER TO gym_audit_writer;
REVOKE CREATE ON SCHEMA public FROM gym_audit_writer;

-- 6. Unconditional append-only triggers (fire for the table owner too).
CREATE FUNCTION public.audit_log_reject_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$$;
REVOKE ALL ON FUNCTION public.audit_log_reject_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.audit_log_reject_change() FROM gym_app;

CREATE TRIGGER "audit_log_no_update_delete" BEFORE UPDATE OR DELETE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_reject_change();
CREATE TRIGGER "audit_log_no_truncate" BEFORE TRUNCATE ON "audit_log"
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_log_reject_change();

-- 7. Row-Level Security, forced.
ALTER TABLE "audit_log" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_log" FORCE ROW LEVEL SECURITY;

-- 8. Policies. Gym readers: GYM rows of the current gym only (PLATFORM/ACCOUNT never visible).
--    Writer: INSERT only, no SELECT policy. No migrator policy.
CREATE POLICY "audit_log_gym_read" ON "audit_log"
  FOR SELECT TO gym_app
  USING ("scope" = 'GYM' AND "gym_id" = public.app_current_gym_id());
CREATE POLICY "audit_log_writer_insert" ON "audit_log"
  FOR INSERT TO gym_audit_writer
  WITH CHECK (true);

-- 9. Table privileges: remove default-privilege grants; exact grants only.
REVOKE ALL ON TABLE "audit_log" FROM PUBLIC;
REVOKE ALL ON TABLE "audit_log" FROM gym_app;
GRANT SELECT ON TABLE "audit_log" TO gym_app;
GRANT INSERT ON TABLE "audit_log" TO gym_audit_writer;
