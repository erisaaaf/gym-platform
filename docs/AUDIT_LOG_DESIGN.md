# Audit Log Design

> Status: **approved 2026-11-23; implemented in Phase 2 Step 2 (local, CI pending)**.
> Migration `20261123120000_audit_log`. Deferred items are listed in §10.

## 1. Scope

- Append-only table `audit_log`, written **only** by the `SECURITY DEFINER` function
  `audit_record` (owner: NOLOGIN role `gym_audit_writer`).
- Step 2 writes **ACCOUNT-scope, USER-actor** events only: `SESSION_REVOKED` and
  `OTHER_SESSIONS_REVOKED`, from our own session-revocation endpoints. Every other scope, action
  and actor type is reserved and rejected by the database.

## 2. Threat model

- **Authentication** happens in the API (Better Auth: signed, hashed sessions). It establishes who
  the request is from.
- **Ownership validation** happens in the database: `audit_record` checks that the target session
  belongs to the claimed actor (`auth_session_owned_by`). This proves the claim is consistent,
  **not** that the request really came from that actor.
- The actor (`app.current_actor_id`) and gym (`app.current_gym_id`) are **transaction-local
  settings supplied by the application**. Any role can set them, so compromised application code or
  SQL injection running as `gym_app` can claim any real actor. **Option C** (database-enforced
  identity bound to the session) is a mandatory pre-production review item (TD-006 note).
- Protects against: changes or deletion through application roles; gym readers seeing
  PLATFORM/ACCOUNT events; backdating; caller-supplied actor/gym/time/ID; success events for failed
  operations; events about sessions the claimed actor does not own.
- Does not protect against: forged attribution as above; the table owner or a superuser (§4);
  audit calls forgotten in new code (covered by tests per mutation).

## 3. Schema

`audit_log(id uuid PK default gen_random_uuid(), occurred_at timestamptz(3) default now(),
scope audit_scope, gym_id uuid → gyms (RESTRICT), actor_type audit_actor_type, actor_user_id uuid
(no FK), actor_membership_id uuid, action audit_action, target_type text, target_id uuid,
request_id uuid, metadata jsonb)`.

| Constraint               | Rule                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `audit_user_actor_only`  | `actor_type = 'USER' AND actor_user_id IS NOT NULL` (SYSTEM reserved) |
| `audit_scope_gym`        | GYM scope ⇔ `gym_id` set                                              |
| `audit_scope_membership` | GYM scope ⇔ `actor_membership_id` set                                 |
| `audit_metadata_object`  | `metadata` is a JSON object                                           |
| `audit_metadata_size`    | at most 4096 bytes                                                    |
| `audit_target_type`      | one of `session`, `user`, `gym`, `membership`, `membership_role`      |

Indexes: `(gym_id, occurred_at DESC)`, `(actor_user_id, occurred_at DESC)`,
`(target_type, target_id)`, `(scope, occurred_at DESC)`, `(request_id)`.

Never stored: passwords, session tokens or hashes, TOTP secrets, IP addresses, user agents, emails,
names. `actor_user_id` is **pseudonymous personal data, not anonymous**; whether it may be kept after
a user is erased, and for how long, awaits legal review.

## 4. Append-only protections and their limits

- No INSERT/UPDATE/DELETE/TRUNCATE grant for `gym_app`, `gym_auth_reader` or the fixture role.
- Unconditional triggers `audit_log_no_update_delete` (row) and `audit_log_no_truncate`
  (statement) raise an exception for every role, the owner and superusers included. There is no
  exception for tests.
- FORCE RLS without an owner policy: the migrator sees no rows.
- Limits: the owner (`gym_migrator`) can disable or drop the triggers through DDL; a superuser can
  also bypass triggers (`session_replication_role = replica`) and RLS. The protections are against
  application roles, not database administrators. Mitigations: the API never runs as owner or
  superuser (startup check), reviewed migrations, backups, Option D (hash chain) at the
  pre-production review.

## 5. Writing

`audit_record(p_scope, p_action, p_target_type, p_target_id, p_request_id, p_metadata) → uuid`,
`plpgsql`, `SECURITY DEFINER`, `search_path = pg_catalog, pg_temp`, static SQL, owner
`gym_audit_writer`. There is no parameter for actor, gym, time, ID or actor type.

- Generates the ID into a local variable, inserts it explicitly and returns it (no
  `INSERT … RETURNING`, which would need read access the writer does not have).
- `occurred_at` is the column default; `actor_type` is always `USER`; the actor comes from
  `app_current_actor_id()`.
- Rejects: missing actor context; any scope other than ACCOUNT; a set gym context; any action other
  than the two session events; target type other than `session`; a target session not owned by the
  actor; metadata with unknown or missing keys or invalid values.

Metadata (also validated with Zod in `@gym/validation`, values computed by the server):

| Action                   | Metadata                           | Meaning                                                                                                                                         |
| ------------------------ | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `SESSION_REVOKED`        | `{ "current": boolean }`           | the revoked session made the request                                                                                                            |
| `OTHER_SESSIONS_REVOKED` | `{ "count": integer 0…999999999 }` | rows deleted **by this operation**; not a guarantee that no session exists after commit. The database checks the type only, it does not recount |

## 6. Session endpoints (atomic, unchanged contracts)

Both endpoints keep their guard, validation, status codes and response bodies. Each runs in one
interactive transaction (`withActorContext`, actor = the authenticated session's user, no gym), so
the session change and the audit insert share one connection and commit or roll back together.

- `POST …/sessions/revoke`: lock the own session (`SELECT … FOR UPDATE`); none → `{revoked: false}`,
  no event; otherwise `audit_record(SESSION_REVOKED)` (ownership re-checked in the database), then
  delete; return `{revoked: true}`.
- `POST …/sessions/revoke-others`: delete the other sessions, then
  `audit_record(OTHER_SESSIONS_REVOKED, target = kept current session, {count})`, also for count 0;
  return `{revoked: count}`.

Better Auth's own session deletions (sign-out, password change) run inside the library and are not
atomic with our transactions; they are deferred.

## 7. Reading

- `gym_app`: `SELECT` policy `scope = 'GYM' AND gym_id = app_current_gym_id()`. PLATFORM and
  ACCOUNT events are never visible to gym-context queries; without a context nothing is visible.
- `gym_audit_writer`: INSERT policy only, no SELECT grant or policy.
- No API read endpoint yet.

## 8. Privileges

| Role                | `audit_log`                                | Functions                                                                                          | Other                                                |
| ------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `gym_app`           | SELECT (GYM rows of the current gym)       | EXECUTE `audit_record`, `app_current_actor_id`, `app_current_gym_id`                               | not a member of `gym_audit_writer`/`gym_auth_reader` |
| `gym_audit_writer`  | INSERT only (+ INSERT policy)              | owns `audit_record`; EXECUTE `auth_session_owned_by`, `app_current_actor_id`, `app_current_gym_id` | NOLOGIN, NOINHERIT, NOBYPASSRLS                      |
| `gym_auth_reader`   | none                                       | owns `auth_session_owned_by`                                                                       | `SELECT (id, user_id)` on `sessions` only            |
| `gym_migrator`      | owner; 0 rows; changes blocked by triggers | owns triggers and `app_current_actor_id`                                                           | member of `gym_audit_writer` (SET only)              |
| `gym_test_fixtures` | none (`audit_log` classified excluded)     | none                                                                                               | unchanged                                            |
| `PUBLIC`            | none                                       | no EXECUTE on any audit function                                                                   |                                                      |

## 9. Tests and test data

Database (`packages/db/test/audit-log.test.ts`), validation (`packages/validation/test/audit.test.ts`)
and API (`apps/api/test/audit/session-audit.integration.test.ts`). Audit rows are **never deleted**
by test cleanup: tests identify their own events by unique request IDs and fresh users. Because
`audit_log` references `gyms`, tenancy rows are cleaned with `DELETE` through the fixture role
instead of `TRUNCATE … CASCADE`. Disposable databases (CI service container, a fresh Docker volume)
start empty each run; a persistent local test database accumulates audit rows until it is recreated
(`pnpm db:reset-local`).

## 10. Deferred (not implemented)

Audit read endpoint and UI; Better Auth event hooks; SYSTEM actors; GYM and PLATFORM events
(membership, role and gym events stay reserved until their features and authorization rules are
approved; the GYM eligibility check will use `@gym/permissions` as the source of truth); denied-attempt
events (`SENSITIVE_ACTION_DENIED`, sensitive mutations only, in a separate transaction); retention
(a future, separately authorized mechanism with its own way to record `AUDIT_RETENTION_PURGED`; the
retention period awaits legal review); erasure policy (legal review); hash chain (Option D) and
session-bound identity (Option C) at the pre-production review; M2/M3. **The audit log is evidence,
not enforcement: it is no substitute for M2 or M3.**
