# Testing Strategy

> Status: **Proposed (Phase 0)**. Tooling is installed in Phase 1. Every later phase adds tests
> as part of its completion criteria; a phase without its tests is not complete.

## 1. Principles

- **Test behaviour, not implementation.** Tests describe what a user or API client observes.
- **Every important feature is tested at three levels** (Rule 7): frontend behaviour, API behaviour, database persistence and authorization.
- **Tenant isolation and privacy are tested explicitly**, never assumed.
- **Real database in integration tests.** Tenant isolation depends on PostgreSQL RLS, which a mock cannot verify.
- **CI blocks merges** when lint, type check, or any test fails.

## 2. Test pyramid and tools

| Level              | What                                                                                             | Tool (proposed)                                                  | Where                                                | Runs                              |
| ------------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------- |
| Unit               | Pure domain logic: membership state, freeze maths, pricing, balance, booking rules, PR detection | Vitest                                                           | `packages/domain`, `packages/permissions`            | Every commit                      |
| Integration (API)  | HTTP endpoint → service → real PostgreSQL. Auth, permissions, validation, tenant isolation       | Vitest + Fastify `inject` + PostgreSQL (Docker / Testcontainers) | `apps/api`                                           | Every PR                          |
| Component (web)    | Forms, tables, role-based rendering, empty/loading/error states                                  | Vitest + React Testing Library                                   | `apps/dashboard`, `apps/platform`, `packages/ui-web` | Every PR                          |
| Component (mobile) | Screens and components                                                                           | Jest (jest-expo) + React Native Testing Library                  | `apps/member`                                        | Every PR                          |
| E2E (web)          | Full user journeys in a browser against a seeded test environment                                | Playwright                                                       | `e2e/web`                                            | Every PR (smoke) / nightly (full) |
| E2E (mobile)       | Journeys on iOS simulator / Android emulator                                                     | Maestro                                                          | `e2e/mobile`                                         | Nightly + before release          |
| Accessibility      | Automated WCAG checks on key pages                                                               | axe (via Playwright)                                             | `e2e/web`                                            | Every PR                          |
| Load               | Check-in latency, concurrent bookings                                                            | k6                                                               | `e2e/load`                                           | Before Phase 8 & 14 sign-off      |

## 3. Test data

- **Factories** (`packages/db/test/factories`) create gyms, users, memberships, etc., with realistic defaults.
- Every integration test suite creates **at least two gyms** (`gymA`, `gymB`) so cross-tenant leaks show up by default.
- Each test runs in its own transaction or schema and is rolled back, so tests are independent and repeatable.
- Seed scripts for local development create demo gyms with **clearly fake** data. Seeds never run against production.

## 4. Unit testing focus areas

| Domain            | Must-test edge cases                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| Membership status | Starts today, ends today, frozen today, freeze overlapping end, renewal before expiry          |
| Dates             | Month-end (31 Jan + 1 month), leap years, DST changes in gym timezone                          |
| Money             | Partial payments, overpayment, discount rounding, reversals                                    |
| Booking           | Capacity reached, waitlist ordering, cancellation after deadline, confirmation deadline passed |
| Permissions       | Every role × every permission matches the approved matrix (table-driven test)                  |

## 5. Tenant-isolation testing (mandatory)

An automated suite that runs for **every tenant-scoped endpoint**. New endpoints are
registered in a route manifest, and CI fails if an endpoint is missing from the isolation suite.

For each endpoint, as a user who is staff in **gym A only**:

| #   | Attempt                                                                                          | Expected                                    |
| --- | ------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| T1  | Request with `:gymId` = gym B                                                                    | 403                                         |
| T2  | Request with gym A path but a resource ID belonging to gym B (e.g. `/gyms/A/members/<B-member>`) | 404 (do not reveal existence)               |
| T3  | Create a record in gym A that references a gym-B entity (e.g. book a gym-B class)                | 400/404, and the DB composite FK rejects it |
| T4  | List endpoints in gym A                                                                          | Zero gym-B rows                             |
| T5  | Request to gym A after the user's membership is disabled                                         | 403                                         |
| T6  | Request to gym A while gym A is suspended                                                        | 403 (except allowed platform routes)        |
| T7  | Direct DB query via `app_runtime` role with `current_gym_id` = A selecting gym-B rows            | 0 rows (RLS test)                           |
| T8  | Direct DB query with no `current_gym_id` set                                                     | 0 rows / error                              |

**Status (2026-11-23):** T1, T2, T4, T5, T6, T7, T8 and T3 (database level) are implemented for
the membership endpoints and tenancy tables (`apps/api/test/tenancy/`, `packages/db/test/`).
T3 at API level needs the first write endpoint (role assignment, after M2/M3 and the audit log).
The suite uses the test-only fixture role `gym_test_fixtures` (test database only) to create
data; every assertion reads through the runtime role or the API.

**Audit log (Phase 2 Step 2):** append-only, scope isolation, writer privileges, ownership
validation, strict metadata and atomicity are tested in `packages/db/test/audit-log.test.ts` and
`apps/api/test/audit/`. Audit rows are never deleted by test cleanup; tests select their own events
by request ID or fresh users.

**Privacy tests (Personal data):** moved to the **Phase 10 completion gate** (approved
2026-11-22): they need the personal-data and share-grant tables, which do not exist before
Phase 10.

| #   | Attempt                                                                        | Expected         |
| --- | ------------------------------------------------------------------------------ | ---------------- |
| P1  | Gym Owner reads a member's measurements/photos without a share grant           | 403              |
| P2  | Assigned trainer reads shared workouts                                         | 200              |
| P3  | Assigned trainer reads data with a scope that was **not** shared (e.g. photos) | 403              |
| P4  | Trainer reads data after the grant is revoked                                  | 403              |
| P5  | Unassigned trainer in the same gym                                             | 403              |
| P6  | Progress photo storage URL accessed without a signed token, or after expiry    | 403 from storage |

## 6. Mobile testing

- **Devices:** at least one recent and one older/low-end Android device, plus one iPhone, before each release.
- **Flows covered by Maestro:** sign in → home → QR card; book → confirm → cancel class; view membership & payments; receive and open a push notification; log a workout (Phase 10).
- **Conditions:** airplane mode (QR card still works within its validity window), slow 3G, session expiry mid-use, app killed and restored.
- **White-label:** build two tenant variants and verify name, icon, splash, colors and that each only signs into its own gym context.
- **Accessibility:** dynamic font sizes, VoiceOver/TalkBack labels on all interactive elements, minimum 44×44 pt touch targets.

## 7. Security testing

Per phase:

- [ ] Input validation on every endpoint (Zod), including oversized payloads
- [ ] AuthN: brute-force rate limiting, session revocation, token not logged
- [ ] AuthZ: tenant suite (§5) + privacy suite + role matrix test
- [ ] No secrets in repo (secret scanning in CI)
- [ ] Dependency vulnerability scan (`pnpm audit` / Dependabot) in CI
- [ ] Security headers (CSP, HSTS, X-Frame-Options) on web apps
- [ ] File uploads: type sniffing, size limits, no execution, private storage

Before production (Phase 14):

- [ ] OWASP ASVS Level 2 checklist review
- [ ] External penetration test or structured self-assessment with documented results
- [ ] Backup restore drill

## 8. Definition of done for a feature

1. Unit tests for its domain rules
2. API integration tests including permission and tenant-isolation cases
3. UI component tests for its key states (loading, empty, error, success)
4. E2E test if it is a primary user journey
5. CI green
6. Docs updated (IMPLEMENTATION_STATUS.md at minimum)
