# Architecture

> Status: **Proposed (Phase 0)**. Items tagged _(TD-xxx)_ link to
> [TECHNICAL_DECISIONS.md](./TECHNICAL_DECISIONS.md) and need approval before Phase 1.

## 1. System overview

```mermaid
graph TB
  subgraph Clients
    PLAT[Super Admin Platform<br/>Next.js · apps/platform]
    DASH[Gym Dashboard + Trainer Portal<br/>Next.js · apps/dashboard]
    MOB[Member App<br/>Expo · apps/member<br/>one build per gym]
  end

  subgraph Backend
    API[API Service<br/>Node.js · apps/api]
    JOBS[Background Worker<br/>same codebase as API]
  end

  subgraph Data
    PG[(PostgreSQL<br/>shared DB, RLS)]
    S3[(Object Storage<br/>logos, PDFs, photos)]
  end

  subgraph External
    PUSH[Expo Push / APNs / FCM]
    MAIL[Email / SMS provider]
    AI[AI provider · Phase 13]
  end

  PLAT -->|HTTPS · cookie session| API
  DASH -->|HTTPS · cookie session| API
  MOB  -->|HTTPS · bearer token| API
  API --> PG
  API --> S3
  JOBS --> PG
  JOBS --> PUSH
  JOBS --> MAIL
  API -. Phase 13 .-> AI
```

**Core principle:** the **API is the only component that talks to the database.** All three
front-ends are untrusted clients. Business rules, validation, authorization and tenant
isolation live in the API, so they cannot be bypassed by calling the API directly or by a
modified mobile app.

## 2. Application boundaries

| App                      | Responsibility                                                            | Must NOT                                                    |
| ------------------------ | ------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `apps/platform`          | Super Admin UI. Served on its own domain (e.g. `platform.<domain>`)       | Be reachable by gym users; share cookies with the dashboard |
| `apps/dashboard`         | Gym staff UI (Owner, Admin, Receptionist, Trainer). Role-based navigation | Contain business rules beyond display logic; query the DB   |
| `apps/member`            | Member UI. Branded per gym at build time + runtime                        | Store secrets; trust its own gym ID as proof of access      |
| `apps/api`               | HTTP API, auth, authorization, tenancy, domain logic                      | Render UI                                                   |
| `apps/api` (worker mode) | Scheduled and queued jobs: reminders, expiries, waitlist, reports         | Be exposed over HTTP                                        |

Why the Trainer Portal is inside the dashboard rather than a separate app: trainers are gym
staff, use the same layout, and many trainers also do reception work. A separate app would
duplicate the shell, auth and gym switcher. Role-based navigation gives trainers a focused
experience. _(TD-003)_

## 3. Monorepo layout _(TD-001)_

```
Gym-Managment/
├─ apps/
│  ├─ platform/        Next.js – Super Admin
│  ├─ dashboard/       Next.js – Gym staff + trainers
│  ├─ member/          Expo – member app (white-label)
│  │  └─ tenants/      per-gym build config (icons, splash, bundle IDs)
│  └─ api/             Node.js API + worker
├─ packages/
│  ├─ db/              Prisma schema, migrations, tenant-scoped client
│  ├─ domain/          Pure business logic (membership state, pricing, booking rules)
│  ├─ validation/      Zod schemas shared by API and clients
│  ├─ permissions/     Roles, permissions, role→permission map
│  ├─ api-client/      Typed HTTP client used by all three apps
│  ├─ ui-web/          Web design system (dashboard + platform)
│  ├─ ui-tokens/       Design tokens (spacing, type, radii) + theme builder from gym branding
│  └─ config/          Shared ESLint, TS, Prettier configs
├─ docs/
├─ docker-compose.yml  Local PostgreSQL (host port 5440). MinIO added in Phase 4
└─ .github/workflows/  CI
```

Packages are created in the phase that first needs them (Phase 1 created `db`, `validation`,
`api-client` and `config`), so the repo never contains empty placeholder packages.

`packages/domain` is deliberately free of HTTP and database code. That keeps the hardest
rules (when is a membership active? can this booking be made?) easy to unit-test.

## 4. Backend architecture _(TD-004)_

Layered, organised by module (`members`, `memberships`, `payments`, `classes`, …):

```
HTTP route  →  validate input (Zod)  →  resolve auth + tenant context
            →  check permission       →  service (uses packages/domain)
            →  repository (tenant-scoped Prisma)  →  PostgreSQL
            →  audit log / enqueue jobs  →  response DTO (never raw DB rows)
```

- **Routes** are thin: parse, authorize, call a service, shape the response.
- **Services** hold use cases ("sell membership", "book class") and own transactions.
- **Repositories** are the only place Prisma is used, and they always receive the tenant context.
- **Errors** use one typed error hierarchy (`NotFound`, `Forbidden`, `Conflict`, `Validation`) mapped to a consistent JSON error format.
- **API versioning:** all routes under `/v1`.
- **Background jobs** use a PostgreSQL-backed queue _(TD-012)_, so v1 needs no Redis.

### API structure

| Scope                  | Prefix                           | Example                                                                    |
| ---------------------- | -------------------------------- | -------------------------------------------------------------------------- |
| Public / auth          | `/v1/auth/*`                     | `POST /v1/auth/login`, `POST /v1/auth/password-reset`                      |
| Current user           | `/v1/me/*`                       | `GET /v1/me`, `GET /v1/me/gyms`                                            |
| Platform (Super Admin) | `/v1/platform/*`                 | `POST /v1/platform/gyms`, `POST /v1/platform/gyms/:gymId/suspend`          |
| Tenant (gym)           | `/v1/gyms/:gymId/*`              | `GET /v1/gyms/:gymId/members`, `POST /v1/gyms/:gymId/classes/:id/bookings` |
| Public gym config      | `/v1/public/gyms/:slug/branding` | Branding for the login screen, before sign-in                              |

The gym ID is in the **path** for every tenant request, which makes it visible, loggable,
and impossible to forget. It is **never trusted**: see §5.

## 5. Multi-tenant architecture _(TD-005, TD-006)_

**Model:** one shared PostgreSQL database, one shared schema. Every tenant-owned table has
a non-null `gymId` column.

### Three layers of isolation

1. **Request layer:** middleware resolves `gymId` from the path, loads the caller's
   `GymMembership` for that gym, and rejects with 403 if none exists, the membership is not
   active, or the gym is suspended. The result is a `TenantContext { gymId, userId, roles,
permissions }` attached to the request. Super Admins get access through an explicit,
   audit-logged _support access_ mechanism, not a silent bypass.
2. **Data access layer:** route handlers never get the database client. They pass a
   guard-issued access object to a repository (`apps/api/src/data-access/`), which opens the
   tenant transaction for that gym and adds `gymId` and the scope filter to every query. Raw
   SQL and transactions are allowed only in `data-access/` and the auth/authz modules
   (ESLint + architecture test).
3. **Database layer:** PostgreSQL **Row-Level Security** policies on every tenant table
   compare `gymId` with a per-transaction setting (`app.current_gym_id`). If layers 1 and 2
   have a bug, the database still returns nothing.

**Cross-tenant references** are blocked structurally: child tables reference parents with
composite foreign keys `(gymId, parentId)`, so a booking in gym A cannot point at a class in
gym B even if application code is wrong (see DATABASE_SCHEMA.md §4).

### Why not a database or schema per gym?

| Option                          | Isolation                        | Ops cost                                          | Cross-gym identity | Fits us? |
| ------------------------------- | -------------------------------- | ------------------------------------------------- | ------------------ | -------- |
| DB per tenant                   | Strongest                        | High: N migrations, N backups                     | Hard               | No       |
| Schema per tenant               | Strong                           | Medium: migrations × N, Prisma support is awkward | Hard               | No       |
| **Shared schema + gymId + RLS** | Strong when enforced in 3 layers | Low                                               | Natural            | **Yes**  |

The requirement that _one global user can belong to several gyms_ strongly favours the
shared schema.

## 6. Authentication _(TD-007)_

- **One global identity:** a `User` has one email/phone and one password (or social login),
  regardless of how many gyms they belong to.
- **Web apps:** HTTP-only, `Secure`, `SameSite=Lax` session cookies; CSRF protection on mutations.
- **Mobile app:** opaque session token in `expo-secure-store` (iOS Keychain / Android Keystore), sent as a bearer token.
- **Sessions are stored server-side** (revocable). Short-lived access token + rotating refresh token for mobile.
- **Super Admin:** separate app/domain, mandatory MFA (TOTP), shorter session lifetime.
- **Staff:** MFA optional in v1, recommended for Owners.
- **Account claiming:** staff create a member and an invitation; the person sets a password via a one-time link. If the email already belongs to a global user, the gym is linked to that user instead.
- Password hashing with Argon2id; rate limiting and lockout on login and reset endpoints.

## 7. Authorization _(TD-009)_

### Roles

| Level    | Role           | Summary                                                          |
| -------- | -------------- | ---------------------------------------------------------------- |
| Platform | `SUPER_ADMIN`  | Manages gyms and platform. Not a gym role.                       |
| Gym      | `OWNER`        | Everything in their gym, including finances, staff and settings  |
| Gym      | `ADMIN`        | Operations and staff management; finance access configurable     |
| Gym      | `RECEPTIONIST` | Front desk: check-in, members, sell memberships, record payments |
| Gym      | `TRAINER`      | Classes they lead, assigned members, plans, notes                |
| Gym      | `MEMBER`       | Their own data via the member app                                |

A user can hold **multiple roles in one gym** (e.g. Trainer + Receptionist) and **different
roles in different gyms**.

### Permissions

Code checks **permissions**, never roles. Example: `requirePermission('payments.record')`,
not `if role === 'RECEPTIONIST'`. Roles are a named bundle of permissions defined in
`packages/permissions`. That makes custom roles possible later without rewriting checks.

**Proposed permission matrix** (✔ = allowed, ◐ = limited, — = denied):

| Permission area                                           | Owner |     Admin      | Reception |      Trainer       |   Member    |
| --------------------------------------------------------- | :---: | :------------: | :-------: | :----------------: | :---------: |
| Gym settings & branding                                   |   ✔   | ◐ (no billing) |     —     |         —          |      —      |
| Staff management                                          |   ✔   | ✔ (not owners) |     —     |         —          |      —      |
| Members: view / create / edit                             |   ✔   |       ✔        |     ✔     |  ◐ assigned only   |   ◐ self    |
| Membership packages: configure                            |   ✔   |       ✔        |     —     |         —          |      —      |
| Sell / renew / freeze membership                          |   ✔   |       ✔        |     ✔     |         —          |      —      |
| Record payments                                           |   ✔   |       ✔        |     ✔     |         —          |      —      |
| Reverse payments                                          |   ✔   | ◐ configurable |     —     |         —          |      —      |
| Financial reports & expenses                              |   ✔   | ◐ configurable |     —     |         —          |      —      |
| Check-in members                                          |   ✔   |       ✔        |     ✔     |   ◐ own classes    | ◐ self (QR) |
| Class schedule: manage                                    |   ✔   |       ✔        |     ◐     |   ◐ own classes    |      —      |
| Bookings                                                  |   ✔   |       ✔        |     ✔     |   ◐ own classes    |   ◐ self    |
| Workout plans: create/assign                              |   ✔   |       ✔        |     —     | ✔ assigned members |   ◐ self    |
| **Private fitness data** (photos, measurements, wellness) |   —   |       —        |     —     |  ◐ only if shared  |   ✔ self    |
| Audit log                                                 |   ✔   |       ◐        |     —     |         —          |      —      |

**Implementation (2026-11-22):** `packages/permissions` holds the catalog and role bundles;
the API checks them with `requirePlatformPermission` / `requireGymPermission`. Entries marked
◐ "configurable" or with an undefined scope are **denied** until decided (list in
IMPLEMENTATION_STATUS.md). Scoped entries use separate permissions (`members.read.assigned`,
`classes.manage.own`, `bookings.self`, `member_data.read.shared`); a scoped permission never
implies the unscoped one. Role assignment is limited by `canAssignGymRole` (Owner → any gym
role except Owner; Admin → Receptionist, Trainer, Member; nobody → Super Admin).

`memberships.read` (approved 2026-11-22) lets **Owner and Admin** list a gym's memberships
(read-only; Receptionist excluded until decided).

**Enforcement rules (security review 2026-11-22):**

- Every API route must run an auth/authz guard or be declared public with a stated reason;
  otherwise the API refuses to start (`apps/api/src/lib/route-access.ts`).
- Gym routes (`/v1/gyms/...` or any `:gymId` parameter) must use a gym-permission guard; a
  session-only guard or a public declaration is refused at startup.
- Scoped permissions (`.self`, `.assigned`, `.own`, `.shared`) cannot be used with
  `requireGymPermission`. They are used only through `requireGymAccess`, which issues a trusted
  access object that the repositories in `apps/api/src/data-access/` require and turn into the
  query filter, so a narrow permission can never authorize an unfiltered query (M4). Only
  `memberships.read.self` is wired so far.
- TD-029 two-factor is enforced on the server for Super Admins and for gym Owners, Admins and
  any account with payment permissions, account-wide and again per gym.
- Only Super Admins can sign in on the Super Admin surface; other accounts get the same answer
  as an unknown account.

**Private fitness data is not readable by Owners or Admins by default.** Access comes only
from an explicit share grant created by the member (TD-008). This follows Rule 6.

## 8. White-label architecture _(TD-010)_

Branding has two parts:

| Build-time (needs a new app build)   | Runtime (changes instantly)  |
| ------------------------------------ | ---------------------------- |
| App name, bundle ID / application ID | Primary/secondary colors     |
| App icon, splash screen              | Logo shown inside the app    |
| Push notification credentials        | Feature modules enabled      |
| Gym ID / slug baked into the build   | Texts, opening hours, rules  |
| Deep link scheme                     | Membership packages, classes |

- `apps/member/tenants/<slug>/tenant.json` + assets → read by `app.config.ts` using the `APP_TENANT` env var.
- One EAS build profile per gym (`eas.json`): `illyrian-production`, `illyrian-preview`, …
- At launch the app calls `/v1/public/gyms/:slug/branding` and caches the theme.
- The baked-in gym ID only **selects** which gym the app shows. The server still checks membership on every call.

## 9. Infrastructure _(TD-013, TD-014)_

| Concern        | Proposal                                                          | Notes                                                   |
| -------------- | ----------------------------------------------------------------- | ------------------------------------------------------- |
| Web hosting    | Vercel (or similar) for `platform` and `dashboard`                | Preview deploys per pull request                        |
| API + worker   | Container host (Fly.io / Railway / Render / AWS ECS)              | Same image, two process types                           |
| Database       | Managed PostgreSQL in an EU region                                | Point-in-time recovery, daily backups                   |
| Object storage | S3-compatible (Cloudflare R2 / AWS S3)                            | Private buckets, signed URLs; public CDN only for logos |
| Email / SMS    | Transactional provider (e.g. Postmark/Resend; SMS TBD)            | Per-gym sender name                                     |
| Push           | Expo Push Service via EAS-managed credentials                     | Per-gym credentials                                     |
| Monitoring     | Error tracking (Sentry) + uptime + structured logs                | Add in Phase 1 (dev) and Phase 14 (prod alerting)       |
| CI/CD          | GitHub Actions: lint → typecheck → test → build; deploy on `main` | Migrations run as a separate, gated step                |
| Environments   | `local` → `preview` → `staging` → `production`                    | Production DB never used for development                |

## 10. Cross-cutting concerns

- **Time:** store UTC (`timestamptz`); each gym has an IANA timezone; all date logic (membership end, class times) happens in the gym's timezone inside `packages/domain`.
- **Money:** integer minor units + ISO currency code per gym. Never floats.
- **i18n:** all UI strings in translation files from Phase 1. Each gym has a default locale, and members can choose their own.
- **Auditing:** an `AuditLog` row for every sensitive mutation (who, what, gym, before/after, IP, time).
- **Soft deletion:** business records (members, payments, invoices) are archived, not deleted. Personal fitness data is truly deleted on member request.
- **Observability:** every request has a request ID; logs include `gymId` and `userId` (never passwords, tokens or health data).
