# Project Roadmap

> Last updated: 2026-11-15 · Current phase: **Phase 1: Completed locally** (first CI run pending)

Status values: `Not Started` · `In Progress` · `Blocked` · `Completed`.
A phase is `Completed` only when **every** completion criterion has been verified
and its Phase Completion Report has been written.

## Overview

| Phase | Name                                         | Depends on                           | Status            |
| ----- | -------------------------------------------- | ------------------------------------ | ----------------- |
| 0     | Product Planning & Technical Specification   | —                                    | Completed         |
| 1     | Project Setup & Infrastructure               | 0                                    | Completed locally |
| 2     | Authentication, Database & Security          | 1                                    | Not Started       |
| 3     | Super Admin Platform                         | 2                                    | Not Started       |
| 4     | Gym Configuration & White-Label Foundation   | 3                                    | Not Started       |
| 5     | Gym Management Dashboard                     | 2, 4                                 | Not Started       |
| 6     | Members & Membership Management              | 5                                    | Not Started       |
| 7     | Payments, Invoices & Financial Management    | 6                                    | Not Started       |
| 8     | Attendance, QR Check-in & Class Management   | 6 (7 for balance-based access rules) | Not Started       |
| 9     | Member Mobile Application MVP                | 4, 6, 7, 8                           | Not Started       |
| 10    | Workout & Fitness Tracking                   | 9                                    | Not Started       |
| 11    | Trainer Portal & Coaching                    | 5, 10                                | Not Started       |
| 12    | Advanced Fitness & Member Engagement         | 10, 11                               | Not Started       |
| 13    | AI & Business Intelligence                   | 7, 8, 10 (data must exist first)     | Not Started       |
| 14    | White-Label Distribution & Production Launch | 9 (pilot), all (full launch)         | Not Started       |

```mermaid
graph LR
  P0 --> P1 --> P2 --> P3 --> P4 --> P5 --> P6 --> P7
  P6 --> P8
  P7 --> P8
  P4 --> P9
  P8 --> P9
  P9 --> P10 --> P11 --> P12
  P5 --> P11
  P10 --> P13
  P7 --> P13
  P9 -. pilot launch .-> P14
  P12 --> P14
  P13 --> P14
```

### Recommended milestone: Pilot Launch after Phase 9 _(needs approval)_

As written, Phase 14 (production launch) comes after the AI phase. That would mean Illyrian
Gym waits for Phases 10–13 before using the platform. **Recommendation:** after Phase 9, do a
_Pilot Launch_ with the parts of Phase 14 the pilot needs: Illyrian app build, store
submission, production deployment, backups and monitoring. Then continue with Phases 10–14
while the gym uses the real system and gives feedback. See TD-017 in
[TECHNICAL_DECISIONS.md](./TECHNICAL_DECISIONS.md).

---

## Phase 0: Product Planning & Technical Specification

**Goal:** agree _what_ we build and _how_ before writing code.

**Scope:** requirements, module boundaries, roles and permissions, entities, architecture,
API structure, MVP scope, technical decisions.

**Depends on:** nothing.

**Completion criteria:**

- [x] Audit of existing repository performed (result: empty, fresh start)
- [x] Seven core documents drafted in `docs/`
- [x] All proposed decisions approved or amended by the product owner (2026-11-05)
- [x] Roles & permission matrix approved (ARCHITECTURE.md §7)
- [x] Data ownership model approved, amended (TD-008)
- [x] Pilot scope approved, with production-readiness gate (TD-017)
- [ ] Pilot gym requirements confirmed with Illyrian Gym. **Moved out of Phase 0 by the product owner:** collected before the relevant business modules (Phases 6–8) are finalised. Tracked in IMPLEMENTATION_STATUS.md §8

**Status:** Completed (2026-11-05)

---

## Phase 1: Project Setup & Infrastructure

**Goal:** an empty but production-shaped monorepo that builds, lints, type-checks and tests in CI.

**Scope:** Git repository and branching workflow; pnpm workspaces + Turborepo; `apps/platform`
(Super Admin, Next.js), `apps/dashboard` (Gym + Trainer, Next.js), `apps/member` (Expo),
`apps/api` (Node API); shared packages (`db`, `validation`, `permissions`, `ui`, `config`,
`api-client`); PostgreSQL via Docker Compose for local dev; Prisma set up with a first empty
migration; environment variable validation; ESLint, Prettier, TypeScript strict mode;
Vitest; GitHub Actions CI.

**Depends on:** Phase 0 approved.

**Completion criteria:**

- `pnpm install && pnpm build` succeeds from a clean clone
- `pnpm lint`, `pnpm typecheck`, `pnpm test` pass locally and in CI
- Every app starts locally with one command and shows a placeholder screen
- API health endpoint responds and confirms database connectivity
- Missing/invalid environment variables fail fast with a clear error
- README documents setup in ≤ 10 steps; a second machine can follow it

**Status:** Completed locally (2026-11-15). All criteria verified on the development machine;
CI is written but has not run yet (no remote). See IMPLEMENTATION_STATUS.md §3.
Additional foundation delivered: two database roles (TD-022) with automated tests, and an API
startup guard that refuses roles able to bypass RLS. Shared packages `permissions`, `domain`
and `ui-*` are intentionally created in the phases that first need them.

---

## Phase 2: Authentication, Database & Security

**Goal:** secure identity and airtight tenant isolation, before any business feature.

**Scope:** global `User` identity; sessions for web (cookies) and mobile (secure tokens);
`GymMembership` (user ↔ gym) with gym-specific roles; platform role (Super Admin) kept
separate from gym roles; permission constants and server-side enforcement; tenant context
resolution and validation on every request; tenant-scoped database access layer; PostgreSQL
Row-Level Security as a second defense layer; audit log; rate limiting; password reset;
email verification.

**Depends on:** Phase 1.

**Completion criteria:**

- A user can belong to two gyms with different roles, and each gym context shows only that gym's permissions
- Every tenant-scoped API request without a valid membership for the requested gym returns 403
- Automated cross-tenant test suite (see TESTING_STRATEGY.md §5) passes
- Database queries on tenant tables without a tenant context fail (enforced in code **and** by RLS)
- Sensitive actions write audit log entries; audit log is append-only
- Sessions can be revoked; logout invalidates server-side session
- Security checklist (TESTING_STRATEGY.md §7) passes for auth endpoints

---

## Phase 3: Super Admin Platform

**Goal:** you can create and manage gyms without touching the database.

**Scope:** Super Admin login (separate app, MFA required); gym registration (name, slug,
contact, timezone, currency, locale); gym lifecycle (`PENDING` → `ACTIVE` ↔ `SUSPENDED` →
`ARCHIVED`); invite the first Gym Owner; manage gym administrators; platform overview (real
counts); subscription foundation (plans, gym subscription records, status. Automated
billing comes later).

**Depends on:** Phase 2.

**Completion criteria:**

- Super Admin can register a gym and invite its owner; owner receives a working invitation
- Suspending a gym blocks all staff and member access to that gym (verified by test) without deleting data
- Platform overview numbers match database counts
- Every Super Admin action is audit-logged
- Gym users cannot reach any Super Admin endpoint (verified by test)

---

## Phase 4: Gym Configuration & White-Label Foundation

**Goal:** everything that makes one gym different from another is configuration, not code.

**Scope:** gym profile; branding (logo, colors, fonts within an approved set); asset upload
to object storage; theme tokens consumed by web and mobile; gym settings (business hours,
timezone, currency, tax, invoice prefix, language); feature module toggles enforced on API
and UI; mobile app configuration (per-gym build config file + runtime branding endpoint).

**Depends on:** Phase 3.

**Completion criteria:**

- Changing a gym's colors/logo updates the dashboard and member app without a redeploy
- Disabled modules are hidden in UI **and** their API endpoints return 403 for that gym
- Uploaded assets are validated (type, size) and stored outside the app server
- A second test gym with different branding renders correctly side by side
- Colour combinations are checked for WCAG AA contrast before saving

---

## Phase 5: Gym Management Dashboard

**Goal:** the staff web app shell, with real role-based experiences.

**Scope:** Owner, Admin, Receptionist and Trainer home screens; role-specific navigation
generated from permissions; gym switcher for users with multiple gyms; business overview
and operational statistics from real data; consistent design system (tables, forms,
dialogs, empty/loading/error states).

**Depends on:** Phases 2, 4.

**Completion criteria:**

- Each role sees only the navigation items and actions its permissions allow
- Direct URL access to a forbidden page shows a 403 screen and the API also refuses
- All statistics are computed from the database (no placeholder numbers)
- Every list has loading, empty and error states
- Keyboard navigation and screen-reader labels pass automated accessibility checks (axe)

---

## Phase 6: Members & Membership Management

**Goal:** the gym's member base and what each member is entitled to.

**Scope:** member registration by staff; email/SMS invitation to claim the account; member
profiles (gym-specific data); membership packages (duration, visit limits, class access,
price); assignment; renewals; freezing (with rules); discounts; expiration tracking and
alerts; access restrictions derived from membership state.

**Depends on:** Phase 5.

**Completion criteria:**

- A member can be created, invited, and claim their account; an existing global user is linked instead of duplicated
- Membership state (active, frozen, expired, cancelled) is computed by one tested domain function
- Freezing extends the end date correctly (unit-tested edge cases: month ends, leap years, timezones)
- Expiring memberships are listed and trigger notifications via a background job
- Membership history is preserved; nothing is overwritten

---

## Phase 7: Payments, Invoices & Financial Management

**Goal:** accurate, auditable money records.

**Scope:** manual payments (cash, bank transfer, card terminal); partial and full payments;
outstanding balances; invoices with per-gym sequential numbering; PDF generation; expenses
and categories; financial reports; Excel/PDF exports; corrections via reversals, never edits.

**Depends on:** Phase 6.

**Completion criteria:**

- Amounts stored as integer minor units with currency; no floating-point money anywhere
- Balance = invoiced − paid, verified by property-based tests
- Invoice numbers are unique and gap-free per gym, even under concurrent requests (tested)
- A recorded payment cannot be edited or deleted; a reversal entry with a reason is created and audit-logged
- Report totals match the sum of underlying records; exports open correctly in Excel

---

## Phase 8: Attendance, QR Check-in & Class Management

**Goal:** fast, fraud-resistant check-in and reliable class booking.

**Scope:** per-member rotating signed QR codes; staff scanner (web camera / tablet);
membership validation at check-in; attendance history; class types and recurring schedules;
capacity; reservations and cancellations; waitlists with automatic promotion; confirmation
requirements and deadlines; reminders; marking actual attendance; optional minimum
attendance / no-show rules.

**Depends on:** Phase 6 (Phase 7 if access depends on unpaid balances).

**Completion criteria:**

- Check-in decision (allow/deny + reason) returns in < 300 ms p95
- A screenshot of a QR code stops working after its validity window
- Capacity is never exceeded under concurrent booking (load-tested)
- Waitlist promotion, confirmation deadlines and reminders run as background jobs with retries
- All times displayed in the gym's timezone; stored in UTC

---

## Phase 9: Member Mobile Application MVP

**Goal:** a polished member app for the pilot gym.

**Scope:** sign-in and onboarding; home dashboard; membership overview; digital QR card
(works offline for its validity window); payment history; class schedule; booking,
cancellation and confirmation; push notifications; profile and settings; per-gym branding.

**Depends on:** Phases 4, 6, 7, 8.

**Completion criteria:**

- All flows work against the real API on physical iOS and Android devices
- Core flows covered by mobile E2E tests (TESTING_STRATEGY.md §6)
- Push notifications delivered end-to-end for booking confirmation and membership expiry
- App handles no network, slow network and expired session gracefully
- Usability check with at least 5 real members of the pilot gym; findings addressed

---

## Phase 10: Workout & Fitness Tracking

**Scope:** exercise library (global + gym custom); muscle groups; workout planner; workout
logging (sets, reps, weight, RPE); history; personal records; strength tracking; progress
charts; fitness goals.

**Depends on:** Phase 9.

**Completion criteria:** a workout logged offline syncs correctly; PRs detected
automatically and unit-tested; charts use real data; fitness data is private by default (test).

---

## Phase 11: Trainer Portal & Coaching

**Scope:** trainer profiles; trainer ↔ member assignments; workout plan creation and
assignment; training schedules; private trainer notes; progress reports limited to
explicitly shared data; coaching workflows.

**Depends on:** Phases 5, 10.

**Completion criteria:** a trainer can access **only** assigned members and **only** data
those members shared (tests for unassigned member, revoked share, other gym); gym admins
cannot read private fitness data by default (test).

---

## Phase 12: Advanced Fitness & Member Engagement

**Scope:** progress photos (private storage, signed URLs); optional body measurements;
cardio tracking; recovery and wellness check-ins; challenges; achievements; milestones;
advanced analytics.

**Depends on:** Phases 10, 11.

**Completion criteria:** photos are never publicly accessible (test with direct URL); member
can delete all personal fitness data; challenge leaderboards respect privacy opt-in.

---

## Phase 13: AI & Business Intelligence

**Scope:** AI Fitness Assistant (member); AI Business Assistant (owner); at-risk member
detection; membership growth, renewal and revenue analytics; automated monthly reports.

**Depends on:** Phases 7, 8, 10 and enough real data to be meaningful.

**Completion criteria:** AI features only read data the requesting user is authorized to
see (tested); no private health data sent to AI providers without explicit consent; report
figures reconcile with finance reports; AI cost per gym is measured and capped.

---

## Phase 14: White-Label Distribution & Production Launch

**Scope:** per-gym app builds (bundle IDs, app IDs, icons, splash screens, push
credentials); App Store and Google Play preparation; production deployment; backups and
restore drills; monitoring and alerting; security testing; documentation; first
production deployment; validation by onboarding an additional gym.

**Depends on:** Phase 9 for the pilot launch; all phases for the full launch.

**Completion criteria:**

- Illyrian app published on both stores
- A backup restore has been performed and timed
- Alerts fire for API errors, job failures and downtime
- External or structured security test performed and findings fixed
- **A second gym is onboarded with zero code changes** (the core proof of the architecture)
