# Database Schema

> Status: **Proposed (Phase 0)**. No database or Prisma schema exists yet.
> This is the logical design. It becomes `packages/db/prisma/schema.prisma` in Phase 1–2,
> and each phase adds its own tables through versioned migrations.

## 1. Ownership classes

Every table belongs to exactly one ownership class. This is the most important property of
a table in a multi-tenant system.

| Class                       | Meaning                                                                                                  | `gymId`                 | RLS                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------ |
| **Platform**                | Belongs to the platform, not to any gym                                                                  | none                    | Super Admin only                                                                           |
| **Global identity**         | Belongs to a person across all gyms                                                                      | none                    | Owner of the row (`userId`)                                                                |
| **Tenant**                  | Belongs to one gym                                                                                       | `NOT NULL`              | `gymId = current_gym_id`                                                                   |
| **Personal (member-owned)** | Belongs to a person. Optionally recorded in a gym context; readable by others only with explicit consent | nullable (context only) | `ownerUserId = current_user_id` OR (active consent grant AND grantee holds the permission) |

Per TD-008, three concepts are modelled separately and never inferred from each other:

| Concept                  | Where it lives                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| **Ownership**            | `gymId` (gym-owned), `ownerUserId` (member-owned), `authorMembershipId` (trainer-created plans and instructions) |
| **Access permission**    | Role → permission map in `packages/permissions` (code, not data)                                                 |
| **Data-sharing consent** | `DataShareGrant` rows created and revoked only by the member                                                     |

Trainer-created content (`WorkoutPlan`, coaching instructions) is **gym-scoped** (Tenant class)
with an author. The member's logs of doing a plan are member-owned.

## 2. Entities by module

### Platform & identity (Phase 2–3)

| Entity                                     | Class    | Key fields                                                                                                          | Notes                                           |
| ------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `User`                                     | Global   | id, email (unique, citext), phone, passwordHash, firstName, lastName, locale, emailVerifiedAt, status               | One per real person                             |
| `Session`                                  | Global   | id, userId, tokenHash, client (`web`/`mobile`), deviceInfo, expiresAt, revokedAt                                    | Store token **hash**, never the token           |
| `MfaFactor`                                | Global   | userId, type, secretEncrypted, verifiedAt                                                                           | Required for Super Admins                       |
| `PasswordResetToken` / `VerificationToken` | Global   | userId, tokenHash, expiresAt, usedAt                                                                                | Single use                                      |
| `PlatformAdmin`                            | Platform | userId (unique), createdAt                                                                                          | Presence = Super Admin. Separate from gym roles |
| `Gym`                                      | Platform | id, slug (unique), name, status (`PENDING/ACTIVE/SUSPENDED/ARCHIVED`), timezone, currency, defaultLocale, createdAt | The tenant itself                               |
| `SubscriptionPlan`                         | Platform | name, priceMinor, currency, interval, limits (json)                                                                 | What gyms pay the platform                      |
| `GymSubscription`                          | Platform | gymId, planId, status, currentPeriodStart/End                                                                       | Billing automation later                        |

### Tenancy, roles & configuration (Phase 2–4)

| Entity              | Class                                       | Key fields                                                                                   | Notes                                                    |
| ------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `GymMembership`     | Tenant                                      | gymId, userId, status (`INVITED/ACTIVE/DISABLED`), joinedAt                                  | **Unique (gymId, userId)**. Links a global user to a gym |
| `GymMembershipRole` | Tenant                                      | gymId, gymMembershipId, role                                                                 | A user can hold several roles in one gym                 |
| `Invitation`        | Tenant                                      | gymId, email/phone, roles, tokenHash, invitedById, expiresAt, acceptedAt                     | Staff and member invitations                             |
| `GymBranding`       | Tenant                                      | gymId (unique), primaryColor, secondaryColor, logoAssetId, appName                           | Runtime branding                                         |
| `GymSettings`       | Tenant                                      | gymId (unique), businessHours (json), invoicePrefix, taxRate, rules (json)                   | Typed via Zod, not free-form                             |
| `GymFeature`        | Tenant                                      | gymId, featureKey, enabled                                                                   | **Unique (gymId, featureKey)**                           |
| `Asset`             | Tenant                                      | gymId, kind, storageKey, mimeType, sizeBytes, uploadedById                                   | Files live in object storage, not the DB                 |
| `AuditLog`          | Tenant (gymId nullable for platform events) | gymId, actorUserId, action, entityType, entityId, before (json), after (json), ip, createdAt | Append-only: no UPDATE/DELETE grant                      |

### Members & memberships (Phase 6)

| Entity             | Class  | Key fields                                                                                    | Notes                             |
| ------------------ | ------ | --------------------------------------------------------------------------------------------- | --------------------------------- |
| `MemberProfile`    | Tenant | gymId, gymMembershipId (unique), memberNumber, dateOfBirth, emergencyContact, notes, joinedAt | Gym-specific member data (TD-019) |
| `MembershipPlan`   | Tenant | gymId, name, durationDays/Months, visitLimit, classAccess, priceMinor, active                 | Packages the gym sells            |
| `Membership`       | Tenant | gymId, memberProfileId, planId, startDate, endDate, status, priceMinor, discountId            | Snapshot price at sale time       |
| `MembershipFreeze` | Tenant | gymId, membershipId, startDate, endDate, reason, createdById                                  | Extends endDate via domain logic  |
| `Discount`         | Tenant | gymId, name, type (`PERCENT/FIXED`), value, validFrom/To                                      |                                   |

### Finance (Phase 7)

| Entity                        | Class  | Key fields                                                                                                                                              | Notes                                        |
| ----------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `Invoice`                     | Tenant | gymId, number, memberProfileId, issuedAt, dueAt, totalMinor, currency, status                                                                           | **Unique (gymId, number)**                   |
| `InvoiceLine`                 | Tenant | gymId, invoiceId, description, quantity, unitPriceMinor, membershipId?                                                                                  |                                              |
| `InvoiceCounter`              | Tenant | gymId (unique), nextNumber                                                                                                                              | Row-locked to issue gap-free numbers         |
| `Payment`                     | Tenant | gymId, kind (`PAYMENT/REVERSAL`), invoiceId?, memberProfileId, amountMinor, method (`CASH/BANK/CARD`), receivedAt, receivedById, reversalOfId?, reason? | **Immutable**. Corrections are reversal rows |
| `Expense` / `ExpenseCategory` | Tenant | gymId, categoryId, amountMinor, spentAt, description, receiptAssetId                                                                                    |                                              |

Outstanding balance is **derived** (sum of invoices − sum of payments), not stored. A cached
column can be added later if performance requires it, but the derived value stays the source
of truth.

### Attendance & classes (Phase 8)

| Entity          | Class  | Key fields                                                                                                                   | Notes                                        |
| --------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `CheckIn`       | Tenant | gymId, memberProfileId, membershipId?, checkedInAt, method (`QR/MANUAL`), result (`ALLOWED/DENIED`), denyReason, staffUserId | Denied attempts are recorded too             |
| `ClassType`     | Tenant | gymId, name, description, defaultCapacity, color                                                                             |                                              |
| `ClassSchedule` | Tenant | gymId, classTypeId, trainerMembershipId, rrule, startTime, durationMin, capacity                                             | Recurring rule                               |
| `ClassSession`  | Tenant | gymId, scheduleId?, startsAt, endsAt, capacity, trainerMembershipId, status                                                  | Concrete occurrence, generated ahead         |
| `Booking`       | Tenant | gymId, classSessionId, memberProfileId, status (`BOOKED/CONFIRMED/CANCELLED/ATTENDED/NO_SHOW`), bookedAt, confirmedAt        | **Unique (classSessionId, memberProfileId)** |
| `WaitlistEntry` | Tenant | gymId, classSessionId, memberProfileId, position, createdAt                                                                  | Promoted by background job                   |
| `BookingRule`   | Tenant | gymId, confirmationRequired, confirmationDeadlineMin, cancelDeadlineMin, noShowLimit                                         | Could live in GymSettings                    |

### Notifications (Phase 8–9)

| Entity                 | Class  | Key fields                                                  |
| ---------------------- | ------ | ----------------------------------------------------------- |
| `PushDevice`           | Global | userId, appTenantSlug, expoPushToken, platform, lastSeenAt  |
| `Notification`         | Tenant | gymId, userId, type, title, body, data, readAt, createdAt   |
| `NotificationDelivery` | Tenant | gymId, notificationId, channel, status, attempts, lastError |

### Fitness & coaching (Phase 10–12)

| Entity                                               | Class                    | Key fields                                                                                                        | Notes                                                                                                                |
| ---------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `Exercise`                                           | Platform **or** Tenant   | gymId (null = global library), name, muscleGroups, equipment, media                                               | Global library + gym custom                                                                                          |
| `MuscleGroup`                                        | Platform                 | name                                                                                                              | Reference data                                                                                                       |
| `WorkoutPlan`                                        | Tenant (trainer-created) | gymId, authorMembershipId, name, structure (normalized tables)                                                    | Created by trainers. Assigning it to a member does not transfer ownership                                            |
| `WorkoutPlanAssignment`                              | Tenant                   | gymId, planId, memberProfileId, assignedById, startDate                                                           |                                                                                                                      |
| `TrainerAssignment`                                  | Tenant                   | gymId, trainerMembershipId, memberProfileId, active                                                               | Basis of trainer access                                                                                              |
| `TrainerNote`                                        | Tenant                   | gymId, trainerMembershipId, memberProfileId, body, visibility                                                     |                                                                                                                      |
| `WorkoutLog` / `WorkoutSet`                          | Personal                 | ownerUserId, gymId? (context), performedAt, exercise, reps, weight, rpe                                           | Owned by the member                                                                                                  |
| `PersonalRecord`                                     | Personal                 | ownerUserId, exerciseId, metric, value, achievedAt                                                                |                                                                                                                      |
| `FitnessGoal`                                        | Personal                 | ownerUserId, type, target, deadline                                                                               |                                                                                                                      |
| `BodyMeasurement`                                    | Personal (sensitive)     | ownerUserId, type, value, measuredAt                                                                              | Private by default                                                                                                   |
| `ProgressPhoto`                                      | Personal (sensitive)     | ownerUserId, assetKey, takenAt                                                                                    | Private bucket, signed URLs only                                                                                     |
| `WellnessEntry` / `CardioSession`                    | Personal                 | ownerUserId, …                                                                                                    |                                                                                                                      |
| `DataShareGrant`                                     | Personal                 | grantorUserId, gymId, granteeMembershipId, scopes (`WORKOUTS/MEASUREMENTS/PHOTOS/WELLNESS`), grantedAt, revokedAt | **Consent.** Required (together with the grantee's permission) for any staff read of member-owned data. Audit-logged |
| `Challenge` / `ChallengeParticipant` / `Achievement` | Tenant                   | gymId, …                                                                                                          | Leaderboards opt-in                                                                                                  |

## 3. Core relationships

```mermaid
erDiagram
  User ||--o{ GymMembership : "belongs to gyms via"
  Gym  ||--o{ GymMembership : has
  GymMembership ||--o{ GymMembershipRole : "has roles"
  GymMembership ||--o| MemberProfile : "is a member"
  Gym ||--o{ MembershipPlan : sells
  MemberProfile ||--o{ Membership : holds
  MembershipPlan ||--o{ Membership : "instance of"
  Membership ||--o{ MembershipFreeze : "paused by"
  MemberProfile ||--o{ Invoice : billed
  Invoice ||--o{ InvoiceLine : contains
  Invoice ||--o{ Payment : "paid by"
  MemberProfile ||--o{ CheckIn : records
  ClassSchedule ||--o{ ClassSession : generates
  ClassSession ||--o{ Booking : has
  ClassSession ||--o{ WaitlistEntry : queues
  MemberProfile ||--o{ Booking : makes
  GymMembership ||--o{ TrainerAssignment : "trains (as trainer)"
  MemberProfile ||--o{ TrainerAssignment : "is coached"
  User ||--o{ WorkoutLog : owns
  User ||--o{ DataShareGrant : grants
  GymMembership ||--o{ DataShareGrant : receives
```

## 4. Important constraints

| Constraint                                                                                                                                              | Why                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `gymId NOT NULL` on all Tenant tables                                                                                                                   | No orphan or ambiguous rows                                              |
| Every Tenant table has `@@unique([gymId, id])`                                                                                                          | Allows composite foreign keys                                            |
| Child → parent FKs are composite `(gymId, parentId) → parent(gymId, id)`                                                                                | **Database-enforced**: a gym-A booking can never reference a gym-B class |
| Unique `(gymId, userId)` on `GymMembership`                                                                                                             | One membership per person per gym                                        |
| Unique `(gymId, number)` on `Invoice`                                                                                                                   | Legal invoice numbering per gym                                          |
| Unique `(classSessionId, memberProfileId)` on `Booking`                                                                                                 | No double booking                                                        |
| Capacity check runs in a transaction with `SELECT … FOR UPDATE` on `ClassSession`                                                                       | No overbooking under concurrency                                         |
| `CHECK (amountMinor > 0)` on Payment; a reversal is a row with `kind = REVERSAL` and `reversalOfId` set (unique, so a payment is reversed at most once) | Amounts are always positive; the sign comes from `kind`                  |
| `CHECK (endDate >= startDate)` on Membership, Freeze                                                                                                    | Data sanity                                                              |
| Unique lowercase email on `User` (citext)                                                                                                               | One identity per email                                                   |
| `ON DELETE RESTRICT` for financial tables                                                                                                               | Money records are never cascade-deleted                                  |
| `ON DELETE CASCADE` only for Personal data owned by a deleted user                                                                                      | Right to erasure                                                         |
| Indexes start with `gymId` on Tenant tables (e.g. `(gymId, createdAt)`, `(gymId, status)`)                                                              | Every query filters by tenant first                                      |

## 5. Security considerations

1. **Row-Level Security** on every Tenant table, `ENABLE` + `FORCE`, as implemented (§5a):
   `USING (gym_id = public.app_current_gym_id())`, where `app_current_gym_id()` is
   `NULLIF(current_setting('app.current_gym_id', true), '')::uuid`. A **missing or empty**
   context gives `NULL`, so the policy matches **no rows**; an **invalid** value raises an
   error. The API sets the context only through `withTenantContext`
   (`set_config('app.current_gym_id', $1, true)` inside one interactive transaction). That is
   transaction-local, so it never leaks between requests and works with connection poolers.
   The setting can be changed by any role, so RLS guards against unscoped application queries,
   not against arbitrary SQL (TD-006 implementation note).
2. **Database roles** (as implemented): `gym_migrator` (owns tables, runs migrations) and
   `gym_app` (used by the API, subject to RLS, **no** `BYPASSRLS`, no DDL, no UPDATE/DELETE on
   `AuditLog`). Phase 2 adds `gym_auth_reader` (NOLOGIN owner of the membership lookup
   functions), Phase 2 Step 2 adds `gym_audit_writer` (NOLOGIN owner of `audit_record`,
   INSERT-only on `audit_log`) and, in the test database only, `gym_test_fixtures` (§5a).
3. **Personal data policies:** `ownerUserId = app.current_user_id` OR an active `DataShareGrant` with the required scope (the API additionally checks the grantee's permission).
4. **Secrets and tokens** are stored only as hashes (sessions, invitations, resets). MFA secrets are encrypted at the application layer.
5. **IDs:** UUIDv4 (random, non-guessable), generated by the application (approved 2026-11-22). Never expose sequential IDs. `memberNumber` is a separate display number.
6. **PII minimisation:** no national ID numbers or card numbers stored. Card payments record only the method, never card data, which keeps us out of PCI scope.
7. **Backups** are encrypted. A restore is tested before production launch.
8. **Migrations** are reviewed SQL (Prisma migrate + hand-written RLS SQL in the same migration) and are never edited after being applied.

## 5a. Tenancy as implemented (Phase 2 Step 1, migration `tenancy_core`)

| Table                  | Key / constraints                                                                                                                                                                                       | `gym_app` access         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `gyms`                 | PK `id` (UUIDv4); unique `slug` (`^[a-z0-9]+(-[a-z0-9]+)*$`, 3–50, not reserved); `name` 1–200, trimmed, no control chars; `currency IN ('EUR')`; `default_locale IN ('en','sq','de')`; timezone format | SELECT, current gym only |
| `gym_memberships`      | PK `id`; unique `(gym_id, user_id)`; unique `(gym_id, id)`; FK gym, user (`RESTRICT`); `ACTIVE` requires `joined_at`                                                                                    | SELECT, current gym only |
| `gym_membership_roles` | PK `(membership_id, role)`; composite FK `(gym_id, membership_id)` → `gym_memberships(gym_id, id)`                                                                                                      | SELECT, current gym only |

- Statuses: gym `PENDING/ACTIVE/SUSPENDED/ARCHIVED`, membership `INVITED/ACTIVE/DISABLED`.
  Only an `ACTIVE` membership in an `ACTIVE` gym grants roles.
- All three tables: `ENABLE` + `FORCE ROW LEVEL SECURITY`. Policy for `gym_app`:
  `SELECT USING (gym_id = app_current_gym_id())`, where `app_current_gym_id()` reads the
  transaction-local setting `app.current_gym_id` (set only by `withTenantContext` in
  `packages/db/src/tenant.ts`). No write grants and no write policies yet. No policy for the
  migrator: as owner it can `TRUNCATE` but sees 0 rows.
- Membership lookup before a tenant context exists: `auth_active_gym_roles(user, gym)` and
  `auth_active_roles_any_gym(user)`, `SECURITY DEFINER`, owned by `gym_auth_reader`, pinned
  `search_path`, return role names only, `EXECUTE` for `gym_app` only (not `PUBLIC`).
- **Limitation (TD-006 note):** any role can set `app.current_gym_id`. RLS protects against
  unscoped application queries, not against arbitrary SQL as `gym_app`.
- Test-only: `gym_test_fixtures` (NOBYPASSRLS) gets DML and `fixtures_all` policies on these
  three tables **in `gym_platform_test` only**, via `packages/db/sql/test-fixtures-role.sql`.
  Production migrations contain no fixture objects.

## 5b. Audit log as implemented (Phase 2 Step 2, migration `audit_log`)

Table `audit_log` (append-only). Full design: `docs/AUDIT_LOG_DESIGN.md`. Written only by
`audit_record` (SECURITY DEFINER, owner `gym_audit_writer`); unconditional triggers block UPDATE,
DELETE and TRUNCATE for every role; FORCE RLS; `gym_app` may read only GYM-scope rows of the current
gym. Step 2 writes ACCOUNT-scope session events only. `actor_user_id` is pseudonymous personal data
(not anonymous) without a foreign key.

## 6. Open questions (need product-owner input)

- Does a member's workout history show in another gym's app? (TD-008 sub-question, needed by Phase 10)
- Which personal details does the pilot gym require at registration (date of birth, ID, photo)?
- Is VAT/tax shown on invoices for the pilot gym? Is there a legal invoice format requirement?
- Visit-limited packages (e.g. "12 visits"): does a class booking count as a visit, or only a check-in?
- Is the freeze length limited per membership or per year?
