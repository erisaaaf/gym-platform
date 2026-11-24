# Technical Decisions

> Last updated: 2026-11-21

Each decision records **what**, **why**, **alternatives**, and **consequences**.

Status values:

- **Locked**: decided by the product owner; change only after discussing implications.
- **Needs approval**: proposed by engineering; must be approved before the phase that uses it.
- **Approved**: approved proposal.
- **Superseded**: replaced by a later decision (kept for history).

---

## Locked decisions (from the product owner)

| ID    | Decision                                                                           |
| ----- | ---------------------------------------------------------------------------------- |
| LD-01 | Multi-tenant SaaS architecture                                                     |
| LD-02 | Shared backend and centralized database                                            |
| LD-03 | Separate data isolation for every gym                                              |
| LD-04 | One shared codebase; **no per-gym codebases**                                      |
| LD-05 | Separate iOS and Android builds per gym                                            |
| LD-06 | Dynamic branding (logo, colors, identity)                                          |
| LD-07 | Configurable feature modules per gym                                               |
| LD-08 | One global user identity can belong to multiple gyms                               |
| LD-09 | Gym-specific roles and permissions                                                 |
| LD-10 | Illyrian Gym & CrossFit is the first pilot client                                  |
| LD-11 | Stack: Monorepo, Next.js web apps, Expo mobile app, PostgreSQL, Prisma, TypeScript |

---

## Proposed decisions

### TD-001: Monorepo tooling: pnpm workspaces + Turborepo · **Approved 2026-11-05** (Phase 1)

- **What:** pnpm workspaces for packages; Turborepo for task orchestration and caching.
- **Why:** pnpm is fast, disk-efficient and strict about undeclared dependencies, which catches bugs. Turborepo runs `build/lint/test` only for changed packages and caches results, so CI stays fast as the repo grows.
- **Alternatives:** npm/yarn workspaces (simpler, slower, looser); Nx (more powerful, steeper learning curve).
- **Consequences:** contributors need pnpm installed. Expo works with pnpm monorepos, but needs Metro configuration to resolve workspace packages (handled in Phase 1).

### TD-002: TypeScript strict mode everywhere · **Approved 2026-11-05** (Phase 1)

- **Why:** catches null/undefined bugs at compile time; shared types between API and apps.
- **Consequences:** slightly slower initial development; far fewer runtime errors.

### TD-003: App split: separate Super Admin app; Trainer Portal inside the Gym Dashboard · **Approved 2026-11-05** (Phase 1)

- **What:** `apps/platform` (Super Admin) is separate. `apps/dashboard` serves Owner/Admin/Reception/Trainer with role-based navigation.
- **Why:** the Super Admin has power over **all** gyms. A separate app on a separate domain means separate cookies, a smaller attack surface and stricter MFA. Trainers share almost everything with other staff (layout, gym switcher, schedule), so a separate trainer app would duplicate code.
- **Alternatives:** one Next.js app for everything (least code, weakest separation); four separate apps (most separation, most duplication).
- **Consequences:** two Next.js apps share `ui-web`, `api-client` and `permissions` packages.

### TD-004: Standalone API service (Fastify + Zod), REST + OpenAPI · **Approved 2026-11-05** (Phase 1)

- **What:** `apps/api` is its own Node.js service built with Fastify. Request/response schemas use Zod, and the OpenAPI spec is generated from them. A typed client in `packages/api-client` is used by all apps.
- **Why:**
  - The mobile app cannot use Next.js server actions. It needs a normal HTTP API. With one API for everyone, business rules exist once.
  - A standalone service can run background workers, long jobs (PDFs, reports) and be scaled separately from the web apps.
  - REST + OpenAPI is universal. Future integrations (payment terminals, door access hardware, accounting software) can use it.
- **Alternatives:**
  - _Next.js Route Handlers as the API:_ fewer deployables, but ties the backend to the web app's deploy and serverless limits (timeouts, connection pooling), with no natural home for workers.
  - _NestJS:_ very structured (modules, guards, DI) and good for large teams, but heavier with more concepts to learn. A reasonable alternative if you prefer more built-in structure.
  - _tRPC:_ excellent type-safety for TS clients, but not a public, language-neutral API.
- **Consequences:** one more service to deploy. The web apps call the API from server components with the user's session, or from the client through the same typed client.
- **Approval amendment (2026-11-05):** the API is a **modular monolith**: one deployable, internally split into domain modules (`members`, `payments`, `classes`, …) with clear boundaries. **No microservices** unless a clearly justified future need is documented and approved here first.

### TD-005: Tenancy model: shared database, shared schema, `gymId` column · **Approved 2026-11-05** (Phase 2)

- **Why:** fits LD-02 and LD-08 (one identity across gyms); one migration path, one backup and simple operations. See ARCHITECTURE.md §5 for the comparison.
- **Consequences:** isolation depends on correct enforcement, so TD-006 is mandatory, not optional.

### TD-006: Three-layer tenant isolation (request guard + scoped repository + PostgreSQL RLS) · **Approved 2026-11-05** (Phase 2)

- **Why:** one missed `where: { gymId }` in application code would leak another gym's data. A single layer is one bug away from a breach. RLS makes the database itself refuse cross-tenant rows.
- **Alternatives:** application-layer only (simpler, riskier); RLS only (hard to debug, poor errors).
- **Consequences:** every request runs its queries inside a transaction that sets `app.current_gym_id`. RLS policies are hand-written SQL inside Prisma migrations. Tests must cover both layers. There is a small per-request overhead (negligible at our scale).
- **Approval amendment (2026-11-05):** all three layers are required. **Tenant isolation must be tested before any business feature is implemented** (Phase 2 exit gate).
- **Pooling and transaction strategy (must hold in every environment):**
  - The tenant context is set with `set_config('app.current_gym_id', $1, true)`. The `true` makes it **transaction-local**, so it disappears at `COMMIT` and can never leak to the next request that reuses the same pooled connection.
  - Every tenant-scoped unit of work runs inside **one Prisma interactive transaction** (`$transaction(async (tx) => …)`), and the `set_config` is the first statement in it. Queries outside such a transaction have no tenant context, so RLS returns zero rows (fail closed).
  - This is compatible with PgBouncer / managed poolers in **transaction mode**. Session-level `SET` (without `LOCAL`) and session-mode assumptions are forbidden.
  - The API connects as a non-owner role without `BYPASSRLS` (`gym_app`). Tables are owned by a separate migration role (`gym_migrator`); table owners bypass RLS unless `FORCE ROW LEVEL SECURITY` is set, so RLS tables also use `FORCE`.
  - Phase 1 creates the two roles locally and verifies `gym_app` cannot run DDL. Phase 2 adds the policies and the isolation suite, including a test that runs through the pooler configuration used in production.
- **Implementation note (2026-11-24, Phase 2 Step 3, layer 2; local, not committed):**
  scoped repositories in `apps/api/src/data-access/` accept only guard-issued access objects
  and add `gymId` and the scope filter themselves, inside `withTenantContext`. Route modules
  cannot import the database package (ESLint + architecture test). Details:
  IMPLEMENTATION_STATUS.md (M4 design).
- **Implementation note (2026-11-23, Phase 2 Step 1):** gyms, memberships and roles have FORCE
  RLS keyed on the transaction-local `app.current_gym_id` (set only by `withTenantContext`).
  **Limitation, approved:** PostgreSQL custom settings can be set by any role, so `gym_app` can
  forge the tenant context. RLS therefore protects against application queries that forget the
  gym filter; it does **not** protect against arbitrary SQL run as `gym_app` or compromised
  application code. The application authenticates the user and validates the membership before
  setting the context. Membership lookups before a context exists use `SECURITY DEFINER`
  functions owned by the NOLOGIN role `gym_auth_reader` (resolver option A); they trust the user
  ID passed by the API and return role names only. **Mandatory pre-production security review
  item:** a database-enforced identity bound to the session (option C) must be evaluated before
  production launch.
- **Audit log (2026-11-23, Phase 2 Step 2):** implemented per `docs/AUDIT_LOG_DESIGN.md`. The actor
  setting `app.current_actor_id` has the same limitation as the gym setting: the database verifies
  that the claimed actor owns the target session, not that the request came from that actor.

### TD-007: Authentication: self-hosted sessions (Better Auth library or equivalent) · **Approved 2026-11-05** (Phase 2)

- **What:** user accounts and sessions live in **our** PostgreSQL. A maintained auth library (proposal: Better Auth, which has a Prisma adapter and Expo support) handles password hashing, sessions, MFA, email verification and social login. Gym memberships and roles stay in our own tables.
- **Why:** global identity + per-gym roles is core to the product, so we must own the user table. No per-user fees as the platform grows.
- **Alternatives:**
  - _Clerk / Auth0 (hosted):_ fastest start and polished UI, but monthly per-user cost, vendor lock-in, and user data lives outside our DB.
  - _Supabase Auth:_ good, but pulls us toward Supabase as the whole backend.
  - _Fully custom auth:_ maximum control, highest security risk. Not recommended.
- **Consequences:** we are responsible for operating auth securely (rate limits, email delivery, MFA). The library choice is confirmed in Phase 2 after a short spike.
- **Approval amendment (2026-11-05):** **no hand-written authentication or password hashing.** Use a reliable, actively maintained library. One global identity per person; roles and permissions are independent per gym. The Phase 2 spike must confirm the chosen library's maintenance status, security record, Expo support and Prisma 7 compatibility before adoption.

### TD-008: Ownership of personal fitness data · **Approved 2026-11-05** (before Phase 10, model decided in Phase 2)

**Approved model (amended by product owner 2026-11-05).** Three ownership classes:

| Owner                      | Data                                                                                                       | Who can access by default                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **Gym**                    | Memberships, payments, invoices, attendance, class bookings                                                | Gym staff according to their permissions; the member sees their own records             |
| **Member**                 | Personal workout logs, measurements, progress photos, wellness data (also PRs and goals derived from them) | **Only the member.** Private by default                                                 |
| **Trainer (within a gym)** | Workout plans and coaching instructions the trainer authors                                                | The authoring trainer and gym staff with plan permissions; members they are assigned to |

Rules:

- Trainers and other gym staff (including Owners and Admins) may read member-owned data **only with explicit member authorization**.
- The schema and API must keep three concepts separate and never infer one from another:
  1. **Ownership**: who the data belongs to (`ownerUserId` on member-owned tables, `gymId` on gym-owned tables, `authorMembershipId` on trainer-created content).
  2. **Access permission**: what a role is allowed to do in principle (e.g. `member_data.read_shared` for trainers), defined in `packages/permissions`.
  3. **Data-sharing consent**: the member's explicit, scoped, revocable grant to a specific person in a specific gym (`DataShareGrant`: grantor, grantee membership, gym, scopes, grantedAt, revokedAt).
     Reading member-owned data requires **(2) AND (3)**: having the permission without the consent returns 403, and having the consent without the permission (e.g. the grantee lost their trainer role) also returns 403.
- Being assigned as a member's trainer does **not** imply consent. Assignment is a gym relationship, while consent is the member's choice.
- Assigning a trainer-created plan to a member does not transfer ownership. The member's _logs_ of performing that plan are member-owned.
- **Why:** Rule 6 (privacy by default; no automatic admin access). User ownership also lets a member who trains at two gyms on the platform keep one history.
- **Still open (not blocking until Phase 10):** in gym B's branded app, should a member see workouts they logged in gym A's app? Default assumption until decided: yes, their history is theirs, and gym B staff see nothing without consent.
- **Consequences:** member-owned tables use user-based RLS policies (owner OR active grant) instead of gym-based ones. Trainer, reporting and AI features must always pass through the consent check. Consent changes are audit-logged.

### TD-009: Permission-based authorization with a static role → permission map · **Approved 2026-11-05** (Phase 2)

- **What:** code checks permissions (`members.create`), never role names. Roles are bundles defined in `packages/permissions`. Users can hold several roles per gym.
- **Why:** gyms differ (e.g. some let reception see revenue). Permission checks let us add custom roles later without touching every endpoint.
- **Later option:** per-gym custom roles stored in the DB (not in MVP).

### TD-010: White-label member app: build-time tenant config + runtime branding · **Approved 2026-11-05** (Phase 4)

- **What:** one Expo project. `APP_TENANT=<slug>` selects `apps/member/tenants/<slug>/` (name, bundle ID, icon, splash, push credentials). Colors, logo and modules load at runtime from the API.
- **Why:** app stores require a distinct bundle ID, icon and name per published app, so these are fixed at build time. Everything else stays dynamic so a branding change does not require a store release.
- **Consequences:** each gym needs its own App Store / Play Console listing (in the gym's developer account or yours, a business decision, see TD-020). Adding a gym = a tenant folder + an EAS build profile. No code changes.

### TD-011: Money and time representation · **Approved 2026-11-05** (Phase 2)

- Money: integer **minor units** (cents) + ISO 4217 currency per gym. Floats can't represent 0.10 exactly, and rounding errors in finance are unacceptable.
- Time: `timestamptz` in UTC; gym IANA timezone; date-only fields (membership start/end) as `date`, interpreted in the gym's timezone.

### TD-012: Background jobs on PostgreSQL (pg-boss) · **Approved 2026-11-05** (Phase 6)

- **Why:** reminders, expiry checks, waitlist promotion and confirmation deadlines need reliable scheduled jobs with retries. pg-boss uses the database we already have, so v1 needs no Redis.
- **Alternative:** BullMQ + Redis (higher throughput, one more service). We can migrate later if volume demands it.

### TD-013: Hosting and environments · **Approved 2026-11-05** (Phase 1 for dev/CI, Phase 14 for production)

- Proposal: Vercel for the Next.js apps; a container host for API + worker; managed PostgreSQL with point-in-time recovery in an **EU region**; separate `staging` and `production`.
- **Input needed:** budget, and any data-residency/legal requirements for the pilot gym's country.

### TD-014: Object storage: S3-compatible, private by default · **Approved 2026-11-05** (Phase 4)

- Logos: public via CDN. Invoices, receipts, progress photos: private buckets, short-lived signed URLs, keys prefixed by tenant (`gyms/<gymId>/…`, `users/<userId>/…`).

### TD-015: QR check-in uses rotating signed tokens · **Approved 2026-11-05** (Phase 8)

- **What:** the member's QR encodes a short-lived signed token (e.g. valid 60 s, regenerated by the app; TOTP-style from a per-member secret so it also works **offline**). It does not encode the raw member ID.
- **Why:** a static QR can be screenshotted and shared, letting non-members enter.
- **Consequences:** scanner verifies the signature server-side. A fallback manual check-in by reception is always available.

### TD-016: Financial records are immutable · **Approved 2026-11-05** (Phase 7)

- Payments and issued invoices are never edited or deleted. Corrections create reversal/credit records with a mandatory reason, written to the audit log. This is standard accounting practice and protects the gym against internal fraud.

### TD-017: Pilot launch after Phase 9 · **Approved 2026-11-05** (now)

- **What:** pull the pilot-relevant parts of Phase 14 forward (Illyrian app build, store submission, production deploy, backups, monitoring) to run directly after Phase 9.
- **Why:** real usage feedback early; revenue earlier; Phases 10–13 shaped by real needs.
- **Consequences:** production must be stable earlier, and later phases ship as updates to a live system (requires careful migrations and feature toggles, which the architecture already plans).
- **Approval amendment (2026-11-05): production-readiness gate.** The pilot may launch after Phase 9 **only** when all of these pass:
  1. Security testing (TESTING_STRATEGY.md §7, including the pre-production items)
  2. Cross-tenant isolation suite (§5) green, including the RLS-level tests
  3. Backup taken **and** a restore drill performed and timed
  4. Error monitoring and alerting live for API, worker and apps
  5. Privacy checks (§5 privacy suite) green
  6. End-to-end tests of all pilot workflows green on web and on physical devices
- After launch, the system must stay usable while Phases 10–14 are developed: backward-compatible migrations (expand → migrate → contract), new modules behind per-gym feature toggles, staging verification before every production deploy.

### TD-018: Shared validation with Zod · **Approved 2026-11-05** (Phase 1)

- One schema validates on the client (good UX) and is **re-validated on the server** (security). The server never trusts client validation.

### TD-019: Gym-specific member profile separate from global user · **Approved 2026-11-05** (Phase 2)

- `User` holds identity (name, email, password). `MemberProfile` holds what a gym knows about the person (member number, notes, emergency contact). Gym A's notes are never visible to gym B.

### TD-020: App store account ownership · **Open: business decision, needed before Phase 14**

- Option A: publish under **your** company's developer accounts (simpler for you, standard for white-label vendors; store listing shows your company as the seller).
- Option B: publish under **each gym's** accounts (gym owns its listing; requires their accounts and access).
- This is a business/legal decision with no technical preference. Both work with TD-010.

---

## Approval record

**2026-11-05: Phase 0 approved by the product owner.** TD-001 to TD-019 approved, with
amendments to TD-004, TD-006, TD-007, TD-008 and TD-017 (recorded inline above).

Still open:

| ID                       | Topic                                                               | Needed before           |
| ------------------------ | ------------------------------------------------------------------- | ----------------------- |
| TD-008 (sub-question)    | Cross-gym visibility of a member's own history in another gym's app | Phase 10                |
| TD-013 (production part) | Production hosting provider, budget, data residency                 | Phase 14 / pilot launch |
| TD-020                   | Store account ownership                                             | Phase 14 / pilot launch |

---

## Phase 1 implementation decisions

### TD-021: Pinned toolchain versions · **Engineering decision 2026-11-05**

Exact versions are pinned (no `^` ranges for core tooling) so every machine and CI builds identically.

| Tool       | Version | Why this one                                                                                                    |
| ---------- | ------- | --------------------------------------------------------------------------------------------------------------- |
| Node.js    | 24 LTS  | Current LTS; pinned in `.nvmrc`                                                                                 |
| pnpm       | 12.16.1 | Current stable; pinned via `packageManager`                                                                     |
| TypeScript | 6.0.x   | TypeScript 7 is the newest, but `typescript-eslint` only supports `< 6.1`. Upgrade once lint tooling supports 7 |
| Prisma     | 7.10.1  | npm's `latest` tag points at an 8.0 **release candidate**; we only use stable releases                          |
| Next.js    | 16.4.x  | Current stable                                                                                                  |
| Expo SDK   | 58      | Current stable SDK (released 2026-09-29)                                                                        |
| Fastify    | 5.x     | Current stable                                                                                                  |
| Zod        | 4.x     | Current stable                                                                                                  |
| Vitest     | 5.x     | Current stable                                                                                                  |

**Rule:** no release candidates, betas or canaries in the main branch. Upgrades are deliberate pull requests.

**Supply-chain rules (pnpm):** third-party install scripts run only for packages listed in
`allowBuilds` (currently `prisma`, `@prisma/engines`, `esbuild`). pnpm's minimum-release-age
policy stays on with no exclusions. If a just-published version is needed, wait or pick the
previous release. New `allowBuilds` entries need review.

### TD-022: Two PostgreSQL roles from day one · **Engineering decision 2026-11-05** (foundation for TD-006)

- `gym_migrator`: owns the schema and runs migrations. Used only by migration commands.
- `gym_app`: used by the API at runtime. `NOSUPERUSER NOBYPASSRLS`, no DDL rights, only table-level read/write granted through default privileges.
- **Why now:** RLS (Phase 2) is meaningless if the API connects as a superuser or table owner, because both bypass RLS. Setting this up in Phase 1 means every later feature is developed under the same restrictions as production.

---

## Phase 2 decisions

Status summary (2026-11-22):

| ID     | Topic                                   | Status                                                       |
| ------ | --------------------------------------- | ------------------------------------------------------------ |
| TD-023 | Better Auth, minimal surface            | **Approved 2026-11-21 with conditions**                      |
| TD-024 | Session token storage                   | **Verified 2026-11-22 — Option B** (CI #4, commit `bf95b60`) |
| TD-025 | Password hashing                        | **Approved 2026-11-21** (Argon2id, with conditions)          |
| TD-026 | Same-origin `/api` proxy per web app    | **Approved 2026-11-21 with conditions**                      |
| TD-027 | No public self-sign-up                  | **Approved 2026-11-21 with conditions**                      |
| TD-028 | Security patch and monitoring policy    | **Approved 2026-11-21** (with additions)                     |
| TD-029 | Which roles must use two-factor sign-in | **Approved 2026-11-21** (with conditions)                    |

### TD-023: Authentication library: Better Auth (1.7.x), minimal feature surface · **Approved 2026-11-21 with conditions**

**Evaluation (2026-11-16)**, from npm registry data, the GitHub Advisory Database and a hands-on spike:

| Candidate                            | Finding                                                                                                              | Verdict                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Lucia                                | Officially deprecated (last release 2024-10)                                                                         | Excluded                                                   |
| oslo (crypto helpers)                | Deprecated                                                                                                           | Excluded                                                   |
| Auth.js (`next-auth` / `@auth/core`) | No release since 2026-07; core still pre-1.0; Next.js-centric                                                        | Poor fit: auth must live in the Fastify API and serve Expo |
| SuperTokens                          | Active, but ~76k downloads/week and needs a separate core service                                                    | Extra infrastructure                                       |
| Ory Kratos                           | Strong, but a separate identity server and database                                                                  | Extra infrastructure; users outside our schema             |
| **Better Auth**                      | 26 releases in 1.7.x since 2026-08; ~19.7M downloads/week; official Expo package; supports Prisma 5–7 and PostgreSQL | **Selected**                                               |

**Conditions set by the product owner (all mandatory):**

1. Latest **stable**, security-patched release at implementation time; no beta, rc or canary
   (npm `latest` is 1.7.27 on 2026-11-21; `beta` 1.8.0-beta.11 is excluded). It must also pass
   the pnpm minimum-release-age policy, so the newest release that is old enough is used.
2. `better-auth` and every `@better-auth/*` package pinned to the **same exact version**
   (no `^`). A CI check fails if they differ.
3. Every published advisory reviewed against the exact packages and features we use (below).
4. Minimal surface. **Never enabled:** OAuth/social login, OAuth proxy, OIDC/OAuth provider,
   magic link, email-OTP sign-in, device authorization, API keys, `organization`, `admin`,
   `multiSession`, `anonymous`, SCIM, SSO. Gyms, memberships and roles are our own tables
   (TD-009/TD-019). A test asserts the exact set of mounted auth routes, so a plugin cannot be
   enabled by accident.
5. **Enabled:** email + password, database sessions, `bearer` with `requireSignature: true`
   (mobile), `twoFactor` (TOTP + backup codes) for the roles in TD-029.
6. Rate limiting **explicitly enabled in every environment** (the library default is
   production-only), with strict sign-in and 2FA-verify rules, trusted client-IP configuration
   and automated tests.
7. Telemetry disabled (`telemetry: { enabled: false }`; the package ships `@better-auth/telemetry`).
8. Dependency monitoring and emergency patching: TD-028.

**Advisory review (2026-11-21, GitHub Advisory Database, all 27 `better-auth` advisories):**
every advisory is fixed in **1.7.7 or earlier**, so 1.7.27 is affected by none. By feature:

| Area                                                                                                                  | Count           | Relevant to us?                                                                                        |
| --------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------ |
| OAuth proxy / provider / OIDC / social auto-link / OAuth state                                                        | 10 (3 critical) | No: never enabled                                                                                      |
| Magic link / pre-account hijacking                                                                                    | 2 (1 critical)  | No: never enabled                                                                                      |
| Device authorization, API keys, organization invitations, multi-session                                               | 5               | No: never enabled                                                                                      |
| **Two-factor bypass via premature session caching** (fixed 1.4.9)                                                     | 1 critical      | **Yes** (we use 2FA). Fixed; we also keep the cookie cache **off** and test that 2FA cannot be skipped |
| **Rate limiter**: IPv6 keyed per address (fixed 1.4.17); concurrent requests exceed limits on Postgres (fixed 1.7.7)  | 2               | **Yes**. Fixed; covered by our rate-limit tests                                                        |
| **Core routing/origin**: trustedOrigins bypass, open redirects, double-slash path bypass, basePath DoS, reflected XSS | 7               | **Yes** (core). All fixed; we set `trustedOrigins` explicitly and test origin checks                   |
| Stale sessions after user deletion (fixed 1.6.11)                                                                     | 1 low           | Yes (core). Fixed; account deletion also revokes sessions explicitly                                   |

**Lesson from the record:** the core has had real bugs too (2FA bypass, origin bypass), so using
only the core lowers the risk but does not remove it. That is why TD-028 exists.

**Implementation finding (2026-11-21):** Better Auth disables its origin/CSRF checks whenever
`NODE_ENV=test` (`skipOriginCheck` defaults to `isTest()`). Our tests caught it: cross-site
requests were accepted under test. The configuration now sets `disableOriginCheck: false` and
`disableCSRFCheck: false` explicitly, so protection never depends on `NODE_ENV`. Tests and the
end-to-end proxy run assert the 403.

### TD-024: Session token storage · **Approved 2026-11-21 — Option B · Verified 2026-11-22** (CI #4, commit `bf95b60`)

**Decision 2026-11-21: Approved — Option B** (hashed session tokens), conditional on
integration into this repository and the required tests passing in CI. Until then the status
is "approved, not yet verified".

Conditions:

- Only `sha256:` hashes of session tokens are stored; a stored hash is **never** accepted as an
  authentication token, and there is no fallback that accepts stored hashes.
- The wrapper is isolated (one module), documented, and uses only Better Auth's public
  database-adapter interface. No Better Auth internals are patched.
- **Replaced endpoints:** `/revoke-session` and `/revoke-other-sessions` are disabled with
  `disabledPaths`. Reason: they look sessions up by the value returned from `/list-sessions`,
  which under option B is the stored hash; making that work would require accepting hashes as
  lookup keys, which is forbidden above. Replacements work by **session ID**, require an
  authenticated user, check ownership strictly (a user can never revoke another user's session),
  and "sign out other devices" never revokes the current session.
- Must keep working: immediate revocation, expiration, sliding refresh, password-change
  revocation, secret rotation.
- In CI: S1–S7, replacement-endpoint tests, and an adapter-method compatibility test, run
  against the production-style configuration (secure cookies, mobile bearer, rate limiting on,
  web proxy).
- **Remaining limitations and upgrade risks:** see findings 4 and 5 below. In short, the wrapper
  depends on the adapter method list and the `token` field name (guarded by the compatibility
  test, re-run on every upgrade); it protects only session tokens; IP and user-agent remain in
  the table; database write access is out of scope.
- Supporting evidence from the isolated evaluation: `docs/evidence/td-024-option-b/` (not a
  substitute for repository CI). Option C (upstream request) remains a follow-up, not a control.

**Repository integration (2026-11-21, local; CI pending):** implemented in
`apps/api/src/modules/auth/` (`hashed-session-adapter.ts`, `auth.ts`, `auth.routes.ts`).
The database also enforces hashing: `CHECK (token ~ '^sha256:[A-Za-z0-9_-]{43}$')` on
`sessions`. Replacement endpoints: `POST /v1/auth/sessions/revoke` `{ sessionId }` and
`POST /v1/auth/sessions/revoke-others` (same under `/v1/platform/auth`). Tests:
`apps/api/test/auth/*.test.ts` (S1–S7, replacements, adapter compatibility) and
`apps/api/test-e2e/web-proxy.e2e.ts` (through the real Next.js proxies). All pass locally;
**Verified 2026-11-22:** GitHub Actions CI #4 on commit `bf95b60` passed (unit, integration and end-to-end proxy suites, all conditions above). Status: implemented and verified. The conditions above stay in force: any Better Auth upgrade must pass the adapter compatibility test and S1–S7 again.

**Follow-up 2026-11-24 (approved; implemented locally, not committed):** Better Auth's `/list-sessions` returns the stored `sha256:` hash in the `token` field (it cannot be used as a token). Our route now replaces the body with an explicit allow-list (`id, createdAt, updatedAt, expiresAt, ipAddress, userAgent, current`); see IMPLEMENTATION_STATUS.md §6c (I-2b).

**Product-owner decision 2026-11-21:** option B approved **for isolated evaluation only**.
TD-024 stays pending until the product owner reviews the option B test report. The wrapper
may not be finalized or merged unless: S1–S6 pass; the original client token works while the
stored hash cannot be used as a client token; signed-token verification is tested for web and
mobile; logout and revocation take effect immediately; no code path accepts an unsigned or
unverified token; expiration, cleanup and secret rotation still work; and Better Auth's session
lifecycle and database operations are unaffected. If B needs fragile internal overrides or
creates upgrade risk, stop and report instead of forcing it. Option C (upstream request) is
approved as a follow-up and is **not** a security control until implemented and independently verified.

This replaces the earlier wording, which implied the signature makes a database leak harmless.
The analysis comes from reading the Better Auth 1.7.24 source (`plugins/bearer`,
`api/routes/session`, `api/routes/sign-out`, `context/create-context`, `cookies`) and from the
spike. Claims marked **(to test)** are not yet proven by automated tests in this repository.

**1. What is stored and what is sent**

| Where                   | Content                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Database, `session` row | `token` (32 random characters, **plain text**), `userId`, `expiresAt`, `ipAddress`, `userAgent`, timestamps                                    |
| Browser cookie          | `<token>.<signature>`, `HttpOnly`, `SameSite=Lax`, `Secure` with the `__Secure-` prefix on HTTPS, host-only (TD-026)                           |
| Mobile app              | The same `<token>.<signature>` string, received in the `set-auth-token` header, kept in `expo-secure-store`, sent as `Authorization: Bearer …` |

**2. Signature mechanism**

`signature = HMAC-SHA256(BETTER_AUTH_SECRET, token)`, base64url. Better Auth verifies the
signature before looking the token up in the database. With `requireSignature: true` the bearer
plugin ignores unsigned tokens (without it, the plugin signs a raw token itself, which would
make a raw database token usable). The secret lives only in the API's environment / secret
manager, never in the database.

**3. Can a database-only compromise expose usable sessions?**

- Threat: someone obtains a copy of the `session` table (leaked backup, read-only SQL
  injection, replica or log exposure) **but not** the API's environment.
- They hold valid raw tokens but cannot compute the signature without the secret, so the tokens
  are rejected. Verified in the spike (raw database token → 401); **(to test)** in the repo for
  both the cookie and bearer paths.
- Residual risks, stated plainly:
  - **Any code path that accepts a raw token without a signature breaks this.** In 1.7.24 the
    paths that read session tokens (`getSession`, `signOut`, bearer) verify the signature;
    `revokeSession` takes a raw token in its body but requires an authenticated session of the
    same user **(to test)**. Upgrades can add new paths, so these tests run on every upgrade.
  - An attacker with database **write** access does not need tokens (they can change data
    directly). This control only addresses read-only exposure.
  - The table still reveals who is signed in, from which IP and device (personal data), so
    backups are confidential regardless.
- **Conclusion:** the signature is an effective control against read-only database exposure
  **only while the secret stays separate from the database**. It is weaker than hashing, which
  protects even if the secret leaks as well.

**4. Secret compromised or rotated**

- Secret alone (no database): tokens are 32 random characters and cannot be guessed, so the
  secret alone does not give access to existing sessions.
- Secret **and** a database read: every active session can be hijacked. Hashing would still
  have protected us here.
- **Rotation:** session signatures use only the current secret. Better Auth's versioned
  `BETTER_AUTH_SECRETS` list applies to encrypted data, not to session signatures, so rotating
  the secret **signs everyone out** (web and mobile). Response to a suspected compromise:
  rotate the secret, delete all `session` rows, force re-login, record it in the audit log.

**5. Lifetime, refresh, revocation, logout**

| Behaviour  | Web and mobile (same mechanism)                                                                                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expiration | `expiresAt` on the session row. Proposal: 7 days (library default) for members and staff, 12 hours for Super Admins                                                                     |
| Refresh    | Sliding: when used after `updateAge` (1 day), `expiresAt` is extended in the database. The token does not change; there is no separate refresh token                                    |
| Revocation | Deleting the row ends the session on the **next request** (cookie cache off, so no delay). Used for sign-out, password change (other sessions revoked), suspension, compromise response |
| Logout     | Web: `POST /sign-out` deletes the row and clears the cookie. Mobile: the same endpoint with the bearer token, then the app deletes the token from secure storage                        |

**6. Does the spike represent production?** Not fully:

| Spike                                           | Production                                  | Action                                                                   |
| ----------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------ |
| HTTP, so no `Secure` flag or `__Secure-` prefix | HTTPS                                       | Tests run with secure cookies forced on                                  |
| Rate limiting at default (off)                  | Enabled                                     | Enabled in every environment (TD-023)                                    |
| Direct calls to the API                         | Web goes through the Next.js proxy (TD-026) | Proxy forwarding tests                                                   |
| 1.7.24, throwaway secret                        | Pinned version, real secret from env        | Tests run on the pinned version; the API refuses weak or default secrets |

**7. Options**

- **A. Accept signed, plain-stored tokens** with the controls above and tests S1–S6.
  Simplest; relies on keeping the secret separate from the database.
- **B. Also hash tokens at rest** (store `SHA-256(token)`) with a small database-adapter
  wrapper that hashes `token` on write and lookup. Protects even if the secret and database
  leak together. Cost: we customize how Better Auth talks to the database, which is security
  code we must maintain and re-test on every upgrade. **Feasibility is unproven**; it needs a
  spike first.
- **C. Report upstream** and request a built-in hashing option, adopting it when available
  (combinable with A or B).

**Engineering recommendation:** run a short spike of B. If it works cleanly (sign-in, lookup,
sliding refresh, revocation, 2FA), adopt **B + C**. If it needs fragile changes, adopt
**A + C** and record the residual risk. The product owner decides.

**Required tests for either option:**

- S1: a token read from the database and sent without a signature is rejected (cookie and bearer).
- S2: a signature made with a different secret is rejected.
- S3: after sign-out, the old cookie/bearer value is rejected.
- S4: after the session row expires or is deleted, the value is rejected.
- S5: after secret rotation, all existing sessions are rejected.
- S6: `revokeSession` with another user's raw token has no effect.
- (B only) S7: the database holds no value that equals the token in any client's cookie or header.

**Option B evaluation (2026-11-21, isolated scratch project, better-auth 1.7.27, Prisma 7.10.1, PostgreSQL 17, secure cookies forced on).**
The same 33-check script ran against A (stock) and B (wrapper).

_Implementation tested:_ a wrapper around Better Auth's public database-adapter interface
(the interface used to write custom adapters; no library internals patched). For the `session`
model only, it replaces `token` with `sha256:` + base64url(SHA-256(token)) on create and update,
hashes `token` in every `where` clause (findOne, findMany, update, updateMany, delete,
deleteMany, count, consumeOne, transactions), and returns the original token to Better Auth
only when the caller supplied it. About 80 lines.

| Check                                                                               | A                            | B                                        |
| ----------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------- |
| Original token works: web cookie and mobile bearer                                  | Pass                         | Pass                                     |
| S7: DB value differs from client token                                              | **Fail** (same)              | Pass                                     |
| S1: DB value or raw token without signature rejected (cookie and bearer)            | Pass                         | Pass                                     |
| DB value **signed with the real secret** (attacker has DB + secret), web and mobile | **Accepted: session usable** | Rejected                                 |
| S2: wrong-secret signature rejected (web and mobile)                                | Pass                         | Pass                                     |
| S3: sign-out invalidates immediately (web and mobile)                               | Pass                         | Pass                                     |
| S4: expired or deleted session rejected; expired row deleted on use                 | Pass                         | Pass                                     |
| S5: secret rotation rejects all old sessions; new sign-in works                     | Pass                         | Pass                                     |
| S6: another user cannot revoke a session (raw token or DB value)                    | Pass                         | Pass                                     |
| Sliding refresh extends `expiresAt`                                                 | Pass                         | Pass                                     |
| Password change revokes other sessions; new token works                             | Pass                         | Pass                                     |
| 2FA: no session before TOTP; verified TOTP issues a working session                 | Pass                         | Pass                                     |
| `list-sessions` returns no usable token                                             | **Fail**                     | Pass                                     |
| `revoke-session` using the token from `list-sessions`                               | Pass                         | **Fail**                                 |
| `revoke-other-sessions` revokes the others                                          | Pass                         | **Fail** (nothing revoked; fails closed) |

The signing helper used for this check is verified to reproduce a genuine signed token exactly. So in A a database leak combined with a secret leak gives every active session; in B it does not, because the attacker would need a value whose SHA-256 is stored.

**Findings:**

1. B meets every security condition. Its two failures are functional: Better Auth's
   `revoke-session` and `revoke-other-sessions` receive the stored value from `list-sessions`
   and look it up again, so nothing matches. They **fail closed** (nothing is wrongly revoked or
   accepted). Making the wrapper accept already-hashed values would fix them but would let a
   DB value act as a session token, so that fix is **rejected**.
2. Fix without internal overrides: disable those two HTTP endpoints with Better Auth's documented
   `disabledPaths` option and provide our own "revoke session by ID" and "sign out other
   devices" endpoints (authenticated, ownership checked, deleting rows by `id`). Deleting a row
   was shown to end the session immediately (S4).
3. Stock A has a separate finding: `list-sessions` returns the **raw tokens of all the user's
   sessions** to the client. With A we would also need to disable or filter that endpoint.
4. Upgrade risk of B: the wrapper depends on the adapter method list and the `token` field name.
   1.7.27 exposes `transaction, create, update, updateMany, findOne, findMany, delete,
deleteMany, consumeOne, incrementOne, count` (`incrementOne` is used only by the rate limiter
   and device authorization, not sessions). Guard: a test fails if the method list changes, and
   this whole suite runs on every Better Auth upgrade. Most wrapper bugs fail closed
   (sessions not found) rather than open.
5. Limitations of B: protects only session tokens (verification and 2FA records are separate
   tables; invitations will be hashed by our own code per TD-027); the table still holds IP and
   user-agent; database write access remains game over in both options.

**Engineering recommendation: adopt B + C**, with: the two endpoints disabled and replaced as in
finding 2; `list-sessions` kept (returns only hashes); the adapter-surface test; the full suite
in CI. Option C (upstream request) stays a follow-up and is not counted as a control. If you
prefer to avoid any custom code in the session path, A is acceptable only with `list-sessions`
disabled and the residual risk "database + secret leak = all sessions usable" recorded.

### TD-025: Password hashing: Argon2id (revised) · **Approved 2026-11-21 with conditions**

**Approved 2026-11-21:** Argon2id, m = 19 MiB, t = 2, p = 1, via the documented
`emailAndPassword.password.hash/verify` integration and `@node-rs/argon2`. Conditions: verify
the package version against our Node.js deployment targets; benchmark hash and verify under
realistic concurrent login load; rate limiting and resource controls (e.g. a cap on concurrent
hash operations) must stop login attempts from exhausting the server; tests for password
creation, verification, wrong passwords and compatibility with existing hashes.

**Finding:** Better Auth's default is scrypt with **N = 2^14, r = 16, p = 1** (about 32 MiB per
hash), in `@better-auth/utils/password.node`. OWASP's scrypt minimums are N=2^17/r=8/p=1, or
the equivalent trade-offs 2^16/8/2, 2^15/8/3, 2^14/8/5 and 2^13/8/10. The default **does not
meet** them, so the earlier "keep the default" proposal is withdrawn.

**Revised proposal:** Argon2id with OWASP's recommended configuration **m = 19 456 KiB (19 MiB),
t = 2, p = 1**, 16-byte salt and 32-byte output. It plugs in through Better Auth's documented
`emailAndPassword.password.hash/verify` hooks (confirmed in `context/create-context`). The
parameters are stored inside each hash, so they can be raised later and old hashes still verify
(rehashed on the next sign-in). ARCHITECTURE.md §6 already specifies Argon2id, so no amendment is needed.

| Library           | Type                                                         | Notes                                                                                 |
| ----------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `@node-rs/argon2` | Rust, prebuilt binaries per platform (optional dependencies) | **Recommended.** No install script, so no `allowBuilds` entry; fast; v2.2.2 (2026-10) |
| `argon2`          | C, prebuilt via `node-gyp-build`                             | Needs an install script (`allowBuilds`) and can fall back to compiling                |
| `hash-wasm`       | WebAssembly, no native code                                  | Fallback if a platform lacks a prebuilt binary; slower                                |

**Consequences:** a native binary per platform (Windows x64 for development, Linux for CI and
production); CI catches a missing binary. Our code is two small functions with tests: hash
format and parameters, verify correct and wrong passwords, and a timing sanity check.

### TD-026: Web apps reach the API through a same-origin `/api` proxy · **Approved 2026-11-21 with conditions**

- **What:** each Next.js app forwards `/api/*` to the API server (Next.js rewrites). Browsers talk only to the app's own origin.
- **Why:** session cookies are host-only per app, so a dashboard session is never sent to the Super Admin app and vice versa; no cross-site cookies; no credentialed CORS for browsers.
- **Alternatives:** a shared parent cookie domain with credentialed CORS (rejected: the apps would share cookies).
- **Consequence:** one extra hop through the Next.js server. The mobile app calls the API directly with bearer tokens.
- **Conditions (tests required):**
  - A dashboard session is rejected by the Super Admin app and vice versa. Browsers share
    cookies across ports on `localhost`, so the two apps also use **different cookie names** and
    the API accepts each name only from its own app origin.
  - `trustedOrigins` lists exactly the app origins.
  - Cookie flags verified: `HttpOnly`, `Secure`, `SameSite`, no `Domain`.
  - CSRF: state-changing requests from an untrusted `Origin` are rejected.
  - The proxy forwards the client IP in a trusted header, and the API trusts it only from the proxy.

### TD-027: No public self-sign-up · **Approved 2026-11-21 with conditions**

- **What:** the public sign-up endpoint is disabled. Accounts are created only by the Super Admin, through authorized gym invitations, or by a controlled seed script for the first Super Admin.
- **Why:** members belong to gyms, which control who joins; open sign-up widens the attack surface.
- **Invitation rules (designed in Phase 2, used from Phase 3):** single-use (consumed atomically
  in one transaction), expiring (proposal: 7 days), token stored **hashed**, bound to one email
  and one gym, revocable, and only for roles the inviter is allowed to grant (no privilege
  escalation; nobody can be invited as Super Admin). All covered by tests.
- **Seed script:** creates the first Super Admin only when none exists, reads credentials from
  the environment, never logs the password, and requires 2FA enrolment on first sign-in.

### TD-028: Security patch and monitoring policy · **Approved 2026-11-21 with additions**

- **Monitoring:** GitHub Dependabot alerts and security updates on; `.github/dependabot.yml`
  for grouped weekly updates; `pnpm audit --audit-level high` in CI (already in place); a weekly
  scheduled CI run so new advisories surface without a code change; watching security advisories
  on the Better Auth repository.
- **Update grouping (refined 2026-11-22, `27447d3`):** routine patch/minor dev-tooling updates
  are grouped; majors blocked by known incompatibilities (TypeScript, ESLint, `@eslint/js`,
  `@types/node`) are ignored until the blocker is resolved; other major dev-tooling updates are
  reviewed as individual PRs. Details in IMPLEMENTATION_STATUS.md §6a.
- **Critical/high with a fix:** assessed the same day it becomes known; patched or mitigated
  **within 48 hours of the fix being available**, through a normal PR with full CI (no skipped
  checks). The pnpm minimum-release-age policy may be bypassed for that one package only,
  recorded in the PR.
- **Critical/high without a fix:** within 24 hours, assess whether we are affected (is the
  feature used and reachable?). If so: disable or block the affected endpoint (the route
  allow-list makes this a configuration change), add a temporary guard or stricter rate limit,
  consider forcing re-login, and track it in IMPLEMENTATION_STATUS with a review date until a fix ships.
- **Medium/low:** next scheduled update, within 30 days.
- **Moderate (added 2026-11-21):** each one is assessed and the decision, owner and deadline
  are recorded in IMPLEMENTATION_STATUS.
- **Actionable alerts (added 2026-11-21):** monitoring must notify a person when an advisory
  appears (Dependabot alert e-mail/notifications to the repository owner, GitHub security
  advisory watch for Better Auth); the weekly CI run is a backstop, not the main signal.
- Each event is logged in IMPLEMENTATION_STATUS (date, advisory, affected or not, action taken).

### TD-029: Roles that must use two-factor sign-in · **Approved 2026-11-21 with conditions**

| Role                      | 2FA                                                          | Reason                                           |
| ------------------------- | ------------------------------------------------------------ | ------------------------------------------------ |
| Super Admin               | **Mandatory**, enrolled before any access                    | Controls every gym                               |
| Gym Owner, Gym Admin      | **Mandatory**                                                | Payments, staff and all member records of a gym  |
| Receptionist / front desk | Mandatory if granted payment permissions; otherwise optional | Shared desk devices make it awkward              |
| Trainer                   | Optional (encouraged)                                        | Sees only assigned members' shared data (Rule 6) |
| Member                    | Optional                                                     | Mobile convenience                               |

**Implementation (2026-11-22): implemented; GitHub CI verification pending.** Rule in `gymRolesRequireTwoFactor`
(`packages/permissions`); enforced in the API session guard (account-wide: any gym) and in
`requireGymPermission` (per gym). Tests in `apps/api/test/authz/`.

Enforced on the **server**: a user with a mandatory role and no verified 2FA gets a session that
can reach only the 2FA enrolment endpoints. Tested.

**Approved 2026-11-21 with conditions:** enforced on the server, not only in the UI. Privileged
accounts without completed 2FA are restricted to enrolment and recovery flows. Tests cover API
routes and web screens. Sensitive operations will be evaluated for requiring recent
authentication or a fresh 2FA confirmation (step-up).
