/**
 * Tenancy RLS and lookup-function tests (Phase 2 Step 1). Every behavioural assertion reads
 * through the RUNTIME role (gym_app); fixtures are written through the test-only fixture role.
 * Maps to TESTING_STRATEGY.md §5: T3 (DB level), T7, T8.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  connect,
  createGym,
  createMembership,
  createUser,
  inTenant,
  resetTenancy,
  type GymStatus,
  type MembershipStatus,
} from './helpers';

let app: pg.Client;
let migrator: pg.Client;
let fixtures: pg.Client;

beforeAll(async () => {
  [app, migrator, fixtures] = await Promise.all([
    connect('TEST_APP_DATABASE_URL'),
    connect('TEST_DATABASE_URL'),
    connect('TEST_FIXTURES_DATABASE_URL'),
  ]);
});
afterAll(async () => {
  await resetTenancy(migrator, fixtures);
  await Promise.all([app?.end(), migrator?.end(), fixtures?.end()]);
});
beforeEach(async () => resetTenancy(migrator, fixtures));

const TABLES = ['gyms', 'gym_memberships', 'gym_membership_roles'] as const;
const gymColumn = (table: string) => (table === 'gyms' ? 'id' : 'gym_id');

async function twoGyms() {
  const [gymA, gymB] = [await createGym(fixtures), await createGym(fixtures)];
  const [u1, u2] = [await createUser(migrator), await createUser(migrator)];
  await createMembership(fixtures, gymA, u1, ['OWNER']);
  await createMembership(fixtures, gymB, u2, ['MEMBER', 'TRAINER']);
  return { gymA, gymB, u1, u2 };
}

describe('Row-Level Security (runtime role)', () => {
  it('T7: in gym A context the runtime role sees only gym A rows, in every tenancy table', async () => {
    const { gymA, gymB } = await twoGyms();
    await inTenant(app, gymA, async () => {
      for (const table of TABLES) {
        const { rows } = await app.query(`SELECT ${gymColumn(table)} AS gym FROM ${table}`);
        expect(rows.length, table).toBeGreaterThan(0);
        expect(
          rows.every((r) => r.gym === gymA),
          table,
        ).toBe(true);
        const other = await app.query(`SELECT 1 FROM ${table} WHERE ${gymColumn(table)} = $1`, [
          gymB,
        ]);
        expect(other.rowCount, `${table} gym B`).toBe(0);
      }
    });
  });

  it('T8: without a tenant context the runtime role sees no rows', async () => {
    await twoGyms();
    await inTenant(app, null, async () => {
      for (const table of TABLES) {
        expect((await app.query(`SELECT 1 FROM ${table}`)).rowCount, table).toBe(0);
      }
    });
    for (const table of TABLES) {
      expect((await app.query(`SELECT 1 FROM ${table}`)).rowCount, `${table} autocommit`).toBe(0);
    }
  });

  it('T8: an invalid tenant context value raises an error instead of matching', async () => {
    await twoGyms();
    await expect(
      inTenant(app, 'not-a-uuid', () => app.query('SELECT 1 FROM gyms')),
    ).rejects.toThrow(/invalid input syntax for type uuid/);
  });

  it('the tenant context is transaction-local: it is gone after the transaction', async () => {
    const { gymA } = await twoGyms();
    await inTenant(app, gymA, async () => {
      expect((await app.query('SELECT 1 FROM gyms')).rowCount).toBe(1);
    });
    const { rows } = await app.query("SELECT current_setting('app.current_gym_id', true) AS v");
    expect(rows[0].v === null || rows[0].v === '').toBe(true);
    expect((await app.query('SELECT 1 FROM gyms')).rowCount).toBe(0);
  });

  it('the runtime role cannot write to any tenancy table, even in its own gym context', async () => {
    const { gymA } = await twoGyms();
    const attempts = [
      "INSERT INTO gyms (id, slug, name, timezone, currency, default_locale, updated_at) VALUES (gen_random_uuid(), 'new-gym', 'X', 'UTC', 'EUR', 'en', now())",
      "UPDATE gyms SET name = 'hacked'",
      'DELETE FROM gyms',
      'TRUNCATE gyms CASCADE',
      "UPDATE gym_memberships SET status = 'ACTIVE'",
      'DELETE FROM gym_memberships',
      'TRUNCATE gym_memberships CASCADE',
      "INSERT INTO gym_membership_roles (gym_id, membership_id, role) SELECT gym_id, id, 'OWNER' FROM gym_memberships",
      'DELETE FROM gym_membership_roles',
      'TRUNCATE gym_membership_roles',
    ];
    for (const sql of attempts) {
      await expect(
        inTenant(app, gymA, () => app.query(sql)),
        sql,
      ).rejects.toThrow(/permission denied/);
    }
  });

  it('FORCE RLS applies to the table owner: the migrator sees no rows', async () => {
    await twoGyms();
    for (const table of TABLES) {
      expect((await migrator.query(`SELECT 1 FROM ${table}`)).rowCount, table).toBe(0);
    }
    const { rows } = await migrator.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
       WHERE relname = ANY($1) ORDER BY relname`,
      [[...TABLES]],
    );
    expect(rows.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
  });
});

describe('constraints', () => {
  it("T3 (database level): a role row cannot point at another gym's membership", async () => {
    const { gymA, gymB, u2 } = await twoGyms();
    const membershipB = (
      await fixtures.query('SELECT id FROM gym_memberships WHERE user_id = $1', [u2])
    ).rows[0].id;
    await expect(
      fixtures.query(
        "INSERT INTO gym_membership_roles (gym_id, membership_id, role) VALUES ($1, $2, 'ADMIN')",
        [gymA, membershipB],
      ),
    ).rejects.toThrow(/gym_membership_roles_gym_id_membership_id_fkey/);
    expect(gymB).not.toBe(gymA);
  });

  it('one membership per user per gym', async () => {
    const gym = await createGym(fixtures);
    const user = await createUser(migrator);
    await createMembership(fixtures, gym, user, ['MEMBER']);
    await expect(createMembership(fixtures, gym, user, ['MEMBER'])).rejects.toThrow(
      /gym_memberships_gym_id_user_id_key/,
    );
  });

  const gymInsert = (fields: Record<string, string>) => {
    const row = {
      slug: `gym-${randomUUID().slice(0, 8)}`,
      name: 'Gym',
      timezone: 'Europe/Belgrade',
      currency: 'EUR',
      default_locale: 'en',
      ...fields,
    };
    return fixtures.query(
      `INSERT INTO gyms (id, slug, name, timezone, currency, default_locale, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, now())`,
      [row.slug, row.name, row.timezone, row.currency, row.default_locale],
    );
  };

  it.each([
    ['slug', '-abc', 'gyms_slug_format'],
    ['slug', 'abc-', 'gyms_slug_format'],
    ['slug', 'a--b', 'gyms_slug_format'],
    ['slug', 'Abc', 'gyms_slug_format'],
    ['slug', 'ab_c', 'gyms_slug_format'],
    ['slug', 'ab', 'gyms_slug_format'],
    ['slug', 'a'.repeat(51), 'gyms_slug_format'],
    ['slug', 'admin', 'gyms_slug_not_reserved'],
    ['name', ' padded', 'gyms_name_valid'],
    ['name', '', 'gyms_name_valid'],
    ['name', 'bad\nname', 'gyms_name_valid'],
    ['currency', 'USD', 'gyms_currency_supported'],
    ['default_locale', 'fr', 'gyms_locale_supported'],
    ['timezone', 'Europe/Berlin; DROP', 'gyms_timezone_format'],
  ])('rejects %s = %j (%s)', async (field, value, constraint) => {
    await expect(gymInsert({ [field]: value })).rejects.toThrow(new RegExp(constraint));
  });

  it('accepts valid gyms, including a 50-character slug', async () => {
    await expect(gymInsert({ slug: 'a'.repeat(50) })).resolves.toBeDefined();
    await expect(
      gymInsert({ slug: 'illyrian-gym', timezone: 'Europe/Kyiv' }),
    ).resolves.toBeDefined();
  });

  it('an ACTIVE membership needs joined_at', async () => {
    const gym = await createGym(fixtures);
    const user = await createUser(migrator);
    await expect(
      fixtures.query(
        "INSERT INTO gym_memberships (id, gym_id, user_id, status, updated_at) VALUES (gen_random_uuid(), $1, $2, 'ACTIVE', now())",
        [gym, user],
      ),
    ).rejects.toThrow(/gym_memberships_active_joined/);
  });
});

describe('membership lookup functions (SECURITY DEFINER)', () => {
  const gymStatuses: GymStatus[] = ['PENDING', 'ACTIVE', 'SUSPENDED', 'ARCHIVED'];
  const membershipStatuses: MembershipStatus[] = ['INVITED', 'ACTIVE', 'DISABLED'];

  for (const gymStatus of gymStatuses) {
    for (const membershipStatus of membershipStatuses) {
      const grants = gymStatus === 'ACTIVE' && membershipStatus === 'ACTIVE';
      it(`gym ${gymStatus} + membership ${membershipStatus} -> ${grants ? 'roles' : 'no roles'}`, async () => {
        const gym = await createGym(fixtures, gymStatus);
        const user = await createUser(migrator);
        await createMembership(fixtures, gym, user, ['ADMIN', 'TRAINER'], membershipStatus);
        const one = await app.query('SELECT auth_active_gym_roles($1, $2)::text[] AS r', [
          user,
          gym,
        ]);
        const any = await app.query('SELECT auth_active_roles_any_gym($1)::text[] AS r', [user]);
        expect(one.rows[0].r).toEqual(grants ? ['ADMIN', 'TRAINER'] : []);
        expect(any.rows[0].r).toEqual(grants ? ['ADMIN', 'TRAINER'] : []);
      });
    }
  }

  it('work without a tenant context although the runtime role itself sees no rows (FORCE RLS)', async () => {
    const { gymA, u1 } = await twoGyms();
    expect((await app.query('SELECT 1 FROM gym_memberships')).rowCount).toBe(0);
    const { rows } = await app.query('SELECT auth_active_gym_roles($1, $2)::text[] AS r', [
      u1,
      gymA,
    ]);
    expect(rows[0].r).toEqual(['OWNER']);
  });

  it('any-gym lookup merges distinct roles across active gyms only; per-gym lookup is per gym', async () => {
    const user = await createUser(migrator);
    const [g1, g2, g3] = [
      await createGym(fixtures),
      await createGym(fixtures),
      await createGym(fixtures, 'SUSPENDED'),
    ];
    await createMembership(fixtures, g1, user, ['MEMBER', 'TRAINER']);
    await createMembership(fixtures, g2, user, ['TRAINER', 'RECEPTIONIST']);
    await createMembership(fixtures, g3, user, ['OWNER']);
    const any = await app.query('SELECT auth_active_roles_any_gym($1)::text[] AS r', [user]);
    expect(any.rows[0].r).toEqual(['RECEPTIONIST', 'TRAINER', 'MEMBER']);
    const g2Roles = await app.query('SELECT auth_active_gym_roles($1, $2)::text[] AS r', [
      user,
      g2,
    ]);
    expect(g2Roles.rows[0].r).toEqual(['RECEPTIONIST', 'TRAINER']);
    const other = await app.query('SELECT auth_active_gym_roles($1, $2)::text[] AS r', [
      await createUser(migrator),
      g1,
    ]);
    expect(other.rows[0].r).toEqual([]);
  });
});
