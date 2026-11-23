# Gym Platform

Multi-tenant Gym Management & Fitness SaaS: one codebase serving many gyms, each with
isolated data, its own branding and its own member app. Pilot client: Illyrian Gym & CrossFit.

> **Status:** Phase 1 (project setup & infrastructure). No business features yet.
> See [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md).

## Repository layout

| Path                  | What it is                                                 | Local URL             |
| --------------------- | ---------------------------------------------------------- | --------------------- |
| `apps/api`            | Fastify API: the only component that talks to the database | http://localhost:4000 |
| `apps/dashboard`      | Gym Management Dashboard + Trainer Portal (Next.js)        | http://localhost:3000 |
| `apps/platform`       | Super Admin Platform (Next.js)                             | http://localhost:3001 |
| `apps/member`         | Member mobile app (Expo / React Native)                    | Expo dev server :8081 |
| `packages/db`         | Prisma schema, migrations, DB client, role setup SQL       |                       |
| `packages/validation` | Zod schemas shared by API and apps                         |                       |
| `packages/api-client` | Typed HTTP client used by all apps                         |                       |
| `packages/config`     | Shared ESLint and TypeScript configuration                 |                       |
| `docs/`               | Architecture, decisions, roadmap, status, testing strategy |                       |

## Prerequisites

- **Node.js 24** (see `.nvmrc`)
- **pnpm 12.16.1**: `npm install -g pnpm@12.16.1`
- **Docker Desktop**, running
- **Windows only:** turn on _Settings → System → For developers → Developer Mode_ (pnpm needs symlinks)
- Keep the project **outside OneDrive/Dropbox** (e.g. `C:\dev\gym-platform`). Syncing `node_modules` makes installs hang.

## Setup (first time)

```bash
pnpm install          # 1. install dependencies
pnpm setup            # 2. create .env files from every .env.example (never overwrites)
pnpm db:up            # 3. start local PostgreSQL (port 5440) and create the database roles
pnpm db:deploy        # 4. apply migrations to the dev database
pnpm check            # 5. lint + typecheck + test (should be all green)
pnpm dev              # 6. start the API and both web apps
```

Open http://localhost:3000 and http://localhost:3001. Each page shows live API and database status.

To also apply migrations to the **test** database (needed by `pnpm test`):

```bash
cd packages/db
DATABASE_URL="postgresql://gym_migrator:migrator_local_only@localhost:5440/gym_platform_test" pnpm migrate:deploy
```

### Member app

```bash
pnpm --filter @gym/member dev
```

Set `EXPO_PUBLIC_API_URL` in `apps/member/.env` to an address the phone can reach.
`localhost` means the phone itself, so use `10.0.2.2` on the Android emulator or your computer's LAN IP on a real device.

### Test database fixture role (once, and after every migration)

The tenancy tests write fixtures through a **test-only** role that exists only for
`gym_platform_test`. After applying migrations to the test database, run:

```bash
pnpm db:setup-test   # creates/refreshes gym_test_fixtures; writes its generated password and
                     # ADMIN_DATABASE_URL only to git-ignored test env files (packages/db/.env,
                     # apps/api/.env.test). The API runtime file apps/api/.env never gets the
                     # admin URL.
```

If your database volume predates Phase 2 Step 1, also rerun the role setup once (it is safe
to rerun): `docker exec gym-platform-postgres psql -U postgres -d postgres -v migrator_password=migrator_local_only -v app_password=app_local_only -v db_name=gym_platform_test -f /gym-sql/setup-roles.sql`
(and the same with `db_name=gym_platform`).

## Everyday commands

| Command               | Does                                                           |
| --------------------- | -------------------------------------------------------------- |
| `pnpm dev`            | Run API + web apps with hot reload                             |
| `pnpm check`          | Lint, typecheck and test everything                            |
| `pnpm build`          | Production builds                                              |
| `pnpm format`         | Format all files with Prettier                                 |
| `pnpm db:migrate`     | Create and apply a new migration after editing `schema.prisma` |
| `pnpm db:studio`      | Browse the database (as the migrator role)                     |
| `pnpm db:reset-local` | **Deletes** local DB data and recreates it from scratch        |

## Database roles (security foundation)

| Role                | Used by                                  | Can                                                                       |
| ------------------- | ---------------------------------------- | ------------------------------------------------------------------------- |
| `gym_migrator`      | Prisma CLI (migrations)                  | Own and change the schema                                                 |
| `gym_app`           | The running API                          | Read/write table rows only. No DDL, cannot bypass Row-Level Security      |
| `gym_auth_reader`   | Membership lookup functions (owner)      | Cannot log in. Reads only the tenancy tables, inside the lookup functions |
| `gym_audit_writer`  | Audit writer function (owner)            | Cannot log in. INSERT-only on `audit_log`, cannot read it                 |
| `gym_test_fixtures` | Tenancy tests (`gym_platform_test` only) | Writes test fixtures on three allow-listed tables. Never used by the API  |

The API **refuses to start** if its connection role can create tables or bypass RLS.
The same `packages/db/sql/setup-roles.sql` script is used locally, in CI and for production provisioning.

**Before applying new migrations, rerun `setup-roles.sql` in each target database environment**
(local dev, test, staging, production). It is safe to rerun. The audit-log migration requires the
`gym_audit_writer` role and stops with a clear error, changing nothing, if the role is missing.

## Environment variables

Each app/package has its own `.env.example`. Only `.env.example` is committed; `.env` files are git-ignored.
Every service validates its environment at startup and fails fast with a clear message.
Never put secrets in `NEXT_PUBLIC_*` or `EXPO_PUBLIC_*` variables, because they are shipped to browsers and phones.

## Git workflow

- `main` is always releasable. CI must be green before merging.
- Work on short-lived branches: `feat/<topic>`, `fix/<topic>`, `chore/<topic>`, `docs/<topic>`.
- Open a pull request into `main`. CI runs lint, typecheck, tests (with a real PostgreSQL), builds and the mobile bundle.
- Commit messages: imperative, with a type prefix (`feat: add member invitations`).
- Database migrations are never edited after they have been merged. Write a new migration instead.

## Documentation

Start with [docs/PROJECT_OVERVIEW.md](docs/PROJECT_OVERVIEW.md), then
[ARCHITECTURE](docs/ARCHITECTURE.md), [TECHNICAL_DECISIONS](docs/TECHNICAL_DECISIONS.md) and
[PROJECT_ROADMAP](docs/PROJECT_ROADMAP.md).
