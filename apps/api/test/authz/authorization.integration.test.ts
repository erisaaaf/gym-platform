import { createHmac, randomBytes } from 'node:crypto';
import { GYM_PERMISSIONS, isScopedPermission, type GymRole } from '@gym/permissions';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app';
import { GymRouteGuardError, markGuard, UnclassifiedRouteError } from '../../src/lib/route-access';
import { hashSessionToken } from '../../src/modules/auth/hashed-session-adapter';
import {
  ScopedPermissionGuardError,
  type MembershipResolver,
} from '../../src/modules/authz/authorization';
import {
  adminDb,
  createUser,
  DASHBOARD_ORIGIN,
  db,
  hasTestDatabase,
  makeAuthApp,
  mobileHeaders,
  PASSWORD,
  PLATFORM_ORIGIN,
  post,
  resetAuthTables,
  SECRET,
  signIn,
  webHeaders,
} from '../auth/helpers';

const GYM_A = '11111111-1111-4111-8111-111111111111';
const GYM_B = '22222222-2222-4222-8222-222222222222';

/**
 * Stand-in for the membership lookup the tenancy tables will provide. It is the ONLY source
 * of gym roles; the tests prove nothing the client sends can add roles.
 * LIMITATION: it cannot prove the future database lookup honours membership/gym status.
 */
class FakeMemberships implements MembershipResolver {
  private readonly rows = new Map<string, readonly GymRole[]>();
  calls: { userId: string; gymId: string }[] = [];
  set(userId: string, gymId: string, roles: readonly GymRole[]) {
    this.rows.set(`${userId}:${gymId}`, roles);
  }
  async activeGymRoles(userId: string, gymId: string) {
    this.calls.push({ userId, gymId });
    return this.rows.get(`${userId}:${gymId}`) ?? null;
  }
  async activeRolesInAnyGym(userId: string) {
    return [...this.rows.entries()]
      .filter(([key]) => key.startsWith(`${userId}:`))
      .flatMap(([, roles]) => roles);
  }
}

/** Demonstration routes registered only in tests, guarded exactly like real ones will be. */
function addDemoRoutes(app: App) {
  const authz = app.authorization!;
  app.get(
    '/v1/gyms/:gymId/demo/members',
    { preHandler: authz.requireGymPermission('members.read') },
    async (req) => ({ ok: true, gymId: req.principal!.gym!.gymId }),
  );
  app.post(
    '/v1/gyms/:gymId/demo/payments/reverse',
    { preHandler: authz.requireGymPermission('payments.reverse') },
    async () => ({ ok: true }),
  );
  app.get(
    '/v1/demo/no-gym-param',
    { preHandler: authz.requireGymPermission('members.read') },
    async () => ({ ok: true }),
  );
  app.get(
    '/v1/platform/demo/gyms',
    { preHandler: authz.requirePlatformPermission('platform.gyms.read') },
    async () => ({ ok: true }),
  );
}

/**
 * Test shortcut: creates a session row for a user marked as 2FA-enrolled, without driving
 * the TOTP flow (the auth suite covers that). The row holds the hash and the returned value
 * is signed with the server secret, in the same format as a real sign-in.
 */
async function enrolledSession(userId: string) {
  await db!.user.update({ where: { id: userId }, data: { twoFactorEnabled: true } });
  const raw = randomBytes(24).toString('base64url').slice(0, 32);
  await db!.session.create({
    data: {
      id: crypto.randomUUID(),
      userId,
      token: hashSessionToken(raw),
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });
  return `${raw}.${createHmac('sha256', SECRET).update(raw).digest('base64')}`;
}

describe.skipIf(!hasTestDatabase)('authorization (TD-009) through the API', () => {
  let app: App;
  let memberships: FakeMemberships;
  beforeEach(async () => {
    await resetAuthTables();
    memberships = new FakeMemberships();
    app = await makeAuthApp(undefined, { membershipResolver: memberships });
    addDemoRoutes(app);
  });
  afterEach(async () => app.close());
  afterAll(async () => {
    await db?.$disconnect();
    await adminDb?.$disconnect();
  });

  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, headers });

  describe('unauthenticated requests', () => {
    it('are rejected with 401 before any membership lookup', async () => {
      expect((await get(`/v1/gyms/${GYM_A}/demo/members`)).statusCode).toBe(401);
      expect((await get('/v1/platform/demo/gyms')).statusCode).toBe(401);
      expect((await get('/v1/platform/me/permissions')).statusCode).toBe(401);
      expect(memberships.calls).toHaveLength(0);
    });

    it('a forged or unsigned token is unauthenticated', async () => {
      const res = await get(`/v1/gyms/${GYM_A}/demo/members`, mobileHeaders('forged.token'));
      expect(res.statusCode).toBe(401);
    });
  });

  describe('gym-level authorization', () => {
    it('allows a role that holds the permission, in its own gym (web and mobile)', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_A, ['RECEPTIONIST']);
      const token = await enrolledSession(user.id);
      const res = await get(`/v1/gyms/${GYM_A}/demo/members`, webHeaders(token));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, gymId: GYM_A });
      expect((await get(`/v1/gyms/${GYM_A}/demo/members`, mobileHeaders(token))).statusCode).toBe(
        200,
      );
    });

    it('denies a role that lacks the permission (403, generic message)', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_A, ['RECEPTIONIST']);
      const token = await enrolledSession(user.id);
      const res = await post(app, `/v1/gyms/${GYM_A}/demo/payments/reverse`, webHeaders(token));
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
      expect(res.body).not.toContain('payments.reverse');
    });

    it('denies a member of another gym (no membership in the requested gym)', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_B, ['OWNER']);
      const token = await enrolledSession(user.id);
      expect((await get(`/v1/gyms/${GYM_A}/demo/members`, webHeaders(token))).statusCode).toBe(403);
      expect((await get(`/v1/gyms/${GYM_B}/demo/members`, webHeaders(token))).statusCode).toBe(200);
    });

    it('denies a signed-in user with no membership at all', async () => {
      const user = await createUser();
      const { token } = await signIn(app, user.email);
      expect((await get(`/v1/gyms/${GYM_A}/demo/members`, webHeaders(token))).statusCode).toBe(403);
    });

    it('rejects missing or invalid gym context with 400', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_A, ['OWNER']);
      const token = await enrolledSession(user.id);
      for (const bad of ['not-a-uuid', '1', `${GYM_A}x`, '%27%20OR%201=1']) {
        const res = await get(`/v1/gyms/${bad}/demo/members`, webHeaders(token));
        expect(res.statusCode, bad).toBe(400);
        expect(res.json()).toMatchObject({ error: { code: 'INVALID_GYM_CONTEXT' } });
      }
      expect((await get('/v1/demo/no-gym-param', webHeaders(token))).statusCode).toBe(400);
    });

    it('ignores gym IDs and roles supplied in headers or query', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_B, ['OWNER']);
      const token = await enrolledSession(user.id);
      const res = await get(`/v1/gyms/${GYM_A}/demo/members?gymId=${GYM_B}&role=OWNER`, {
        ...webHeaders(token),
        'x-gym-id': GYM_B,
        'x-role': 'OWNER',
      });
      expect(res.statusCode).toBe(403);
      expect(memberships.calls.at(-1)).toEqual({ userId: user.id, gymId: GYM_A });
    });

    it('treats an upper-case UUID as the same gym', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_A, ['ADMIN']);
      const token = await enrolledSession(user.id);
      const res = await get(`/v1/gyms/${GYM_A.toUpperCase()}/demo/members`, webHeaders(token));
      expect(res.statusCode).toBe(200);
    });

    it('unknown role strings from the membership source grant nothing', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_A, ['SUPER_ADMIN', 'ROOT'] as unknown as GymRole[]);
      const { token } = await signIn(app, user.email);
      expect((await get(`/v1/gyms/${GYM_A}/demo/members`, webHeaders(token))).statusCode).toBe(403);
    });
  });

  describe('H1: two-factor for privileged gym roles (TD-029)', () => {
    for (const role of ['OWNER', 'ADMIN', 'RECEPTIONIST'] as const) {
      it(`${role} without 2FA is limited to enrolment, in the gym and account-wide`, async () => {
        const user = await createUser();
        memberships.set(user.id, GYM_A, [role]);
        const { token, status } = await signIn(app, user.email);
        expect(status).toBe(200); // sign-in itself is allowed (enrolment needs a session)

        const gymRes = await get(`/v1/gyms/${GYM_A}/demo/members`, webHeaders(token));
        expect(gymRes.statusCode).toBe(403);
        expect(gymRes.json()).toMatchObject({ error: { code: 'TWO_FACTOR_ENROLMENT_REQUIRED' } });

        const account = await get('/v1/auth/list-sessions', webHeaders(token));
        expect(account.statusCode).toBe(403);
        const revoke = await post(app, '/v1/auth/sessions/revoke-others', webHeaders(token));
        expect(revoke.statusCode).toBe(403);

        // Enrolment endpoints stay reachable.
        const enable = await post(app, '/v1/auth/two-factor/enable', webHeaders(token), {
          password: PASSWORD,
        });
        expect(enable.statusCode).toBe(200);
      });
    }

    it('a privileged role in ANY gym requires 2FA everywhere (account-wide)', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_A, ['MEMBER']);
      memberships.set(user.id, GYM_B, ['OWNER']);
      const { token } = await signIn(app, user.email);
      const res = await get('/v1/auth/list-sessions', webHeaders(token));
      expect(res.json()).toMatchObject({ error: { code: 'TWO_FACTOR_ENROLMENT_REQUIRED' } });
    });

    it('Trainer and Member are not forced to enrol', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_A, ['TRAINER', 'MEMBER']);
      const { token } = await signIn(app, user.email);
      expect((await get('/v1/auth/list-sessions', webHeaders(token))).statusCode).toBe(200);
      // They still lack broad permissions: a normal 403, not an enrolment demand.
      const res = await get(`/v1/gyms/${GYM_A}/demo/members`, webHeaders(token));
      expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });

    it('the gym guard re-checks 2FA with THIS gym roles even if the account-wide lookup misses it', async () => {
      const user = await createUser();
      const inconsistent: MembershipResolver = {
        activeGymRoles: async () => ['OWNER'],
        activeRolesInAnyGym: async () => [], // simulated bug in the account-wide lookup
      };
      await app.close();
      app = await makeAuthApp(undefined, { membershipResolver: inconsistent });
      addDemoRoutes(app);
      const { token } = await signIn(app, user.email);
      const res = await get(`/v1/gyms/${GYM_A}/demo/members`, webHeaders(token));
      expect(res.json()).toMatchObject({ error: { code: 'TWO_FACTOR_ENROLMENT_REQUIRED' } });
    });

    it('an enrolled Owner gets access', async () => {
      const user = await createUser();
      memberships.set(user.id, GYM_A, ['OWNER']);
      const token = await enrolledSession(user.id);
      expect((await get(`/v1/gyms/${GYM_A}/demo/members`, webHeaders(token))).statusCode).toBe(200);
    });
  });

  describe('M4: scoped permissions cannot authorize a route by themselves', () => {
    it('every scoped permission is refused when building a guard', () => {
      const scoped = GYM_PERMISSIONS.filter(isScopedPermission);
      expect(scoped.length).toBeGreaterThan(0);
      for (const permission of scoped) {
        expect(() => app.authorization!.requireGymPermission(permission), permission).toThrow(
          ScopedPermissionGuardError,
        );
      }
    });

    it('unscoped permissions are accepted', () => {
      for (const permission of GYM_PERMISSIONS.filter((p) => !isScopedPermission(p))) {
        expect(() => app.authorization!.requireGymPermission(permission)).not.toThrow();
      }
    });
  });

  describe('platform versus gym level', () => {
    it('an enrolled Super Admin passes platform checks but gets no gym access', async () => {
      const admin = await createUser({ platformAdmin: true });
      const token = await enrolledSession(admin.id);
      expect((await get('/v1/platform/demo/gyms', webHeaders(token, 'platform'))).statusCode).toBe(
        200,
      );
      const me = await get('/v1/platform/me/permissions', webHeaders(token, 'platform'));
      expect(me.json()).toEqual({
        platform: [
          'platform.gyms.change_status',
          'platform.gyms.create',
          'platform.gyms.read',
          'platform.gyms.update',
        ],
        gym: null,
      });
      expect((await get(`/v1/gyms/${GYM_A}/demo/members`, webHeaders(token))).statusCode).toBe(403);
    });

    it('a Super Admin without 2FA is stopped by the enrolment requirement', async () => {
      const admin = await createUser({ platformAdmin: true });
      const { token } = await signIn(app, admin.email, { surface: 'platform' });
      const res = await get('/v1/platform/demo/gyms', webHeaders(token, 'platform'));
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'TWO_FACTOR_ENROLMENT_REQUIRED' } });
    });

    it('an app-surface session cannot be used for platform routes', async () => {
      const admin = await createUser({ platformAdmin: true });
      const token = await enrolledSession(admin.id);
      expect((await get('/v1/platform/demo/gyms', mobileHeaders(token))).statusCode).toBe(401);
      expect(
        (await get('/v1/platform/demo/gyms', { cookie: webHeaders(token).cookie })).statusCode,
      ).toBe(401);
    });
  });

  describe('M5: platform sign-in is limited to Super Admins, without revealing who is one', () => {
    const attempt = (email: string, password: string) =>
      post(
        app,
        '/v1/platform/auth/sign-in/email',
        { origin: PLATFORM_ORIGIN },
        { email, password },
      );

    it('a non-admin with the correct password gets exactly the unknown-account response', async () => {
      const member = await createUser();
      memberships.set(member.id, GYM_A, ['OWNER']); // even a gym Owner is not a platform user
      const correct = await attempt(member.email, PASSWORD);
      const unknown = await attempt('nobody-here@gym.test', PASSWORD);
      const wrong = await attempt(member.email, 'wrong password!!');
      for (const res of [correct, unknown, wrong]) {
        expect(res.statusCode).toBe(401);
        expect(res.headers['set-cookie']).toBeUndefined();
      }
      expect(correct.body).toBe(unknown.body);
      expect(correct.body).toBe(wrong.body);
      expect(await db!.session.count({ where: { userId: member.id } })).toBe(0);
    });

    it('a Super Admin with a wrong password gets the same response too', async () => {
      const admin = await createUser({ platformAdmin: true });
      const wrong = await attempt(admin.email, 'wrong password!!');
      const unknown = await attempt('nobody-here@gym.test', 'wrong password!!');
      expect(wrong.statusCode).toBe(401);
      expect(wrong.body).toBe(unknown.body);
    });

    it('a Super Admin with the correct password can sign in (email case-insensitive)', async () => {
      const admin = await createUser({ platformAdmin: true });
      const res = await attempt(admin.email.toUpperCase(), PASSWORD);
      expect(res.statusCode).toBe(200);
      expect(String(res.headers['set-cookie'])).toContain('__Secure-gym_platform.session_token=');
    });

    it('the same user can still sign in on the app surface', async () => {
      const member = await createUser();
      expect((await signIn(app, member.email)).status).toBe(200);
    });

    it('non-admin attempts are still rate limited', async () => {
      const member = await createUser();
      const ip = '203.0.113.77';
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/platform/auth/sign-in/email',
          remoteAddress: ip,
          headers: { origin: PLATFORM_ORIGIN, 'content-type': 'application/json' },
          payload: { email: member.email, password: PASSWORD },
        });
        statuses.push(res.statusCode);
      }
      expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    });
  });

  describe('M1: every /v1 route is guarded or deliberately public', () => {
    it('every registered /v1 route has a classification, and public ones are only auth endpoints', async () => {
      await app.ready();
      const v1 = app.routeAccess.filter((r) => r.url.startsWith('/v1'));
      expect(v1.length).toBeGreaterThan(20);
      for (const route of v1.filter((r) => r.access === 'public')) {
        expect(route.url, `${route.method} ${route.url}`).toMatch(/^\/v1\/(platform\/)?auth\//);
      }
      const guarded = v1.filter((r) => r.access !== 'public').map((r) => `${r.method} ${r.url}`);
      expect(guarded).toEqual(
        expect.arrayContaining([
          'POST /v1/auth/sessions/revoke',
          'POST /v1/auth/sessions/revoke-others',
          'POST /v1/platform/auth/sessions/revoke',
          'POST /v1/platform/auth/sessions/revoke-others',
          'GET /v1/platform/me/permissions',
        ]),
      );
    });

    it('registering an unguarded /v1 route fails at startup', async () => {
      const fresh = await makeAuthApp();
      try {
        expect(() => fresh.get('/v1/things/oops', async () => ({ leaked: true }))).toThrow(
          UnclassifiedRouteError,
        );
        expect(() =>
          fresh.get('/v1/oops', { preHandler: async () => {} }, async () => ({ leaked: true })),
        ).toThrow(UnclassifiedRouteError); // an unmarked preHandler is not a guard
        expect(() => fresh.get('/anything-else', async () => ({}))).toThrow(UnclassifiedRouteError);
      } finally {
        await fresh.close();
      }
    });

    it('a public route must give a reason and cannot also be guarded', async () => {
      const fresh = await makeAuthApp();
      try {
        expect(() =>
          fresh.get('/v1/public-thing', { config: { access: 'public' } }, async () => ({})),
        ).toThrow(/must state a reason/);
        expect(() =>
          fresh.get(
            '/v1/things/:thingId/both',
            {
              config: { access: 'public', reason: 'contradictory on purpose' },
              preHandler: fresh.authorization!.requireGymPermission('members.read'),
            },
            async () => ({}),
          ),
        ).toThrow(/both guarded and declared public/);
      } finally {
        await fresh.close();
      }
    });
  });

  describe('3a: gym routes require a gym-permission guard', () => {
    const withFresh = async (fn: (fresh: App) => void) => {
      const fresh = await makeAuthApp();
      try {
        fn(fresh);
      } finally {
        await fresh.close();
      }
    };
    const handler = async () => ({ leaked: true });
    /** A guard marked as session-only: exactly what the classification check inspects. */
    const sessionOnly = markGuard('session', async () => {});

    it('L-3a-3: a guard marker cannot be copied to another function or registered twice', async () => {
      const realGymGuard = app.authorization!.requireGymPermission('memberships.read');
      const copy = Object.assign(async () => {}, realGymGuard);
      for (const symbol of Object.getOwnPropertySymbols(realGymGuard)) {
        Object.defineProperty(copy, symbol, { value: 'gym-permission' });
      }
      await withFresh((fresh) => {
        expect(() => fresh.get('/v1/gyms/:gymId/copied', { preHandler: copy }, handler)).toThrow(
          GymRouteGuardError,
        );
      });
      expect(() => markGuard('gym-permission', realGymGuard)).toThrow(/already registered/);
    });

    it('a session-only guard on a gym route fails at registration', async () => {
      await withFresh((fresh) => {
        for (const url of [
          '/v1/gyms/:gymId/members',
          '/v1/gyms',
          '/v1/gyms/list',
          '/v1/gyms/:gymId',
        ]) {
          expect(() => fresh.get(url, { preHandler: sessionOnly }, handler), url).toThrow(
            GymRouteGuardError,
          );
        }
      });
    });

    it('a platform-permission guard is not enough on a gym route either', async () => {
      await withFresh((fresh) => {
        const platform = fresh.authorization!.requirePlatformPermission('platform.gyms.read');
        expect(() =>
          fresh.get('/v1/gyms/:gymId/members', { preHandler: platform }, handler),
        ).toThrow(GymRouteGuardError);
      });
    });

    it('gym routes cannot be declared public', async () => {
      await withFresh((fresh) => {
        expect(() =>
          fresh.get(
            '/v1/gyms/:gymId/branding',
            { config: { access: 'public', reason: 'looks harmless but is not allowed' } },
            handler,
          ),
        ).toThrow(/gym routes cannot be declared public/);
      });
    });

    it('cannot be bypassed with case, duplicate slashes, :gymId elsewhere, or other methods', async () => {
      await withFresh((fresh) => {
        const variants = [
          '/V1/GYMS/:gymId/members',
          '/v1//gyms/:gymId/members',
          '/v1/Gyms/:gymId',
          '/v1/reports/:gymId/summary',
          '/v1/reports/:gymId',
          '/v1/reports/:gymId(^[0-9a-f-]+$)',
        ];
        for (const url of variants) {
          expect(() => fresh.get(url, { preHandler: sessionOnly }, handler), url).toThrow(
            GymRouteGuardError,
          );
        }
        expect(() =>
          fresh.route({
            method: ['POST', 'DELETE'],
            url: '/v1/gyms/:gymId/x',
            preHandler: [sessionOnly],
            handler,
          }),
        ).toThrow(GymRouteGuardError);
        expect(() => fresh.all('/v1/gyms/:gymId/y', { preHandler: sessionOnly }, handler)).toThrow(
          GymRouteGuardError,
        );
      });
    });

    it('cannot be bypassed through a plugin registered with a /v1/gyms prefix', async () => {
      const fresh = await makeAuthApp();
      try {
        // The full prefixed URL is checked; registration fails while the plugin loads.
        await expect(
          (async () => {
            await fresh.register(
              async (scoped) => {
                scoped.get('/:gymId/members', { preHandler: sessionOnly }, handler);
              },
              { prefix: '/v1/gyms' },
            );
            await fresh.ready();
          })(),
        ).rejects.toThrow(GymRouteGuardError);
      } finally {
        await fresh.close().catch(() => {});
      }
    });

    it('refuses patterns that could match gym URLs without naming them', async () => {
      await withFresh((fresh) => {
        const gymGuard = fresh.authorization!.requireGymPermission('members.read');
        for (const url of ['/v1/:resource/:id', '/v1/:resource', '/v1/*', '/v1/things/*']) {
          expect(() => fresh.get(url, { preHandler: sessionOnly }, handler), url).toThrow(
            GymRouteGuardError,
          );
        }
        // Even with a gym guard, a parameter as the first segment after /v1 is refused.
        expect(() => fresh.get('/v1/:resource/:gymId', { preHandler: gymGuard }, handler)).toThrow(
          GymRouteGuardError,
        );
        expect(() =>
          fresh.get(
            '/v1/*',
            { config: { access: 'public', reason: 'catch-all that would cover gyms' } },
            handler,
          ),
        ).toThrow(GymRouteGuardError);
      });
    });

    it('accepts a gym route with a gym-permission guard, also among several preHandlers', async () => {
      await withFresh((fresh) => {
        const gymGuard = fresh.authorization!.requireGymPermission('members.read');
        const extra = async () => {};
        expect(() =>
          fresh.get('/v1/gyms/:gymId/ok', { preHandler: gymGuard }, handler),
        ).not.toThrow();
        expect(() =>
          fresh.get('/v1/gyms/:gymId/ok2', { preHandler: [extra, gymGuard] }, handler),
        ).not.toThrow();
      });
    });

    describe('H-3a-1: root-level patterns cannot cover gym URLs', () => {
      const GYM_URL = `/v1/gyms/${GYM_A}/members`;
      /** App WITHOUT auth routes, so exact exceptions can be registered without duplicates. */
      const bare = () =>
        buildApp({ logger: false, corsOrigins: [] }, { checkDatabase: async () => {} });
      const bypassPatterns: [string, Record<string, unknown>][] = [
        ['/*', { config: { access: 'public', reason: 'root catch-all, must be refused' } }],
        ['/*', { preHandler: sessionOnly }],
        ['/v1*', { preHandler: sessionOnly }],
        ['/:version/gyms/:gymId/members', { preHandler: sessionOnly }],
        ['/:version/*', { preHandler: sessionOnly }],
      ];

      for (const [url, options] of bypassPatterns) {
        it(`refuses ${url} (${Object.keys(options).join(',')}) and the gym URL stays unserved`, async () => {
          const fresh = await bare();
          try {
            expect(() => fresh.get(url, options as never, handler)).toThrow(GymRouteGuardError);
            const res = await fresh.inject({ method: 'GET', url: GYM_URL });
            expect(res.statusCode).toBe(404);
            expect(res.body).not.toContain('leaked');
          } finally {
            await fresh.close();
          }
        });
      }

      it('refuses equivalent variants (other methods, regex first segment, upper case)', async () => {
        const fresh = await bare();
        try {
          for (const url of ['/V1*', '/:v(^v1$)/gyms/:gymId', '/:a/:b/:c', '/*/gyms', '/v*']) {
            expect(() => fresh.get(url, { preHandler: sessionOnly }, handler), url).toThrow(
              GymRouteGuardError,
            );
          }
          expect(() => fresh.all('/*', { preHandler: sessionOnly }, handler)).toThrow(
            GymRouteGuardError,
          );
          expect(() =>
            fresh.route({
              method: ['GET', 'POST'],
              url: '/:version/*',
              preHandler: sessionOnly,
              handler,
            }),
          ).toThrow(GymRouteGuardError);
          const res = await fresh.inject({ method: 'GET', url: GYM_URL });
          expect(res.statusCode).toBe(404);
        } finally {
          await fresh.close();
        }
      });

      it('allows exactly the permitted wildcard exceptions, and nothing near them', async () => {
        const fresh = await bare();
        try {
          const reason = {
            config: { access: 'public' as const, reason: 'exact permitted catch-all' },
          };
          expect(() => fresh.all('/v1/auth/*', reason, handler)).not.toThrow();
          expect(() => fresh.all('/v1/platform/auth/*', reason, handler)).not.toThrow();
          for (const url of [
            '/v1/auth/x/*',
            '/v1/auth*',
            '/v1/AUTH/*',
            '/v1/platform/*',
            '/v1/auth/*/x',
          ]) {
            expect(() => fresh.all(url, reason, handler), url).toThrow(GymRouteGuardError);
          }
          // `*` is allowed only as OPTIONS (the CORS preflight), never for other methods.
          expect(() => fresh.get('*', reason, handler)).toThrow(GymRouteGuardError);
          // The permitted catch-alls do not serve gym URLs.
          expect((await fresh.inject({ method: 'GET', url: GYM_URL })).statusCode).toBe(404);
        } finally {
          await fresh.close();
        }
      });

      it('the real app registers exactly the expected exceptions and infrastructure routes', async () => {
        await app.ready();
        const wildcard = app.routeAccess.filter((r) => r.url.includes('*'));
        expect(wildcard).toHaveLength(3);
        expect(wildcard.every((r) => r.access === 'public')).toBe(true);
        expect(wildcard.some((r) => r.method === 'OPTIONS' && r.url === '*')).toBe(true);
        expect(wildcard.some((r) => r.url === '/v1/auth/*')).toBe(true);
        expect(wildcard.some((r) => r.url === '/v1/platform/auth/*')).toBe(true);
        for (const infra of [
          'GET /health',
          'HEAD /health',
          'GET /health/ready',
          'HEAD /health/ready',
        ]) {
          expect(
            app.routeAccess.some((r) => `${r.method} ${r.url}` === infra && r.access === 'public'),
            infra,
          ).toBe(true);
        }
        // A CORS preflight still works.
        const pre = await app.inject({
          method: 'OPTIONS',
          url: '/v1/auth/get-session',
          headers: { origin: DASHBOARD_ORIGIN, 'access-control-request-method': 'GET' },
        });
        expect(pre.statusCode).toBe(204);
      });
    });

    describe('M-3a-2: :gymId inside a combined parameter segment', () => {
      it('requires a gym-permission guard for /v1/reports/:from-:gymId', async () => {
        await withFresh((fresh) => {
          expect(() =>
            fresh.get('/v1/reports/:from-:gymId', { preHandler: sessionOnly }, handler),
          ).toThrow(GymRouteGuardError);
          expect(() =>
            fresh.get('/v1/reports/:from.:gymId', { preHandler: sessionOnly }, handler),
          ).toThrow(GymRouteGuardError);
          const gymGuard = fresh.authorization!.requireGymPermission('members.read');
          expect(() =>
            fresh.get('/v1/reports/:from-:gymId', { preHandler: gymGuard }, handler),
          ).not.toThrow();
        });
      });

      it('does not treat unrelated names such as :gymIdentifier as :gymId', async () => {
        await withFresh((fresh) => {
          expect(() =>
            fresh.get('/v1/things/:gymIdentifier', { preHandler: sessionOnly }, handler),
          ).not.toThrow();
          expect(() =>
            fresh.get('/v1/other-things/:gymId_x', { preHandler: sessionOnly }, handler),
          ).not.toThrow();
        });
      });
    });

    it('existing route classifications are unchanged', async () => {
      await app.ready();
      const v1 = app.routeAccess.filter((r) => r.url.startsWith('/v1'));
      const sessionRoutes = v1
        .filter((r) => r.access === 'session')
        .map((r) => `${r.method} ${r.url}`);
      expect(sessionRoutes.sort()).toEqual(
        [
          'POST /v1/auth/sessions/revoke',
          'POST /v1/auth/sessions/revoke-others',
          'POST /v1/platform/auth/sessions/revoke',
          'POST /v1/platform/auth/sessions/revoke-others',
          'GET /v1/platform/me/permissions',
          'HEAD /v1/platform/me/permissions',
        ].sort(),
      );
      expect(v1.some((r) => r.url === '/v1/auth/*' && r.access === 'public')).toBe(true);
      expect(v1.some((r) => r.url === '/v1/platform/auth/*' && r.access === 'public')).toBe(true);
    });
  });

  it('guards refuse unknown permissions at startup, not at request time', () => {
    expect(() => app.authorization!.requireGymPermission('members.delete' as never)).toThrow(
      /Unknown gym permission/,
    );
    expect(() => app.authorization!.requirePlatformPermission('members.read' as never)).toThrow(
      /Unknown platform permission/,
    );
  });
});
