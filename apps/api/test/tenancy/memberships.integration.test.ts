/**
 * Tenancy API tests (Phase 2 Step 1) through the REAL HTTP pipeline (app.inject), real
 * sessions, the real database membership resolver, real RLS and real permission checks.
 * Fixtures (gyms, memberships, roles) are written via the test-only gym_test_fixtures role.
 *
 * Test IDs follow docs/TESTING_STRATEGY.md §5:
 *   T1 another gym's ID in the path -> 403
 *   T2 own gym path, resource ID of another gym -> 404
 *   T4 list endpoint -> zero rows of another gym
 *   T5 disabled/invited membership -> 403
 *   T6 gym not ACTIVE -> 403
 * Phase 2 Step 3 (M4): GET /memberships/me with the self scope.
 */
import type { DatabaseClient } from '@gym/db';
import { createPrismaClient } from '@gym/db/client';
import type { GymRole } from '@gym/permissions';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app';
import { createDbMembershipResolver } from '../../src/modules/authz/membership.db';
import {
  adminDb,
  createUser,
  db,
  enrolledSession,
  fixturesDb,
  makeAuthApp,
  mobileHeaders,
  resetAuthTables,
  SECRET,
  signIn,
  webHeaders,
} from '../auth/helpers';

type GymStatus = 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
type MembershipStatus = 'INVITED' | 'ACTIVE' | 'DISABLED';

let app: App;

beforeAll(() => {
  // Missing configuration must fail, never skip (approved design).
  if (!db || !adminDb || !fixturesDb) {
    throw new Error(
      'TEST_APP_DATABASE_URL, TEST_DATABASE_URL and TEST_FIXTURES_DATABASE_URL are required (pnpm db:setup-test)',
    );
  }
});
beforeEach(async () => {
  await resetAuthTables();
  app = await makeAuthApp(SECRET, { membershipResolver: createDbMembershipResolver(db!) });
});
afterEach(async () => app.close());
afterAll(async () => {
  await resetAuthTables();
  await Promise.all([db?.$disconnect(), adminDb?.$disconnect(), fixturesDb?.$disconnect()]);
});

async function createGym(status: GymStatus = 'ACTIVE') {
  const id = crypto.randomUUID();
  await fixturesDb!.gym.create({
    data: {
      id,
      slug: `gym-${id.slice(0, 8)}`,
      name: 'Test Gym',
      status,
      timezone: 'Europe/Belgrade',
      currency: 'EUR',
      defaultLocale: 'en',
    },
  });
  return id;
}

async function addMembership(
  gymId: string,
  userId: string,
  roles: GymRole[],
  status: MembershipStatus = 'ACTIVE',
) {
  const id = crypto.randomUUID();
  await fixturesDb!.gymMembership.create({
    data: { id, gymId, userId, status, joinedAt: status === 'ACTIVE' ? new Date() : null },
  });
  for (const role of roles) {
    await fixturesDb!.gymMembershipRole.create({ data: { gymId, membershipId: id, role } });
  }
  return id;
}

/** A user with a 2FA-enrolled session (privileged roles require 2FA, TD-029). */
async function staff(gymId: string, roles: GymRole[], status: MembershipStatus = 'ACTIVE') {
  const user = await createUser();
  const membershipId = await addMembership(gymId, user.id, roles, status);
  return { ...user, membershipId, token: await enrolledSession(user.id) };
}

const list = (gymId: string, token: string) =>
  app.inject({ method: 'GET', url: `/v1/gyms/${gymId}/memberships`, headers: webHeaders(token) });
const detail = (gymId: string, membershipId: string, token: string) =>
  app.inject({
    method: 'GET',
    url: `/v1/gyms/${gymId}/memberships/${membershipId}`,
    headers: webHeaders(token),
  });

/** Two gyms with distinct people and roles. */
async function twoGyms() {
  const gymA = await createGym();
  const gymB = await createGym();
  const ownerA = await staff(gymA, ['OWNER']);
  const adminB = await staff(gymB, ['ADMIN']);
  const memberA = await createUser();
  const memberAMembership = await addMembership(gymA, memberA.id, ['MEMBER']);
  const trainerB = await createUser();
  const trainerBMembership = await addMembership(gymB, trainerB.id, ['TRAINER']);
  return { gymA, gymB, ownerA, adminB, memberAMembership, trainerBMembership };
}

describe('T1: another gym in the path', () => {
  it('returns 403 for both list and detail, in both directions', async () => {
    const { gymA, gymB, ownerA, adminB, trainerBMembership, memberAMembership } = await twoGyms();
    expect((await list(gymB, ownerA.token)).statusCode).toBe(403);
    expect((await detail(gymB, trainerBMembership, ownerA.token)).statusCode).toBe(403);
    expect((await list(gymA, adminB.token)).statusCode).toBe(403);
    expect((await detail(gymA, memberAMembership, adminB.token)).statusCode).toBe(403);
    // Own gym still works for both.
    expect((await list(gymA, ownerA.token)).statusCode).toBe(200);
    expect((await list(gymB, adminB.token)).statusCode).toBe(200);
  });

  it('a non-existent gym is indistinguishable from a foreign gym (403)', async () => {
    const { ownerA } = await twoGyms();
    const res = await list(crypto.randomUUID(), ownerA.token);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
});

describe("T2: own gym path with another gym's membership ID", () => {
  it('returns 404, exactly like a non-existent ID', async () => {
    const { gymA, gymB, ownerA, adminB, trainerBMembership, memberAMembership } = await twoGyms();
    const foreign = await detail(gymA, trainerBMembership, ownerA.token);
    const missing = await detail(gymA, crypto.randomUUID(), ownerA.token);
    expect(foreign.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe(missing.json().error.code);
    expect(foreign.json().error.message).toBe(missing.json().error.message);
    expect((await detail(gymB, memberAMembership, adminB.token)).statusCode).toBe(404);
    // Own membership is found.
    const own = await detail(gymA, memberAMembership, ownerA.token);
    expect(own.statusCode).toBe(200);
    expect(own.json().membership.id).toBe(memberAMembership);
  });

  it('rejects a malformed membership ID with 400', async () => {
    const { gymA, ownerA } = await twoGyms();
    expect((await detail(gymA, 'not-a-uuid', ownerA.token)).statusCode).toBe(400);
  });
});

describe("T4: list endpoints contain no other gym's rows", () => {
  it('each gym lists exactly its own memberships', async () => {
    const { gymA, gymB, ownerA, adminB, memberAMembership, trainerBMembership } = await twoGyms();
    const a = (await list(gymA, ownerA.token)).json().memberships as { id: string }[];
    const b = (await list(gymB, adminB.token)).json().memberships as { id: string }[];
    expect(a.map((m) => m.id).sort()).toEqual([ownerA.membershipId, memberAMembership].sort());
    expect(b.map((m) => m.id).sort()).toEqual([adminB.membershipId, trainerBMembership].sort());
  });
});

describe('T5: membership not ACTIVE', () => {
  for (const status of ['DISABLED', 'INVITED'] as const) {
    it(`an Owner whose membership is ${status} gets 403`, async () => {
      const gym = await createGym();
      const owner = await staff(gym, ['OWNER'], status);
      const res = await list(gym, owner.token);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });
  }

  it('access ends as soon as the membership is disabled', async () => {
    const gym = await createGym();
    const owner = await staff(gym, ['OWNER']);
    expect((await list(gym, owner.token)).statusCode).toBe(200);
    await fixturesDb!.gymMembership.update({
      where: { id: owner.membershipId },
      data: { status: 'DISABLED' },
    });
    expect((await list(gym, owner.token)).statusCode).toBe(403);
  });
});

describe('T6: gym not ACTIVE', () => {
  for (const status of ['PENDING', 'SUSPENDED', 'ARCHIVED'] as const) {
    it(`an Owner of a ${status} gym gets 403`, async () => {
      const gym = await createGym(status);
      const owner = await staff(gym, ['OWNER']);
      expect((await list(gym, owner.token)).statusCode).toBe(403);
    });
  }

  it('suspending one gym does not affect another gym', async () => {
    const { gymA, gymB, ownerA, adminB } = await twoGyms();
    await fixturesDb!.gym.update({ where: { id: gymA }, data: { status: 'SUSPENDED' } });
    expect((await list(gymA, ownerA.token)).statusCode).toBe(403);
    expect((await list(gymB, adminB.token)).statusCode).toBe(200);
  });
});

describe('response field allow-list', () => {
  it('exposes only id, status, roles, joinedAt and createdAt', async () => {
    const { gymA, ownerA, memberAMembership } = await twoGyms();
    const listRes = await list(gymA, ownerA.token);
    const detailRes = await detail(gymA, memberAMembership, ownerA.token);
    const rows = [...listRes.json().memberships, detailRes.json().membership];
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(['createdAt', 'id', 'joinedAt', 'roles', 'status']);
    }
    expect(detailRes.json().membership).toMatchObject({ status: 'ACTIVE', roles: ['MEMBER'] });
    for (const body of [listRes.body, detailRes.body]) {
      expect(body).not.toContain(ownerA.id); // no user IDs
      expect(body).not.toContain(ownerA.email);
      expect(body).not.toMatch(/userId|user_id|email|password|session|token|twoFactor|account/i);
    }
  });
});

describe('memberships.read permission', () => {
  for (const role of ['RECEPTIONIST', 'TRAINER', 'MEMBER'] as const) {
    it(`${role} is denied (403)`, async () => {
      const gym = await createGym();
      const user = await staff(gym, [role]);
      const res = await list(gym, user.token);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
      expect((await detail(gym, user.membershipId, user.token)).statusCode).toBe(403);
    });
  }

  for (const role of ['OWNER', 'ADMIN'] as const) {
    it(`${role} is allowed (web cookie and mobile bearer)`, async () => {
      const gym = await createGym();
      const user = await staff(gym, [role]);
      expect((await list(gym, user.token)).statusCode).toBe(200);
      const mobile = await app.inject({
        method: 'GET',
        url: `/v1/gyms/${gym}/memberships`,
        headers: mobileHeaders(user.token),
      });
      expect(mobile.statusCode).toBe(200);
    });
  }

  it('unauthenticated requests get 401', async () => {
    const gym = await createGym();
    const res = await app.inject({ method: 'GET', url: `/v1/gyms/${gym}/memberships` });
    expect(res.statusCode).toBe(401);
  });
});

describe('one user in two gyms with different roles (Phase 2 criterion)', () => {
  it("each gym context grants only that gym's permissions", async () => {
    const gymA = await createGym();
    const gymB = await createGym();
    const user = await createUser();
    await addMembership(gymA, user.id, ['ADMIN']);
    await addMembership(gymB, user.id, ['TRAINER']);
    const token = await enrolledSession(user.id);
    expect((await list(gymA, token)).statusCode).toBe(200); // Admin in A
    expect((await list(gymB, token)).statusCode).toBe(403); // only Trainer in B
    const a = (await list(gymA, token)).json().memberships as { roles: string[] }[];
    expect(a.map((m) => m.roles)).toEqual([['ADMIN']]);
  });
});

describe('two-factor requirement with real memberships (TD-029)', () => {
  for (const role of ['OWNER', 'ADMIN', 'RECEPTIONIST'] as const) {
    it(`an active ${role} without 2FA is limited to enrolment, everywhere`, async () => {
      const gym = await createGym();
      const user = await createUser();
      await addMembership(gym, user.id, [role]);
      const { token } = await signIn(app, user.email); // real sign-in, no 2FA yet
      const gymRes = await list(gym, token);
      expect(gymRes.statusCode).toBe(403);
      expect(gymRes.json()).toMatchObject({ error: { code: 'TWO_FACTOR_ENROLMENT_REQUIRED' } });
      const account = await app.inject({
        method: 'GET',
        url: '/v1/auth/list-sessions',
        headers: webHeaders(token),
      });
      expect(account.json()).toMatchObject({ error: { code: 'TWO_FACTOR_ENROLMENT_REQUIRED' } });
    });
  }

  it('a privileged role in another gym still forces enrolment (account-wide)', async () => {
    const [gymA, gymB] = [await createGym(), await createGym()];
    const user = await createUser();
    await addMembership(gymA, user.id, ['MEMBER']);
    await addMembership(gymB, user.id, ['OWNER']);
    const { token } = await signIn(app, user.email);
    const res = await app.inject({
      method: 'GET',
      url: '/v1/auth/list-sessions',
      headers: webHeaders(token),
    });
    expect(res.json()).toMatchObject({ error: { code: 'TWO_FACTOR_ENROLMENT_REQUIRED' } });
  });

  for (const [label, gymStatus, membershipStatus] of [
    ['a disabled Owner membership', 'ACTIVE', 'DISABLED'],
    ['an invited Admin membership', 'ACTIVE', 'INVITED'],
    ['Owner of a suspended gym', 'SUSPENDED', 'ACTIVE'],
  ] as const) {
    it(`${label} does not force enrolment (and grants nothing)`, async () => {
      const gym = await createGym(gymStatus);
      const user = await createUser();
      await addMembership(
        gym,
        user.id,
        [label.includes('Admin') ? 'ADMIN' : 'OWNER'],
        membershipStatus,
      );
      const { token } = await signIn(app, user.email);
      const account = await app.inject({
        method: 'GET',
        url: '/v1/auth/list-sessions',
        headers: webHeaders(token),
      });
      expect(account.statusCode).toBe(200);
      const gymRes = await list(gym, token);
      expect(gymRes.statusCode).toBe(403);
      expect(gymRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });
  }

  it('Trainer and Member are not forced to enrol', async () => {
    const gym = await createGym();
    const user = await createUser();
    await addMembership(gym, user.id, ['TRAINER', 'MEMBER']);
    const { token } = await signIn(app, user.email);
    const res = await app.inject({
      method: 'GET',
      url: '/v1/auth/list-sessions',
      headers: webHeaders(token),
    });
    expect(res.statusCode).toBe(200);
  });
});

const me = (gymId: string, token: string, extra: Record<string, unknown> = {}) =>
  app.inject({
    method: 'GET',
    url: `/v1/gyms/${gymId}/memberships/me`,
    headers: webHeaders(token),
    ...extra,
  });

describe('GET /memberships/me (memberships.read.self, scoped access M4)', () => {
  for (const role of ['OWNER', 'ADMIN', 'RECEPTIONIST', 'TRAINER', 'MEMBER'] as const) {
    it(`${role}: returns exactly the caller's own membership`, async () => {
      const gym = await createGym();
      const user = await staff(gym, [role]);
      await staff(gym, ['MEMBER']); // someone else in the same gym
      const res = await me(gym, user.token);
      expect(res.statusCode).toBe(200);
      const { membership } = res.json() as { membership: Record<string, unknown> };
      expect(membership).toMatchObject({ id: user.membershipId, status: 'ACTIVE', roles: [role] });
      expect(Object.keys(membership).sort()).toEqual([
        'createdAt',
        'id',
        'joinedAt',
        'roles',
        'status',
      ]);
      expect(res.body).not.toContain(user.id);
    });
  }

  it('an Owner gets self scope here, not the gym-wide list', async () => {
    const { gymA, ownerA, memberAMembership } = await twoGyms();
    const res = await me(gymA, ownerA.token);
    expect(res.statusCode).toBe(200);
    expect(res.json().membership.id).toBe(ownerA.membershipId);
    expect(res.body).not.toContain(memberAMembership);
  });

  it('one user in two gyms: each gym returns only that gym’s membership', async () => {
    const gymA = await createGym();
    const gymB = await createGym();
    const user = await createUser();
    const inA = await addMembership(gymA, user.id, ['MEMBER']);
    const inB = await addMembership(gymB, user.id, ['TRAINER']);
    const token = await enrolledSession(user.id);
    expect((await me(gymA, token)).json().membership).toMatchObject({ id: inA, roles: ['MEMBER'] });
    expect((await me(gymB, token)).json().membership).toMatchObject({
      id: inB,
      roles: ['TRAINER'],
    });
  });

  it('T1: a gym the caller does not belong to returns 403 (and a non-existent gym too)', async () => {
    const { gymB, ownerA } = await twoGyms();
    for (const gym of [gymB, crypto.randomUUID()]) {
      const res = await me(gym, ownerA.token);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }
  });

  it('cannot be pointed at another user: query, body and headers are ignored', async () => {
    const gym = await createGym();
    const caller = await staff(gym, ['MEMBER']);
    const victim = await staff(gym, ['OWNER']);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/gyms/${gym}/memberships/me?userId=${victim.id}&membershipId=${victim.membershipId}`,
      headers: {
        ...webHeaders(caller.token),
        'x-user-id': victim.id,
        'x-gym-id': crypto.randomUUID(),
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().membership.id).toBe(caller.membershipId);
    expect(res.body).not.toContain(victim.membershipId);
  });

  it('a Member cannot read others through the list or detail routes (403)', async () => {
    const gym = await createGym();
    const member = await staff(gym, ['MEMBER']);
    const owner = await staff(gym, ['OWNER']);
    expect((await list(gym, member.token)).statusCode).toBe(403);
    expect((await detail(gym, owner.membershipId, member.token)).statusCode).toBe(403);
  });

  for (const status of ['INVITED', 'DISABLED'] as const) {
    it(`T5: ${status} membership → 403 (visibility deferred by decision)`, async () => {
      const gym = await createGym();
      const user = await staff(gym, ['MEMBER'], status);
      expect((await me(gym, user.token)).statusCode).toBe(403);
    });
  }

  for (const status of ['PENDING', 'SUSPENDED', 'ARCHIVED'] as const) {
    it(`T6: gym ${status} → 403`, async () => {
      const gym = await createGym(status);
      const user = await staff(gym, ['MEMBER']);
      expect((await me(gym, user.token)).statusCode).toBe(403);
    });
  }

  it('an ACTIVE membership without roles → 403 (fails closed)', async () => {
    const gym = await createGym();
    const user = await staff(gym, []);
    expect((await me(gym, user.token)).statusCode).toBe(403);
  });

  it('works with the mobile bearer token; unauthenticated → 401; malformed gym ID → 400', async () => {
    const gym = await createGym();
    const user = await staff(gym, ['MEMBER']);
    const mobile = await app.inject({
      method: 'GET',
      url: `/v1/gyms/${gym}/memberships/me`,
      headers: mobileHeaders(user.token),
    });
    expect(mobile.statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: `/v1/gyms/${gym}/memberships/me` })).statusCode,
    ).toBe(401);
    expect((await me('not-a-uuid', user.token)).statusCode).toBe(400);
  });

  it('upper-case gym ID in the path resolves to the same gym', async () => {
    const gym = await createGym();
    const user = await staff(gym, ['MEMBER']);
    const res = await me(gym.toUpperCase(), user.token);
    expect(res.statusCode).toBe(200);
    expect(res.json().membership.id).toBe(user.membershipId);
  });

  it('is classified as a gym-access route', () => {
    expect(app.routeAccess).toContainEqual({
      method: 'GET',
      url: '/v1/gyms/:gymId/memberships/me',
      access: 'gym-access',
    });
    expect(app.routeAccess).toContainEqual({
      method: 'GET',
      url: '/v1/gyms/:gymId/memberships',
      access: 'gym-access',
    });
  });
});

describe('database errors are not converted into answers', () => {
  it('a failing membership lookup returns 500, not 200/401/403', async () => {
    const gym = await createGym();
    const owner = await staff(gym, ['OWNER']);
    // A real resolver whose database connection is unusable (closed port).
    const broken: DatabaseClient = createPrismaClient({
      connectionString: 'postgresql://gym_app:wrong@127.0.0.1:1/none',
    });
    await app.close();
    app = await makeAuthApp(SECRET, { membershipResolver: createDbMembershipResolver(broken) });
    try {
      const res = await list(gym, owner.token);
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toMatch(/127\.0\.0\.1|wrong|postgresql:/); // no internals leaked
    } finally {
      await broken.$disconnect();
    }
  });
});
