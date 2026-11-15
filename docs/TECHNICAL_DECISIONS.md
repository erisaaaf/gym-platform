# Technical Decisions

> Last updated: 2026-11-03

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
