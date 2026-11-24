import { createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app';
import { setupAuth } from '../../src/modules/auth';
import { FORWARDED_AUTH_ROUTES } from '../../src/modules/auth/auth.routes';
import { KNOWN_ADAPTER_METHODS } from '../../src/modules/auth/hashed-session-adapter';
import {
  adminDb,
  API_URL,
  createUser,
  db,
  DASHBOARD_ORIGIN,
  freshIp,
  hasTestDatabase,
  makeAuthApp,
  mobileHeaders,
  PASSWORD,
  PLATFORM_ORIGIN,
  post,
  PROXY_IP,
  resetAuthTables,
  SECRET,
  signIn,
  webHeaders,
  whoAmI,
} from './helpers';

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), as an authenticator app computes it. */
function totp(base32Secret: string, now = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of base32Secret.replace(/=+$/, '').toUpperCase()) {
    bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  }
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0xf;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, '0');
}

describe.skipIf(!hasTestDatabase)('authentication security', () => {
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

  describe('exposed surface (TD-023, TD-027)', () => {
    it('public sign-up is not available', async () => {
      const res = await post(
        app,
        '/v1/auth/sign-up/email',
        { origin: DASHBOARD_ORIGIN },
        {
          email: 'new@gym.test',
          password: PASSWORD,
          name: 'New',
        },
      );
      expect(res.statusCode).toBe(404);
      expect(await db!.user.count()).toBe(0);
    });

    it('only allow-listed Better Auth routes are reachable', async () => {
      const blocked = [
        'sign-in/social',
        'sign-in/magic-link',
        'request-password-reset',
        'delete-user',
        'update-user',
        'organization/create',
        'api-key/create',
        'device/code',
        'admin/list-users',
        'oauth2/authorize',
        'ok',
        'error',
      ];
      for (const path of blocked) {
        const res = await post(app, `/v1/auth/${path}`, { origin: DASHBOARD_ORIGIN });
        expect(res.statusCode, path).toBe(404);
      }
      expect(FORWARDED_AUTH_ROUTES.map((r) => `${r.method} ${r.path}`)).toMatchInlineSnapshot(`
        [
          "POST /sign-in/email",
          "POST /sign-out",
          "GET /get-session",
          "GET /list-sessions",
          "POST /change-password",
          "POST /two-factor/enable",
          "POST /two-factor/disable",
          "POST /two-factor/get-totp-uri",
          "POST /two-factor/verify-totp",
          "POST /two-factor/verify-backup-code",
          "POST /two-factor/generate-backup-codes",
        ]
      `);
    });

    it('wrong password and unknown email give the same 401 response', async () => {
      const user = await createUser();
      const wrong = await signIn(app, user.email, { password: 'not the password!!' });
      const unknown = await signIn(app, 'nobody@gym.test');
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.body).toEqual(unknown.body);
    });
  });

  describe('cookie isolation between web apps (TD-026)', () => {
    it('a dashboard session is not accepted by the Super Admin surface, and vice versa', async () => {
      // A Super Admin: only they can sign in on the platform surface (review fix M5).
      const user = await createUser({ platformAdmin: true });
      const dash = await signIn(app, user.email, { surface: 'app' });
      const plat = await signIn(app, user.email, { surface: 'platform' });
      expect(plat.setCookie).toContain('__Secure-gym_platform.session_token=');
      expect(dash.setCookie).not.toContain('gym_platform');

      // On localhost browsers send both apps' cookies to both ports; each surface must only
      // read its own cookie.
      const both = `${webHeaders(dash.token).cookie}; ${webHeaders(plat.token, 'platform').cookie}`;
      expect(await whoAmI(app, { cookie: webHeaders(dash.token).cookie }, 'platform')).toBeNull();
      expect(
        await whoAmI(app, { cookie: webHeaders(plat.token, 'platform').cookie }, 'app'),
      ).toBeNull();
      expect(await whoAmI(app, { cookie: both }, 'app')).toBe(user.email);
      // The dashboard cookie value renamed to the platform name is still a dashboard session
      // token; the surfaces share one session store, so this is accepted by design. The
      // separation protects against accidental sharing, not against a user's own cookie copy.
    });

    it('the Super Admin surface does not accept mobile bearer tokens', async () => {
      const user = await createUser();
      const mobile = await signIn(app, user.email);
      expect(await whoAmI(app, mobileHeaders(mobile.token), 'app')).toBe(user.email);
      expect(await whoAmI(app, mobileHeaders(mobile.token), 'platform')).toBeNull();
    });

    it('Super Admin sessions are short (12 h)', async () => {
      const user = await createUser({ platformAdmin: true });
      await signIn(app, user.email, { surface: 'platform' });
      const row = (await db!.session.findFirst({ where: { userId: user.id } }))!;
      const hours = (row.expiresAt.getTime() - Date.now()) / 3_600_000;
      expect(hours).toBeGreaterThan(11.9);
      expect(hours).toBeLessThanOrEqual(12);
    });
  });

  describe('CSRF and trusted origins', () => {
    it('rejects cookie-authenticated state changes from an untrusted origin', async () => {
      const user = await createUser();
      const { token } = await signIn(app, user.email);
      const res = await post(app, '/v1/auth/sign-out', {
        cookie: webHeaders(token).cookie,
        origin: 'https://evil.example',
      });
      expect(res.statusCode).toBe(403);
      expect(await whoAmI(app, webHeaders(token))).toBe(user.email);
    });

    it("rejects the other app's origin on each surface", async () => {
      const user = await createUser();
      const res = await post(
        app,
        '/v1/platform/auth/sign-in/email',
        { origin: DASHBOARD_ORIGIN },
        {
          email: user.email,
          password: PASSWORD,
        },
      );
      expect(res.statusCode).toBe(403);
    });

    it('rejects sign-in from an untrusted origin', async () => {
      const user = await createUser();
      const res = await post(
        app,
        '/v1/auth/sign-in/email',
        { origin: 'https://evil.example' },
        {
          email: user.email,
          password: PASSWORD,
        },
      );
      expect(res.statusCode).toBe(403);
    });
  });

  describe('rate limiting (enabled in every environment)', () => {
    it('blocks the 6th sign-in attempt per minute from one IP', async () => {
      const user = await createUser();
      const ip = freshIp();
      const statuses: number[] = [];
      for (let i = 0; i < 7; i++) {
        statuses.push((await signIn(app, user.email, { ip, password: 'wrong password!!' })).status);
      }
      expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
      expect(statuses.slice(5)).toEqual([429, 429]);
      // Even the correct password is refused while limited.
      expect((await signIn(app, user.email, { ip })).status).toBe(429);
      // Another IP is unaffected.
      expect((await signIn(app, user.email)).status).toBe(200);
    });

    it('trusts X-Forwarded-For only from the trusted proxy', async () => {
      const user = await createUser();
      const attempt = (remoteAddress: string, forwardedFor: string) =>
        app.inject({
          method: 'POST',
          url: '/v1/auth/sign-in/email',
          remoteAddress,
          headers: {
            origin: DASHBOARD_ORIGIN,
            'x-forwarded-for': forwardedFor,
            'content-type': 'application/json',
          },
          payload: { email: user.email, password: 'wrong password!!' },
        });

      // An attacker connecting directly cannot rotate X-Forwarded-For to dodge the limit.
      const attacker = freshIp();
      const direct: number[] = [];
      for (let i = 0; i < 6; i++) direct.push((await attempt(attacker, freshIp())).statusCode);
      expect(direct[5]).toBe(429);

      // Behind the trusted proxy, each real client gets its own limit.
      const client = freshIp();
      const proxied: number[] = [];
      for (let i = 0; i < 6; i++) proxied.push((await attempt(PROXY_IP, client)).statusCode);
      expect(proxied[5]).toBe(429);
      expect((await attempt(PROXY_IP, freshIp())).statusCode).toBe(401);
    });

    it('ignores a client-supplied internal client-IP header', async () => {
      const user = await createUser();
      const ip = freshIp();
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/auth/sign-in/email',
          remoteAddress: ip,
          headers: {
            origin: DASHBOARD_ORIGIN,
            'x-gym-client-ip': freshIp(),
            'content-type': 'application/json',
          },
          payload: { email: user.email, password: 'wrong password!!' },
        });
        statuses.push(res.statusCode);
      }
      expect(statuses[5]).toBe(429);
    });
  });

  describe('two-factor enforcement (TD-029)', () => {
    async function enrol(token: string, surface: 'app' | 'platform' = 'platform') {
      const base = surface === 'app' ? '/v1/auth' : '/v1/platform/auth';
      const enable = await post(app, `${base}/two-factor/enable`, webHeaders(token, surface), {
        password: PASSWORD,
      });
      expect(enable.statusCode).toBe(200);
      const { totpURI, backupCodes } = enable.json() as { totpURI: string; backupCodes: string[] };
      const secret = new URL(totpURI).searchParams.get('secret')!;
      const verify = await post(app, `${base}/two-factor/verify-totp`, webHeaders(token, surface), {
        code: totp(secret),
      });
      expect(verify.statusCode).toBe(200);
      // Completing enrolment replaces the session: read the new session cookie.
      const name =
        surface === 'app' ? '__Secure-gym.session_token=' : '__Secure-gym_platform.session_token=';
      const cookie = ([] as string[])
        .concat(verify.headers['set-cookie'] ?? [])
        .find((c) => c.startsWith(name));
      const newToken = cookie
        ? decodeURIComponent(cookie.slice(name.length).split(';')[0]!)
        : token;
      return { secret, backupCodes, token: newToken };
    }

    it('a Super Admin without 2FA is restricted to enrolment', async () => {
      const admin = await createUser({ platformAdmin: true });
      const { token } = await signIn(app, admin.email, { surface: 'platform' });
      expect(await whoAmI(app, webHeaders(token, 'platform'), 'platform')).toBe(admin.email);

      const blocked = [
        app.inject({
          method: 'GET',
          url: '/v1/platform/auth/list-sessions',
          headers: webHeaders(token, 'platform'),
        }),
        post(app, '/v1/platform/auth/sessions/revoke-others', webHeaders(token, 'platform')),
        post(app, '/v1/platform/auth/change-password', webHeaders(token, 'platform'), {
          currentPassword: PASSWORD,
          newPassword: 'another long passphrase',
        }),
      ];
      for (const res of await Promise.all(blocked)) {
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ error: { code: 'TWO_FACTOR_ENROLMENT_REQUIRED' } });
      }
    });

    it('after enrolment the Super Admin has access, and sign-in requires the TOTP code', async () => {
      const admin = await createUser({ platformAdmin: true });
      const first = await signIn(app, admin.email, { surface: 'platform' });
      const enrolled = await enrol(first.token);
      const { secret } = enrolled;
      expect(enrolled.token).not.toBe(first.token);
      expect(await whoAmI(app, webHeaders(first.token, 'platform'), 'platform')).toBeNull();
      const list = await app.inject({
        method: 'GET',
        url: '/v1/platform/auth/list-sessions',
        headers: webHeaders(enrolled.token, 'platform'),
      });
      expect(list.statusCode).toBe(200);
      // I-2b: the platform surface uses the same response allow-list (no stored token hash).
      expect(list.body).not.toContain('sha256:');
      for (const item of list.json() as Record<string, unknown>[]) {
        expect(Object.keys(item).sort()).toEqual([
          'createdAt',
          'current',
          'expiresAt',
          'id',
          'ipAddress',
          'updatedAt',
          'userAgent',
        ]);
      }

      const second = await signIn(app, admin.email, { surface: 'platform' });
      expect(second.body).toMatchObject({ twoFactorRedirect: true });
      expect(second.token).toBe(''); // no session cookie before the second factor
      const challenge = second.setCookie
        .split('\n')
        .map((c) => c.split(';')[0]!)
        .filter((c) => c.includes('two_factor'))
        .join('; ');

      const wrong = await post(
        app,
        '/v1/platform/auth/two-factor/verify-totp',
        { cookie: challenge, origin: PLATFORM_ORIGIN },
        { code: '000000' },
      );
      expect(wrong.statusCode).toBe(401);
      const ok = await post(
        app,
        '/v1/platform/auth/two-factor/verify-totp',
        { cookie: challenge, origin: PLATFORM_ORIGIN },
        {
          // Next 30-second step: the current code was already used during enrolment.
          code: totp(secret, Date.now() + 30_000),
        },
      );
      expect(ok.statusCode).toBe(200);
    });

    it('a normal user (member/trainer) is not forced to enrol', async () => {
      const user = await createUser();
      const { token } = await signIn(app, user.email);
      const res = await app.inject({
        method: 'GET',
        url: '/v1/auth/list-sessions',
        headers: webHeaders(token),
      });
      expect(res.statusCode).toBe(200);
    });

    it('the TOTP secret is not stored in plain text', async () => {
      const admin = await createUser({ platformAdmin: true });
      const { token } = await signIn(app, admin.email, { surface: 'platform' });
      const { secret, backupCodes } = await enrol(token);
      const row = (await db!.twoFactor.findFirst({ where: { userId: admin.id } }))!;
      expect(row.secret).not.toContain(secret);
      expect(backupCodes.length).toBeGreaterThan(0);
      for (const code of backupCodes) expect(row.backupCodes).not.toContain(code);
    });
  });

  describe('database adapter compatibility (TD-024 upgrade guard)', () => {
    it('Better Auth exposes exactly the adapter methods the wrapper was reviewed against', async () => {
      const auth = setupAuth({
        db: db!,
        secret: SECRET,
        baseURL: API_URL,
        appTrustedOrigins: [DASHBOARD_ORIGIN],
        platformTrustedOrigins: [PLATFORM_ORIGIN],
      });
      const context = await auth.auths.app.$context;
      const methods = Object.keys(context.adapter).sort();
      expect(methods).toEqual([...KNOWN_ADAPTER_METHODS].sort());
    });
  });
});
