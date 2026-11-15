# Project Overview

> Status: **Phase 0 — draft for approval** · Last updated: 2026-11-03

## 1. Product description

A multi-tenant **Gym Management & Fitness SaaS platform**. One shared codebase and one
shared backend serve many independent gyms. Each gym gets:

- its own isolated business data (members, memberships, payments, attendance, classes),
- its own branding (logo, colors, name) applied dynamically,
- its own set of enabled feature modules,
- its own branded iOS and Android member app, built from the same mobile codebase.

The platform operator (you) manages all gyms from a Super Admin platform.

**Pilot client:** Illyrian Gym & CrossFit. It is the first tenant, not a special case. Nothing
in the code may be specific to Illyrian; everything Illyrian-specific is tenant _data_ or
tenant _build configuration_.

## 2. Project objectives

| #   | Objective                                           | How we will know it is met                                                                                          |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| O1  | Run Illyrian Gym's daily operations on the platform | Reception checks in members, sells memberships and records payments without paper or spreadsheets                   |
| O2  | Give members an app they enjoy using                | Members use the app for QR check-in, bookings and workout logging; app store rating ≥ 4.5                           |
| O3  | Onboard a second gym with **zero code changes**     | New gym = Super Admin registration + branding data + a new build profile                                            |
| O4  | Guarantee tenant isolation                          | Automated cross-tenant tests pass in CI on every change                                                             |
| O5  | Protect private fitness data                        | Photos, measurements and wellness data are visible only to the member and to people they explicitly share them with |
| O6  | Become a sellable commercial product                | Gym subscriptions, a reliable production setup, documentation, monitoring and backups                               |

## 3. Main applications

The platform has **four user-facing products**, delivered by **three front-end apps plus one
shared API**:

| Product (what people use) | Delivered by (what we deploy)                                                     |
| ------------------------- | --------------------------------------------------------------------------------- |
| Super Admin Platform      | `apps/platform`                                                                   |
| Gym Management Dashboard  | `apps/dashboard`                                                                  |
| Trainer Portal            | `apps/dashboard`: a trainer-only, role-based section of the same web app (TD-003) |
| Member Mobile Application | `apps/member` (one store build per gym)                                           |
| _(no direct users)_       | `apps/api`: the shared backend all of the above call                              |

So the monorepo has **four apps** (`platform`, `dashboard`, `member`, `api`). A separate
trainer mobile app is **out of scope** for the initial product.

| Application                  | Users                              | Platform                                                       | Purpose                                                                                                         |
| ---------------------------- | ---------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **Super Admin Platform**     | Platform operator (Super Admin)    | Web (Next.js)                                                  | Register, configure, activate and suspend gyms; manage gym administrators; platform overview; gym subscriptions |
| **Gym Management Dashboard** | Gym Owner, Gym Admin, Receptionist | Web (Next.js)                                                  | Run the gym: members, memberships, payments, invoices, expenses, attendance, classes, reports, settings         |
| **Trainer Portal**           | Trainers                           | Web (inside the Gym Dashboard, role-based)                     | Assigned members, workout plans, schedules, notes, authorized progress reports                                  |
| **Member Mobile App**        | Gym members                        | iOS + Android (Expo / React Native), one branded build per gym | Membership, QR card, bookings, payments history, workouts, progress, notifications                              |
| **API**                      | All apps above                     | Node.js service                                                | The single source of business logic, validation, authorization and tenant isolation                             |

## 4. Main modules

Modules are grouped by domain. Modules marked _(toggle)_ can be enabled or disabled per gym.

| Module                       | Description                                                                              | Phase                    |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ------------------------ |
| Identity & Access            | Global user accounts, sessions, gym memberships, roles, permissions                      | 2                        |
| Platform Administration      | Gym registry, lifecycle (active/suspended), gym admins, subscriptions                    | 3                        |
| Gym Configuration            | Profile, branding, settings, feature modules, app configuration                          | 4                        |
| Staff Dashboard              | Role-specific home screens, navigation, operational statistics                           | 5                        |
| Members & Memberships        | Member profiles, invitations, packages, assignment, renewals, freezes, discounts, expiry | 6                        |
| Finance                      | Payments, balances, invoices, PDFs, expenses, reports, exports                           | 7                        |
| Attendance & Check-in        | QR codes, scanning, membership validation, attendance history                            | 8                        |
| Classes & Booking _(toggle)_ | Schedules, capacity, reservations, waitlists, confirmations, reminders                   | 8                        |
| Member App                   | The mobile experience for all member-facing modules                                      | 9                        |
| Workout Tracking _(toggle)_  | Exercise library, logs, PRs, progress charts, goals                                      | 10                       |
| Coaching _(toggle)_          | Trainer assignments, plans, notes, shared progress                                       | 11                       |
| Engagement _(toggle)_        | Photos, measurements, cardio, wellness, challenges, achievements                         | 12                       |
| Intelligence _(toggle)_      | AI fitness and business assistants, churn risk, automated reports                        | 13                       |
| Notifications                | Push, email and in-app delivery used by all modules                                      | 8–9 (foundation earlier) |
| Audit                        | Immutable record of sensitive actions across all modules                                 | 2 (used everywhere)      |

## 5. Related documents

- [PROJECT_ROADMAP.md](./PROJECT_ROADMAP.md): phases, dependencies, completion criteria
- [ARCHITECTURE.md](./ARCHITECTURE.md): system design, tenancy, auth, infrastructure
- [DATABASE_SCHEMA.md](./DATABASE_SCHEMA.md): entities, relationships, constraints
- [TECHNICAL_DECISIONS.md](./TECHNICAL_DECISIONS.md): decisions, trade-offs, approvals needed
- [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md): what exists today
- [TESTING_STRATEGY.md](./TESTING_STRATEGY.md): how we verify everything
