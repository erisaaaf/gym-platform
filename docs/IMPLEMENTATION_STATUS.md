# Implementation Status

> Last updated: 2026-11-24 · **Current phase: Phase 2, In Progress**

## 1. Phase status

| Phase                                  | Status                              | Notes                                                            |
| -------------------------------------- | ----------------------------------- | ---------------------------------------------------------------- |
| 0: Planning & Specification            | **Completed** (approved 2026-11-05) | Amendments recorded in TECHNICAL_DECISIONS.md                    |
| 1: Setup & Infrastructure              | **Completed** (2026-11-16)          | Verified locally and in GitHub Actions (CI #3, commit `0efda13`) |
| 2: Authentication, Database & Security | **In Progress**                     | Started 2026-11-16 (approved)                                    |
| 3–14                                   | Not Started                         | —                                                                |

## 2. History

- **2026-11-03: Audit.** The original folder was empty (no code, no git). The product owner chose a **fresh start**; other gym projects on the machine are not the base.
- **2026-11-05: Phase 0 approved** with amendments (TD-004, TD-006, TD-007, TD-008, TD-017).
- **2026-11-12: Repository moved** from `OneDrive\Desktop\erisa\Gym-Managment` to **`C:\dev\gym-platform`**, because OneDrive sync made dependency installs hang. The old folder is an untouched pre-install copy and can be deleted by the owner.
- **2026-11-15: Phase 1** foundations completed and verified locally. Initial commit `2ff63c9`, pushed to the private repo `github.com/erisaaaf/gym-platform`.
- **2026-11-15: First two CI runs failed; both were fixed at the root.**
  1. `package.json` had a UTF-8 BOM (written by Windows PowerShell `Set-Content`), which strict `JSON.parse` in `pnpm/action-setup` rejects. Fixed, and `scripts/check-files.mjs` added as the first CI step. GitHub Actions also updated to Node 24 versions (`787a2bb`).
  2. `prisma generate` required `DATABASE_URL`, which Turborepo's strict environment mode hides from tasks. Generate now needs no credentials, while connecting commands still fail clearly (`0efda13`). The full workflow was verified in Linux containers before pushing.
- **2026-11-16: CI #3 green. Phase 1 completed. Phase 2 started.**
- **2026-11-21: TD-023, TD-026, TD-027 approved with conditions. Advisory review, TD-024 threat model, Argon2id revision, TD-028 and TD-029 written. Auth implementation not started.**
- **2026-11-21: TD-025, TD-028, TD-029 approved. TD-024 option B evaluated in an isolated spike (better-auth 1.7.27); report awaiting review.**
- **2026-11-22: Phase 2 authentication (`bf95b60`) passed CI #4 (2m 26s). TD-024 verified. Next Phase 2 steps (permissions, tenancy tables, tenant isolation + RLS, cross-gym and privacy tests) not started.**
- **2026-11-22: Dependabot grouping corrected (`27447d3`, CI green). Dependabot PR #2 (grouped dev-tooling update, 9 packages) closed without merging: it included TypeScript 7.0.2, which the current `typescript-eslint` does not support (`pnpm lint` failed). See §6a.**
- **2026-11-23: Phase 2 Step 1 tenancy implemented locally (not committed): gyms/memberships/roles with FORCE RLS, `gym_auth_reader` lookup functions, `withTenantContext`, database membership resolver (closes M6), `memberships.read` + read-only membership endpoints, test-only fixture role and isolation suites. Password reset/email verification moved to Phase 3; P1–P6 to the Phase 10 gate.**
- **2026-11-23: Phase 2 Step 1 committed (`7e4a3d5`); CI #23 green (reported). Phase 2 Step 2 audit log implemented locally (not committed): append-only `audit_log`, writer role and function, session-revocation events. Read endpoint, Better Auth events, GYM/PLATFORM events, retention and Options C/D deferred.**
- **2026-11-23: Phase 2 Step 2 committed (`ad836dc`); CI green (reported). `audit_log` migration applied to the dev database `gym_platform` after a verified backup; migration status up to date. Post-migration security review: no Critical/High/Medium findings (see §6c). Next: Phase 2 Step 3, scoped data-access layer (M4, paths b–d).**
- **2026-11-24: Phase 2 Step 3 scoped data-access layer implemented locally (2026-11-24), not committed; approved integration suites passed locally (136 tests), CI pending: trusted access objects (`apps/api/src/data-access/access.ts`), membership repository, `memberships.read.self` (all five roles) and `GET /v1/gyms/:gymId/memberships/me`, `@gym/db/client` entry point, guard registry, ESLint boundaries and architecture test; `list-sessions` response allow-list (I-2b). I-2 option A investigated, not implemented.**

## 3. Phase 1: what exists and how it was verified

| Area              | Implemented                                                                                                                                                                                          | Verified by                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Git               | Repository on `main`, `.gitignore` (env files, builds, native folders, signing keys), `.gitattributes` (LF)                                                                                          | Private GitHub repo `erisaaaf/gym-platform`                                                                      |
| Monorepo          | pnpm 12.16.1 workspaces + Turborepo 2.11; 4 apps, 4 packages                                                                                                                                         | `pnpm install --frozen-lockfile` exit 0                                                                          |
| Supply chain      | Install scripts allowed **only** for `prisma`, `@prisma/engines`, `esbuild`; pnpm minimum-release-age policy active with **no** exclusions                                                           | Lockfile passes policy (1,134 entries)                                                                           |
| TypeScript        | Strict mode + `noUncheckedIndexedAccess` everywhere (TS 6.0.3)                                                                                                                                       | `pnpm typecheck`: 8/8                                                                                            |
| Lint/format       | ESLint 9 flat configs (shared base + Next.js + Expo), Prettier                                                                                                                                       | `pnpm lint`: 8/8, 0 warnings. `pnpm format:check` clean                                                          |
| Local PostgreSQL  | Docker, Postgres 17, host port **5440**; dev DB + separate test DB                                                                                                                                   | `pnpm db:up` healthy                                                                                             |
| DB roles (TD-022) | `gym_migrator` (owns schema) / `gym_app` (runtime: no DDL, no BYPASSRLS, no superuser)                                                                                                               | 6 automated tests in `packages/db/test/roles.test.ts`                                                            |
| Prisma 7.10.1     | Schema (no models yet), `pg` driver adapter, baseline migration that blocks `gym_app` from `_prisma_migrations`                                                                                      | `migrate deploy` on dev + test DB. A test asserts the block                                                      |
| API               | Fastify 5 modular monolith: env validation, standard error format, typed errors, server-generated request IDs, helmet, CORS allowlist, log redaction, graceful shutdown, `/health` + `/health/ready` | 19 tests (unit + real-DB integration). Built server run and called over HTTP                                     |
| API startup guard | Refuses to start if the DB role is a superuser, can bypass RLS or can create objects                                                                                                                 | Integration test + manual run with migrator URL → refused                                                        |
| Shared packages   | `@gym/validation` (Zod schemas), `@gym/api-client` (typed client), `@gym/db`, `@gym/config`                                                                                                          | 8 tests                                                                                                          |
| Web apps          | `dashboard` (:3000), `platform` (:3001): Next.js 16.4, security headers, no `X-Powered-By`, server-side env validation, live API/DB status page                                                      | Production build + run. Status shows _Connected_, and _Unreachable_ when the API is stopped. `pnpm dev` verified |
| Member app        | Expo SDK 58, validated config, live API status screen, accessible button                                                                                                                             | Typecheck, lint, Metro Android bundle (695 modules)                                                              |
| Environment       | `.env.example` per app/package; `pnpm setup` creates `.env` files; all services validate at startup                                                                                                  | Tests + manual invalid-`PORT` run                                                                                |
| CI                | GitHub Actions: frozen install, format, audit (high+), DB role setup with the **same SQL** as local, migrations, lint, typecheck, tests with real Postgres, builds, mobile bundle                    | **Green** on GitHub Actions (run #3)                                                                             |
| Docs              | README (setup, commands, roles, git workflow); this file; decision log updated                                                                                                                       | Setup steps executed end-to-end                                                                                  |

**Test totals:** 33 tests, all passing (validation 3, api-client 5, db 6, api 19).

## 3a. Phase 2 progress

| Step                                                                                                            | Status                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Authentication library evaluation + spike                                                                    | **Done**. Better Auth recommended (TD-023). Spike in an isolated scratch project; nothing installed in the repo                                                                                                                                                                                                                  |
| 2. Auth schema, Better Auth integration (hashed sessions, Argon2id, rate limits, 2FA policy, seed), web proxies | **Done, CI-verified** (CI #4, `bf95b60`, 2026-11-22): 81 unit/integration tests + 14 end-to-end proxy checks. Next: permissions package, tenancy tables, tenant guard + RLS, isolation tests T1–T8 and privacy tests P1–P6                                                                                                       |
| Decisions TD-023 to TD-029                                                                                      | All approved (2026-11-21). TD-024 option B **verified** in CI #4 (2026-11-22)                                                                                                                                                                                                                                                    |
| 3. Schema                                                                                                       | Auth and tenancy tables **CI-verified** (`7e4a3d5`, CI #23). Audit log **CI-verified** (`ad836dc`): `audit_log`, `gym_audit_writer`, `audit_record`, append-only triggers (migration `audit_log`, docs/AUDIT_LOG_DESIGN.md)                                                                                                      |
| 4. Authentication (Fastify integration, web proxy, mobile bearer, 2FA for Super Admin)                          | **Done, CI-verified** (see step 2)                                                                                                                                                                                                                                                                                               |
| 5. Authorization (permissions package, role → permission map)                                                   | **Done, CI-verified** (`550e0ff`). 2026-11-23: `memberships.read` added for Owner and Admin (CI-verified, `7e4a3d5`)                                                                                                                                                                                                             |
| 6. Tenant isolation layers 1–3 (request guard, scoped client, RLS)                                              | **Partly done, CI-verified (`7e4a3d5`)**: layer 1 (guards + database membership resolver), layer 3 (FORCE RLS on tenancy tables), `withTenantContext`. Layer 2 scoped data-access layer (M4, paths b–d): **implemented locally (2026-11-24), not committed; approved integration suites passed locally (136 tests), CI pending** |
| 7. Cross-tenant isolation (T1–T8)                                                                               | **Done for the tenancy tables and membership endpoints, CI-verified (`7e4a3d5`)**: T1, T2, T4, T5, T6, T7, T8, T3 at database level. **Open**: T3 at API level (needs a write endpoint). P1–P6 moved to the Phase 10 gate                                                                                                        |

## 4. Deliberately not built in Phase 1

| Item                                              | Why                                                                            | When                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------ |
| `packages/permissions`, `packages/domain`         | No roles or business rules exist yet. Empty packages would be placeholder code | Phase 2 / Phase 6              |
| `packages/ui-web`, `packages/ui-tokens`           | The design system is designed with the real dashboard shell                    | Phase 4–5                      |
| OpenAPI generation, Zod type provider for Fastify | No input-accepting endpoints yet                                               | Phase 2 (first auth endpoints) |
| Rate limiting                                     | Protects auth endpoints, which don't exist yet                                 | Phase 2                        |
| Object storage (MinIO locally)                    | No uploads yet                                                                 | Phase 4                        |
| Per-gym mobile build config (`tenants/`)          | White-label foundation phase                                                   | Phase 4                        |
| Mobile component tests (jest-expo)                | No real screens yet                                                            | Phase 9                        |
| Error monitoring (Sentry)                         | Needs hosting decision (TD-013)                                                | Before pilot launch            |

## 5. Known bugs

None known.

## 6. Technical debt

| ID        | Description                                                                                  | Accepted because                                                                                                                                                                        | Risk                                      | Fix by                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| TDEBT-001 | ESLint pinned to 9.39.5 (marked deprecated; 10.x is current)                                 | `eslint-plugin-import`, `jsx-a11y` and `react` (used by the Next.js and Expo lint configs) don't support ESLint 10 yet. Running unsupported would risk broken or silently skipped rules | Low: development tool only, never shipped | Upgrade when those plugins support ESLint 10. Until then Dependabot ignores ESLint and `@eslint/js` majors (§6a) |
| TDEBT-002 | `pnpm audit`: 1 low (esbuild dev server, Windows file read) and 1 moderate (minimatch ReDoS) | Both are transitive **dev/build tooling** (Vitest → Vite → esbuild; Expo fingerprint → minimatch). We don't run esbuild's dev server. Forcing versions could break the tools            | Low: not in shipped code                  | Re-check each phase; resolve when upstream updates                                                               |
| TDEBT-003 | TypeScript 6.0 instead of 7.0                                                                | `typescript-eslint` supports `< 6.1`                                                                                                                                                    | None                                      | When typescript-eslint supports 7. Until then Dependabot ignores TypeScript majors (§6a)                         |

## 6a. Dependency update policy (Dependabot, `27447d3`)

Configured in `.github/dependabot.yml` (TD-028 monitoring):

- **Routine updates grouped:** patch and minor updates of development dependencies arrive
  together in one weekly "dev-tooling" PR.
- **Blocked majors ignored** (patch and minor updates of these packages are still proposed):

  | Package                | Why the major is ignored                                              | Remove the rule when           |
  | ---------------------- | --------------------------------------------------------------------- | ------------------------------ |
  | `typescript`           | TDEBT-003: `typescript-eslint` supports only TypeScript < 6.1         | TDEBT-003 is resolved          |
  | `eslint`, `@eslint/js` | TDEBT-001: plugins used by the Next.js lint config support ESLint ≤ 9 | TDEBT-001 is resolved          |
  | `@types/node`          | Runtime is Node 24 (`.nvmrc`); types must not run ahead of it         | The runtime moves past Node 24 |

- **Other major dev-tooling updates** (e.g. `tsup` 9) arrive as individual PRs and are reviewed
  one by one.
- Unchanged: Better Auth and Prisma groups, production dependency PRs, GitHub Actions updates.
- Note: GitHub applies `ignore` rules to security updates as well. A security fix that exists
  only in an ignored major would raise an alert but no PR; it is handled manually under TD-028.

**Status:** the grouping issue (majors bundled with routine updates, PR #2) is **resolved**.
TDEBT-001 and TDEBT-003 stay **open** until their compatibility blockers are resolved.

## 6b. Operational steps for the audit-log migration

- Run `packages/db/sql/setup-roles.sql` in each target database environment **before** applying
  the `audit_log` migration. The migration expects `gym_audit_writer` and fails safely (no
  changes) if it does not exist.
- Local status (2026-11-23): applied to `gym_platform_test` and to the dev database
  `gym_platform` (verified backup taken first; `prisma migrate status` up to date). Do not
  rerun or reverse it.

## 6c. Post-migration security review (2026-11-23, read-only)

No Critical, High or Medium findings. Recommendation: proceed with the scoped data-access layer.

| ID   | Finding                                                                                                                                      | Status                                                                                                                                                                                                                                                                                 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L-1  | A rare concurrent session-revocation race can return HTTP 500                                                                                | Open (low)                                                                                                                                                                                                                                                                             |
| L-5  | The revocation concurrency test could be stronger                                                                                            | Open (low)                                                                                                                                                                                                                                                                             |
| I-1  | Actor and gym context (`app.current_actor_id`, `app.current_gym_id`) are set by the application; code running as `gym_app` could forge them  | **Accepted for now. Must be resolved before production** (pre-production security review)                                                                                                                                                                                              |
| I-2  | `gym_app` has full access to `sessions`, including token hashes                                                                              | Open: investigated 2026-11-24 (read-only). Option A (column-level `UPDATE`) proposed, needs separate approval                                                                                                                                                                          |
| I-2b | `list-sessions` returns each session's stored `sha256:` token hash to the client (known since TD-024; the hash is never accepted as a token) | Fix approved 2026-11-24: explicit response allow-list (`id, createdAt, updatedAt, expiresAt, ipAddress, userAgent, current`). No frontend consumer exists yet. **implemented locally (2026-11-24), not committed; approved integration suites passed locally (136 tests), CI pending** |

## 7. Environment notes (this development machine)

- A native **PostgreSQL 18 Windows service** (`postgresql-x64-18`) occupies port 5432. Ports 5433, 5434 and 54322 are used by other projects. This project uses **5440**.
- Windows **Developer Mode** must be on (pnpm symlinks).
- The registry connection is slow here. A cold install took about 22 minutes, while installs with a warm cache take seconds.

## 8. Open questions (no answers assumed)

1. Pilot-gym requirements from Illyrian Gym & CrossFit:
   - membership package types and pricing rules (time-based, visit-based, class-only, family/student discounts)
   - payment methods used today and whether invoices must follow a legal format / show VAT
   - currency, languages needed in the apps, timezone
   - class booking rules: capacity, confirmation requirement, cancellation deadline, no-show policy
   - how check-in works today (front desk, turnstile, door hardware?)
   - which staff roles exist and what each may see (e.g. may reception see daily revenue?)
2. TD-008 sub-question: cross-gym visibility of a member's own history (needed by Phase 10).
3. TD-013: production hosting, budget and data residency (needed before pilot launch).
4. TD-020: app store account ownership (needed before pilot launch).

## Permissions: open questions (denied until decided)

The role → permission map in `packages/permissions/src/roles.ts` grants only what the
ARCHITECTURE.md §7 matrix marks as plainly allowed, plus clearly scoped entries (self,
assigned members, own classes, consent-gated data). These are **denied** until decided:

1. Admin: may reverse payments? (matrix: configurable)
2. Admin: may read financial reports and manage expenses? (matrix: configurable)
3. Admin: which part of the audit log? (matrix: ◐)
4. Receptionist: which part of the class schedule may they manage? (matrix: ◐)
5. Receptionist: may they invite or create member app accounts? (invitations, Phase 3/6)
6. Admin: may an Admin create or remove other Admins? (currently no)
7. Owner: how is ownership assigned or transferred? (currently nobody can assign OWNER through a gym)
8. Trainer: may a trainer see members beyond those assigned (e.g. for check-in at their class)?
9. Super Admin support access to a gym: scope, approval and duration (currently no gym access at all)
10. "Configurable" entries imply per-gym settings; TD-009 keeps a static map for the MVP, so per-gym configuration would need a new decision.

## Permissions security review (2026-11-22)

Review of the permissions package and API guards. Fixes approved by the product owner:
H1, M1, M4, M5, L2, L4, L5, the M1/M4 gap fix 3a, and its follow-up fixes H-3a-1 and M-3a-2. **Committed (`550e0ff`) and CI-verified.**

| ID        | Finding                                                                                                                                                             | Status                                                                                                                                                                                                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| H1        | TD-029 2FA not enforced for gym Owner/Admin/payment roles                                                                                                           | **Fixed.** `gymRolesRequireTwoFactor` (permissions). Enforced account-wide in the session guard (`requiresTwoFactor`, roles in any gym) and again per gym in `requireGymPermission`. Such accounts are limited to sign-in/out, session read and 2FA enrolment/recovery                                                                                                                     |
| M1        | Guards were opt-in                                                                                                                                                  | **Fixed.** `apps/api/src/lib/route-access.ts`: every route must run a marked guard or be declared `access: 'public'` with a reason; anything else fails at startup. Infrastructure allow-list: health checks and the CORS preflight route                                                                                                                                                  |
| M4        | Narrow permissions had no record-level enforcement                                                                                                                  | **Scoped data-access layer implemented locally (2026-11-24), not committed; approved integration suites passed locally (136 tests), CI pending.** `requireGymPermission` still refuses scoped permissions; scoped routes use `requireGymAccess` and a repository (design below)                                                                                                            |
| 3a        | Gym routes could use a session-only guard (M1/M4 gap)                                                                                                               | **Fixed.** Any route under `/v1/gyms` or with a `:gymId` parameter must use a gym-permission guard and cannot be public. Checked on a normalised URL (case, duplicate slashes, prefixed plugins, all methods)                                                                                                                                                                              |
| H-3a-1    | Root-level patterns (`/*`, `/v1*`, `/:version/...`) could serve gym URLs                                                                                            | **Fixed.** Checks apply to every route: first path segment (and the one after `/v1`) must be static; wildcards only for the exact `/v1/auth/*`, `/v1/platform/auth/*` and `OPTIONS *`                                                                                                                                                                                                      |
| M-3a-2    | `:gymId` missed inside a combined segment (`:from-:gymId`)                                                                                                          | **Fixed.** Detected anywhere; `:gymIdentifier` and similar names are not matched                                                                                                                                                                                                                                                                                                           |
| L-3a-3    | Guard markers can be forged (`markGuard` is exported)                                                                                                               | **Fixed locally (2026-11-24).** Guard kinds live in a module-private registry (not a copyable property); `markGuard` may only be imported by `modules/auth` and `modules/authz` (ESLint + architecture test)                                                                                                                                                                               |
| L-3a-4    | Gym routes are recognised by the `/v1/gyms` prefix or the `gymId` parameter name                                                                                    | Open: naming convention; a differently named gym parameter is not detected (such a route fails closed with `requireGymPermission`)                                                                                                                                                                                                                                                         |
| L-3a-5    | The not-found handler is not a route and is not classified                                                                                                          | Open: currently only returns 404                                                                                                                                                                                                                                                                                                                                                           |
| M5        | Any user could sign in on the Super Admin surface                                                                                                                   | **Fixed.** Non-admin platform sign-ins are rewritten to a never-existing email, so Better Auth answers exactly like an unknown account (same 401 body, dummy hash, same rate limit, no cookie)                                                                                                                                                                                             |
| L2        | Misleading comment on role assignment                                                                                                                               | **Fixed** (`roles.ts`)                                                                                                                                                                                                                                                                                                                                                                     |
| L4        | Circular escalation test                                                                                                                                            | **Fixed.** Hand-written allow/deny table for all 25 actor/target pairs, multi-role cases, and a subset-safeguard case                                                                                                                                                                                                                                                                      |
| L5        | Regenerable role-map snapshot                                                                                                                                       | **Fixed.** Snapshot removed; the expected map is written out by hand in the test, so `vitest -u` cannot change it                                                                                                                                                                                                                                                                          |
| M2        | Staff management not limited by the target person's roles                                                                                                           | **Open: needs business rules** (may an Admin change roles of a person who is also Owner? remove the last Owner? change own roles?)                                                                                                                                                                                                                                                         |
| M3        | Owners/Admins can assign themselves Trainer                                                                                                                         | **Open: product decision**                                                                                                                                                                                                                                                                                                                                                                 |
| M6        | Membership/gym status depends on the future resolver                                                                                                                | **Fixed, CI-verified (`7e4a3d5`)**: database resolver uses `SECURITY DEFINER` functions that return roles only for ACTIVE membership + ACTIVE gym; 12 status combinations tested                                                                                                                                                                                                           |
| Paths b–d | Deferred M4 risks: (b) handlers can access the full database client; (c) modules can call `authorizeGym` directly; (d) modules can create their own database client | **Fixed locally (2026-11-24).** (b) route modules get repositories, `@gym/db` only in `data-access/`, `modules/auth`, `modules/authz`, `server.ts`; (c) `authorizeGym`/`authorizePlatform` only in `modules/authz`; (d) `createPrismaClient` moved to `@gym/db/client` (only `server.ts`), second client outside tests throws. Enforced by ESLint and `apps/api/test/architecture.test.ts` |
| L1        | Trainer gets read only (matrix says view/create/edit, assigned)                                                                                                     | Open: conservative reading, needs confirmation                                                                                                                                                                                                                                                                                                                                             |
| L3        | Platform permissions are an interpretation                                                                                                                          | Open: provisional until the Super Admin features are specified                                                                                                                                                                                                                                                                                                                             |
| L6        | Test shortcut for enrolled sessions                                                                                                                                 | Open: acceptable; real TOTP flow covered by the auth suite                                                                                                                                                                                                                                                                                                                                 |
| L7        | Session refresh in guards does not refresh the cookie                                                                                                               | Open: usability, not security                                                                                                                                                                                                                                                                                                                                                              |

**M4 design (approved 2026-11-24; implemented locally, not committed):**
`authz.requireGymAccess({ resource: 'memberships', allow: ['memberships.read.self'] })` verifies
the member (session, path gym ID, database resolver, TD-029) and turns the strongest permission
**among those the route allows** into an access object: `{ kind: 'all' }` or
`{ kind: 'self', userId }` (user from the verified session only). A fixed, frozen table maps
permissions to scopes per resource; it is validated at load (unscoped → `all`, `.self` → `self`).
Access objects are created only in `data-access/access.ts` (private class, module-private issue
key, registry of issued objects), are frozen, and are re-checked by every repository method
(`assertIssued`: genuine object, resource, scope kind, self scope belongs to the actor).
Repositories open their own tenant transaction and build the gym + scope filter themselves.
Handlers never receive the database client. `assigned` is not implemented (no data model);
adding it breaks compilation of every repository until handled. Limits: TypeScript casts are
caught at runtime, not at compile time; deliberately malicious in-process code can still use
SQL as `gym_app` (I-1).

## Security events (TD-028 log)

| Date       | Advisory                                       | Severity | Affected?                                                                                                             | Action, owner, deadline                                                                                                                             |
| ---------- | ---------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-21 | GHSA-7589-6fvf-x4pw, `effect` ≤ 3.22.0 (ReDoS) | High     | Present via `@prisma/config` 7.10.1 (pinned `effect@3.20.0`). Not exploitable: only parses our own `prisma.config.ts` | Patched same day with a pnpm override to `effect@3.22.1` (`pnpm-workspace.yaml`). Owner: engineering. Remove the override when Prisma ships the fix |
| 2026-11-21 | esbuild (low), minimatch (moderate)            | Low/Mod. | Dev tooling only (TDEBT-002)                                                                                          | Accepted; reviewed at the next scheduled update (by 2026-12-21). Owner: engineering                                                                 |
