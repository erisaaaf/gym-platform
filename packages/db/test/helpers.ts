import { randomUUID } from 'node:crypto';
import pg from 'pg';

/**
 * Connections for the tenancy/privilege tests. Missing configuration FAILS the tests (never a
 * silent skip): see README "Database tests" and scripts/setup-test-db.mjs.
 *
 *   migrator  TEST_DATABASE_URL           owner; TRUNCATE + global tables (users) only
 *   app       TEST_APP_DATABASE_URL       the runtime role; every RLS assertion uses it
 *   fixtures  TEST_FIXTURES_DATABASE_URL  test-only role; writes tenancy fixtures
 *   admin     ADMIN_DATABASE_URL          superuser, read-only catalog inspection (harness only)
 */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. Run \`pnpm db:setup-test\` (local) or see the CI workflow.`,
    );
  }
  return value;
}

export async function connect(envName: string, database?: string): Promise<pg.Client> {
  const url = new URL(requireEnv(envName));
  if (database) url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

export async function resetTenancy(migrator: pg.Client, fixtures: pg.Client) {
  // audit_log is append-only and references gyms: TRUNCATE gyms CASCADE would reach it and is
  // blocked. Tenancy rows are deleted through the fixture role (DELETE is subject to its test-only
  // policy); users are truncated by the owner. Audit rows are never deleted by test cleanup.
  await fixtures.query('DELETE FROM gym_membership_roles');
  await fixtures.query('DELETE FROM gym_memberships');
  await fixtures.query('DELETE FROM gyms');
  await migrator.query('TRUNCATE users CASCADE');
}

export type GymStatus = 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
export type MembershipStatus = 'INVITED' | 'ACTIVE' | 'DISABLED';

export async function createUser(migrator: pg.Client) {
  const id = randomUUID();
  await migrator.query(
    'INSERT INTO users (id, name, email, updated_at) VALUES ($1, $2, $3, now())',
    [id, 'Test User', `${id}@gym.test`],
  );
  return id;
}

export async function createGym(fixtures: pg.Client, status: GymStatus = 'ACTIVE') {
  const id = randomUUID();
  await fixtures.query(
    `INSERT INTO gyms (id, slug, name, status, timezone, currency, default_locale, updated_at)
     VALUES ($1, $2, 'Test Gym', $3::gym_status, 'Europe/Belgrade', 'EUR', 'en', now())`,
    [id, `gym-${id.slice(0, 8)}`, status],
  );
  return id;
}

export async function createMembership(
  fixtures: pg.Client,
  gymId: string,
  userId: string,
  roles: string[],
  status: MembershipStatus = 'ACTIVE',
) {
  const id = randomUUID();
  await fixtures.query(
    `INSERT INTO gym_memberships (id, gym_id, user_id, status, joined_at, updated_at)
     VALUES ($1, $2, $3, $4::membership_status, CASE WHEN $4::text = 'ACTIVE' THEN now() END, now())`,
    [id, gymId, userId, status],
  );
  for (const role of roles) {
    await fixtures.query(
      'INSERT INTO gym_membership_roles (gym_id, membership_id, role) VALUES ($1, $2, $3)',
      [gymId, id, role],
    );
  }
  return id;
}

/** Runs `fn` in one transaction with the tenant context set exactly like withTenantContext. */
export async function inTenant<T>(client: pg.Client, gymId: string | null, fn: () => Promise<T>) {
  await client.query('BEGIN');
  try {
    if (gymId !== null) {
      await client.query("SELECT set_config('app.current_gym_id', $1, true)", [gymId]);
    }
    return await fn();
  } finally {
    await client.query('ROLLBACK');
  }
}
