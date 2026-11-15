# Implementation Status

> Last updated: 2026-11-15 · **Current phase: Phase 1, Completed locally (pending first commit and first CI run)**

## 1. Phase status

| Phase                                  | Status                              | Notes                                                                                                              |
| -------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 0: Planning & Specification            | **Completed** (approved 2026-11-05) | Amendments recorded in TECHNICAL_DECISIONS.md                                                                      |
| 1: Setup & Infrastructure              | **Completed locally**               | All criteria verified locally (§3). The CI workflow is written but has not run yet, because the repo has no remote |
| 2: Authentication, Database & Security | Not Started                         | Next phase. Needs approval to start                                                                                |
| 3–14                                   | Not Started                         | —                                                                                                                  |

## 2. History

- **2026-11-03: Audit.** The original folder was empty (no code, no git). The product owner chose a **fresh start**; other gym projects on the machine are not the base.
- **2026-11-05: Phase 0 approved** with amendments (TD-004, TD-006, TD-007, TD-008, TD-017).
- **2026-11-12: Repository moved** from `OneDrive\Desktop\erisa\Gym-Managment` to **`C:\dev\gym-platform`**, because OneDrive sync made dependency installs hang. The old folder is an untouched pre-install copy and can be deleted by the owner.
- **2026-11-15: Phase 1** foundations completed and verified locally.

## 3. Phase 1: what exists and how it was verified

| Area              | Implemented                                                                                                                                                                                          | Verified by                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Git               | Repository on `main`, `.gitignore` (env files, builds, native folders, signing keys), `.gitattributes` (LF)                                                                                          | Inspection. No commit yet (awaiting approval)                                                                    |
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
| CI                | GitHub Actions: frozen install, format, audit (high+), DB role setup with the **same SQL** as local, migrations, lint, typecheck, tests with real Postgres, builds, mobile bundle                    | Written. **Not yet executed** (needs a GitHub remote)                                                            |
| Docs              | README (setup, commands, roles, git workflow); this file; decision log updated                                                                                                                       | Setup steps executed end-to-end                                                                                  |

**Test totals:** 33 tests, all passing (validation 3, api-client 5, db 6, api 19).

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

| ID        | Description                                                                                  | Accepted because                                                                                                                                                                        | Risk                                                             | Fix by                                             |
| --------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------- |
| TDEBT-001 | ESLint pinned to 9.39.5 (marked deprecated; 10.x is current)                                 | `eslint-plugin-import`, `jsx-a11y` and `react` (used by the Next.js and Expo lint configs) don't support ESLint 10 yet. Running unsupported would risk broken or silently skipped rules | Low: development tool only, never shipped                        | Upgrade when those plugins support ESLint 10       |
| TDEBT-002 | `pnpm audit`: 1 low (esbuild dev server, Windows file read) and 1 moderate (minimatch ReDoS) | Both are transitive **dev/build tooling** (Vitest → Vite → esbuild; Expo fingerprint → minimatch). We don't run esbuild's dev server. Forcing versions could break the tools            | Low: not in shipped code                                         | Re-check each phase; resolve when upstream updates |
| TDEBT-003 | TypeScript 6.0 instead of 7.0                                                                | `typescript-eslint` supports `< 6.1`                                                                                                                                                    | None                                                             | When typescript-eslint supports 7                  |
| TDEBT-004 | CI has never run                                                                             | No GitHub remote yet                                                                                                                                                                    | Medium: a CI-only problem (e.g. Linux path case) would go unseen | First push                                         |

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
