/**
 * Database membership resolver and code/database consistency (Phase 2 Step 1).
 * Real database, real SECURITY DEFINER functions; fixtures via the test-only fixture role.
 */
import { GYM_ROLES } from '@gym/permissions';
import { SUPPORTED_CURRENCIES, SUPPORTED_LOCALES } from '@gym/validation';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createDbMembershipResolver } from '../../src/modules/authz/membership.db';
import { adminDb, createUser, db, fixturesDb, resetAuthTables } from '../auth/helpers';

if (!db || !adminDb || !fixturesDb) {
  throw new Error(
    'Tenancy tests need TEST_APP_DATABASE_URL, TEST_DATABASE_URL, TEST_FIXTURES_DATABASE_URL',
  );
}

beforeEach(resetAuthTables);
afterAll(async () => {
  await resetAuthTables();
  await Promise.all([db?.$disconnect(), adminDb?.$disconnect(), fixturesDb?.$disconnect()]);
});

async function gymWith(userId: string, roles: (typeof GYM_ROLES)[number][], gymActive = true) {
  const gymId = crypto.randomUUID();
  const membershipId = crypto.randomUUID();
  await fixturesDb!.gym.create({
    data: {
      id: gymId,
      slug: `gym-${gymId.slice(0, 8)}`,
      name: 'Gym',
      status: gymActive ? 'ACTIVE' : 'SUSPENDED',
      timezone: 'UTC',
      currency: 'EUR',
      defaultLocale: 'en',
    },
  });
  await fixturesDb!.gymMembership.create({
    data: { id: membershipId, gymId, userId, status: 'ACTIVE', joinedAt: new Date() },
  });
  for (const role of roles) {
    await fixturesDb!.gymMembershipRole.create({ data: { gymId, membershipId, role } });
  }
  return gymId;
}

describe('createDbMembershipResolver', () => {
  const resolver = createDbMembershipResolver(db!);

  it('returns the roles of an active membership in an active gym, and null otherwise', async () => {
    const user = await createUser();
    const active = await gymWith(user.id, ['ADMIN', 'TRAINER']);
    const suspended = await gymWith(user.id, ['OWNER'], false);
    expect(await resolver.activeGymRoles(user.id, active)).toEqual(['ADMIN', 'TRAINER']);
    expect(await resolver.activeGymRoles(user.id, suspended)).toBeNull();
    expect(await resolver.activeGymRoles(user.id, crypto.randomUUID())).toBeNull();
    expect(await resolver.activeGymRoles((await createUser()).id, active)).toBeNull();
  });

  it('activeRolesInAnyGym merges roles of active gyms only', async () => {
    const user = await createUser();
    await gymWith(user.id, ['MEMBER']);
    await gymWith(user.id, ['TRAINER', 'MEMBER']);
    await gymWith(user.id, ['OWNER'], false);
    expect(await resolver.activeRolesInAnyGym(user.id)).toEqual(['TRAINER', 'MEMBER']);
    expect(await resolver.activeRolesInAnyGym((await createUser()).id)).toEqual([]);
  });

  it('propagates database errors instead of returning an empty answer', async () => {
    await expect(resolver.activeGymRoles('not-a-uuid', crypto.randomUUID())).rejects.toThrow();
  });
});

describe('code and database stay in sync', () => {
  it('gym_role enum equals GYM_ROLES in @gym/permissions', async () => {
    const rows = await db!.$queryRaw<
      { v: string[] }[]
    >`SELECT enum_range(NULL::gym_role)::text[] AS v`;
    expect(rows[0]!.v).toEqual([...GYM_ROLES]);
  });

  it('currency and locale CHECK constraints equal the @gym/validation allow-lists', async () => {
    const rows = await db!.$queryRaw<{ name: string; def: string }[]>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname IN ('gyms_currency_supported', 'gyms_locale_supported')`;
    const values = (name: string) =>
      [...(rows.find((r) => r.name === name)?.def ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(values('gyms_currency_supported')).toEqual([...SUPPORTED_CURRENCIES]);
    expect(values('gyms_locale_supported')).toEqual([...SUPPORTED_LOCALES]);
  });

  it('every time zone Node supports (plus UTC and known aliases) exists in PostgreSQL', async () => {
    const zones = [
      ...Intl.supportedValuesOf('timeZone'),
      'UTC',
      'Europe/Kyiv',
      'Asia/Kolkata',
      'Etc/UTC',
      'Europe/Belgrade',
      'Europe/Tirane',
      'Europe/Berlin',
    ];
    const rows = await db!.$queryRaw<{ name: string }[]>`
      SELECT z AS name FROM unnest(${zones}::text[]) z
      WHERE NOT EXISTS (SELECT 1 FROM pg_timezone_names t WHERE t.name = z)`;
    expect(rows.map((r) => r.name)).toEqual([]);
  });
});
