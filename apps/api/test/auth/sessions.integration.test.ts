import { createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app';
import { hashSessionToken } from '../../src/modules/auth/hashed-session-adapter';
import {
  adminDb,
  createUser,
  db,
  hasTestDatabase,
  makeAuthApp,
  mobileHeaders,
  PASSWORD,
  post,
  resetAuthTables,
  SECRET,
  signIn,
  webHeaders,
  whoAmI,
} from './helpers';

/** Signs a value exactly like Better Auth signs session cookies (verified by a test below). */
const sign = async (value: string, secret = SECRET) =>
  `${value}.${createHmac('sha256', secret).update(value).digest('base64')}`;
const rawPart = (signed: string) => signed.slice(0, signed.lastIndexOf('.'));

describe.skipIf(!hasTestDatabase)('sessions (TD-024 option B, production-style config)', () => {
  let app: App;
  beforeEach(async () => {
    await resetAuthTables();
    app = await makeAuthApp();
  });
  afterEach(async () => app.close());
  afterAll(async () => {
    await db?.$disconnect();
    await adminDb?.$disconnect();
  });

  it('issues a secure, host-only, HttpOnly cookie and the same signed token for mobile', async () => {
    const user = await createUser();
    const res = await signIn(app, user.email);
    expect(res.status).toBe(200);
    expect(res.token).toMatch(/^[A-Za-z0-9]{32}\.[A-Za-z0-9+/]{43}=$/);
    const cookie = res.setCookie
      .split('\n')
      .find((c) => c.startsWith('__Secure-gym.session_token='))!;
    expect(cookie).toMatch(/; HttpOnly/i);
    expect(cookie).toMatch(/; Secure/i);
    expect(cookie).toMatch(/; SameSite=Lax/i);
    expect(cookie).not.toMatch(/; Domain=/i);
    expect(await whoAmI(app, webHeaders(res.token))).toBe(user.email);
    expect(await whoAmI(app, mobileHeaders(res.token))).toBe(user.email);
  });

  it('S7: the database stores only a hash, never the client token', async () => {
    const user = await createUser();
    const { token } = await signIn(app, user.email);
    const rows = await db!.session.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token).toBe(hashSessionToken(rawPart(token)));
    expect(token).not.toContain(rows[0]!.token);
    expect(rows[0]!.token).not.toContain(rawPart(token));
  });

  it('the database refuses to store a raw (unhashed) token', async () => {
    const user = await createUser();
    await expect(
      db!.session.create({
        data: {
          id: crypto.randomUUID(),
          userId: user.id,
          token: 'a'.repeat(32),
          expiresAt: new Date(Date.now() + 60_000),
        },
      }),
    ).rejects.toThrow(/sessions_token_is_hash/);
  });

  it('the signing helper reproduces a genuine token (so the forgery tests below are meaningful)', async () => {
    const user = await createUser();
    const { token } = await signIn(app, user.email);
    expect(await sign(rawPart(token))).toBe(token);
  });

  it('S1: unsigned values are rejected (stored hash and raw token, cookie and bearer)', async () => {
    const user = await createUser();
    const { token } = await signIn(app, user.email);
    const stored = (await db!.session.findFirst({ where: { userId: user.id } }))!.token;
    for (const value of [stored, rawPart(token)]) {
      expect(await whoAmI(app, webHeaders(value))).toBeNull();
      expect(await whoAmI(app, mobileHeaders(value))).toBeNull();
    }
  });

  it('a stored hash is never accepted, even when signed with the real secret', async () => {
    const user = await createUser();
    await signIn(app, user.email);
    const stored = (await db!.session.findFirst({ where: { userId: user.id } }))!.token;
    const forged = await sign(stored);
    expect(await whoAmI(app, webHeaders(forged))).toBeNull();
    expect(await whoAmI(app, mobileHeaders(forged))).toBeNull();
  });

  it('S2: a signature made with another secret is rejected (web and mobile)', async () => {
    const user = await createUser();
    const { token } = await signIn(app, user.email);
    const forged = await sign(rawPart(token), 'another-secret-0123456789-abcdefghijklmnop');
    expect(await whoAmI(app, webHeaders(forged))).toBeNull();
    expect(await whoAmI(app, mobileHeaders(forged))).toBeNull();
  });

  it('S3: sign-out invalidates the session immediately (web and mobile)', async () => {
    const user = await createUser();
    const web = await signIn(app, user.email);
    const mobile = await signIn(app, user.email);
    expect((await post(app, '/v1/auth/sign-out', webHeaders(web.token))).statusCode).toBe(200);
    expect((await post(app, '/v1/auth/sign-out', mobileHeaders(mobile.token))).statusCode).toBe(
      200,
    );
    expect(await whoAmI(app, webHeaders(web.token))).toBeNull();
    expect(await whoAmI(app, mobileHeaders(mobile.token))).toBeNull();
    expect(await db!.session.count({ where: { userId: user.id } })).toBe(0);
  });

  it('S4: expired sessions are rejected and cleaned up; deleted sessions are rejected', async () => {
    const user = await createUser();
    const expired = await signIn(app, user.email);
    const row = (await db!.session.findFirst({ where: { userId: user.id } }))!;
    await db!.session.update({
      where: { id: row.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await whoAmI(app, webHeaders(expired.token))).toBeNull();
    expect(await db!.session.findUnique({ where: { id: row.id } })).toBeNull();

    const deleted = await signIn(app, user.email);
    await db!.session.deleteMany({ where: { userId: user.id } });
    expect(await whoAmI(app, mobileHeaders(deleted.token))).toBeNull();
  });

  it('S5: rotating the secret invalidates every existing session', async () => {
    const user = await createUser();
    const before = await signIn(app, user.email);
    await app.close();
    app = await makeAuthApp('rotated-secret-0123456789-abcdefghijklmnopqrs');
    expect(await whoAmI(app, webHeaders(before.token))).toBeNull();
    expect(await whoAmI(app, mobileHeaders(before.token))).toBeNull();
    const after = await signIn(app, user.email);
    expect(await whoAmI(app, webHeaders(after.token))).toBe(user.email);
  });

  it('sliding refresh extends the expiry of an active session', async () => {
    const user = await createUser();
    const { token } = await signIn(app, user.email);
    const row = (await db!.session.findFirst({ where: { userId: user.id } }))!;
    await db!.session.update({
      where: { id: row.id },
      data: { expiresAt: new Date(Date.now() + 3_600_000) },
    });
    expect(await whoAmI(app, webHeaders(token))).toBe(user.email);
    const refreshed = (await db!.session.findUnique({ where: { id: row.id } }))!;
    expect(refreshed.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3_600_000);
    expect(refreshed.token).toBe(row.token);
  });

  it('changing the password revokes the other sessions and keeps a working session', async () => {
    const user = await createUser();
    const current = await signIn(app, user.email);
    const other = await signIn(app, user.email);
    const res = await post(app, '/v1/auth/change-password', webHeaders(current.token), {
      currentPassword: PASSWORD,
      newPassword: 'a completely new passphrase',
      revokeOtherSessions: true,
    });
    expect(res.statusCode).toBe(200);
    expect(await whoAmI(app, mobileHeaders(other.token))).toBeNull();
    const newToken = String(res.headers['set-auth-token'] ?? '');
    expect(await whoAmI(app, mobileHeaders(newToken))).toBe(user.email);
  });

  describe('list-sessions response allow-list (TD-024 follow-up, I-2b)', () => {
    const ALLOWED = [
      'createdAt',
      'current',
      'expiresAt',
      'id',
      'ipAddress',
      'updatedAt',
      'userAgent',
    ];

    it('returns only allow-listed fields: no token, no stored hash, no user ID', async () => {
      const user = await createUser();
      const web = await signIn(app, user.email);
      const mobile = await signIn(app, user.email); // a second session of the same user
      const res = await app.inject({
        method: 'GET',
        url: '/v1/auth/list-sessions',
        headers: webHeaders(web.token),
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      const listed = res.json() as Record<string, unknown>[];
      expect(listed).toHaveLength(2);
      for (const item of listed) expect(Object.keys(item).sort()).toEqual(ALLOWED);

      // Nothing token-like reaches the client: neither raw tokens nor stored hashes.
      const rows = await db!.session.findMany({ where: { userId: user.id } });
      expect(rows).toHaveLength(2);
      expect(res.body).not.toContain('sha256:');
      for (const row of rows) expect(res.body).not.toContain(row.token);
      for (const credentials of [web, mobile]) {
        expect(res.body).not.toContain(rawPart(credentials.token));
      }
      expect(res.body).not.toContain(user.id);
    });

    it('marks exactly the calling session as current', async () => {
      const user = await createUser();
      const first = await signIn(app, user.email);
      const second = await signIn(app, user.email);
      for (const caller of [first, second]) {
        const res = await app.inject({
          method: 'GET',
          url: '/v1/auth/list-sessions',
          headers: mobileHeaders(caller.token),
        });
        expect(res.statusCode).toBe(200);
        const listed = res.json() as { id: string; current: boolean }[];
        const own = await db!.session.findFirst({
          where: { token: hashSessionToken(rawPart(caller.token)) },
          select: { id: true },
        });
        expect(listed.filter((s) => s.current).map((s) => s.id)).toEqual([own!.id]);
      }
    });

    it('lists only the caller’s own sessions', async () => {
      const user = await createUser();
      const other = await createUser();
      const mine = await signIn(app, user.email);
      await signIn(app, other.email);
      const res = await app.inject({
        method: 'GET',
        url: '/v1/auth/list-sessions',
        headers: webHeaders(mine.token),
      });
      const otherRows = await db!.session.findMany({ where: { userId: other.id } });
      const ids = (res.json() as { id: string }[]).map((s) => s.id);
      expect(ids).toHaveLength(1);
      for (const row of otherRows) expect(ids).not.toContain(row.id);
    });

    it('unauthenticated requests are refused and carry no session data', async () => {
      const res = await app.inject({ method: 'GET', url: '/v1/auth/list-sessions' });
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('sha256:');
    });
  });

  describe('replacement session endpoints', () => {
    it('the built-in revoke endpoints are disabled', async () => {
      const user = await createUser();
      const { token } = await signIn(app, user.email);
      for (const path of ['/revoke-session', '/revoke-other-sessions', '/revoke-sessions']) {
        expect(
          (await post(app, `/v1/auth${path}`, webHeaders(token), { token: 'x' })).statusCode,
        ).toBe(404);
      }
    });

    it('revokes an own session by ID, immediately', async () => {
      const user = await createUser();
      const current = await signIn(app, user.email);
      const other = await signIn(app, user.email);
      const otherRow = (
        await db!.session.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } })
      )[0]!;
      const res = await post(app, '/v1/auth/sessions/revoke', webHeaders(current.token), {
        sessionId: otherRow.id,
      });
      expect(res.json()).toEqual({ revoked: true });
      expect(await whoAmI(app, mobileHeaders(other.token))).toBeNull();
      expect(await whoAmI(app, webHeaders(current.token))).toBe(user.email);
    });

    it("S6: a user cannot revoke another user's session (by ID, raw token or stored hash)", async () => {
      const victim = await createUser();
      const attacker = await createUser();
      const v = await signIn(app, victim.email);
      const a = await signIn(app, attacker.email);
      const victimRow = (await db!.session.findFirst({ where: { userId: victim.id } }))!;
      const res = await post(app, '/v1/auth/sessions/revoke', webHeaders(a.token), {
        sessionId: victimRow.id,
      });
      expect(res.json()).toEqual({ revoked: false });
      for (const token of [rawPart(v.token), victimRow.token]) {
        await post(app, '/v1/auth/revoke-session', webHeaders(a.token), { token });
      }
      expect(await whoAmI(app, webHeaders(v.token))).toBe(victim.email);
    });

    it('sign out other devices keeps the current session', async () => {
      const user = await createUser();
      const current = await signIn(app, user.email);
      const others = [await signIn(app, user.email), await signIn(app, user.email)];
      const bystander = await createUser();
      const b = await signIn(app, bystander.email);
      const res = await post(app, '/v1/auth/sessions/revoke-others', mobileHeaders(current.token));
      expect(res.json()).toEqual({ revoked: 2 });
      expect(await whoAmI(app, mobileHeaders(current.token))).toBe(user.email);
      for (const o of others) expect(await whoAmI(app, webHeaders(o.token))).toBeNull();
      expect(await whoAmI(app, webHeaders(b.token))).toBe(bystander.email);
    });

    it('requires authentication and a valid session ID', async () => {
      expect(
        (await post(app, '/v1/auth/sessions/revoke', {}, { sessionId: crypto.randomUUID() }))
          .statusCode,
      ).toBe(401);
      expect((await post(app, '/v1/auth/sessions/revoke-others', {})).statusCode).toBe(401);
      const user = await createUser();
      const { token } = await signIn(app, user.email);
      expect(
        (await post(app, '/v1/auth/sessions/revoke', webHeaders(token), { sessionId: 'nope' }))
          .statusCode,
      ).toBe(400);
    });
  });
});
