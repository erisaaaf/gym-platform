import type { DatabaseClient } from '@gym/db';
import { createPrismaClient } from '@gym/db/client';
import { buildApp, type App } from '../../src/app';
import { setupAuth } from '../../src/modules/auth';
import type { MembershipResolver } from '../../src/modules/authz/authorization';
import { createPasswordHasher, HashLimiter } from '../../src/modules/auth/password';

export const API_URL = 'https://api.gym.test';
export const DASHBOARD_ORIGIN = 'https://dashboard.gym.test';
export const PLATFORM_ORIGIN = 'https://platform.gym.test';
export const SECRET = 'test-secret-0123456789-abcdefghijklmnopqrstuvwxyz';
export const PASSWORD = 'correct horse battery staple';
/** The Next.js proxies in tests connect from this address (trusted proxy). */
export const PROXY_IP = '10.9.0.1';

export const APP_COOKIE = '__Secure-gym.session_token';
export const PLATFORM_COOKIE = '__Secure-gym_platform.session_token';

const appUrl = process.env.TEST_APP_DATABASE_URL;
const migratorUrl = process.env.TEST_DATABASE_URL;
export const hasTestDatabase = Boolean(appUrl && migratorUrl);

/** Runtime role (gym_app), exactly like production. */
export const db: DatabaseClient | undefined = appUrl
  ? createPrismaClient({ connectionString: appUrl })
  : undefined;
/** Migrator role: only for test setup that production does via the seed script. */
export const adminDb: DatabaseClient | undefined = migratorUrl
  ? createPrismaClient({ connectionString: migratorUrl })
  : undefined;
/**
 * TEST-ONLY fixture role (gym_test_fixtures): writes tenancy fixtures (gyms, memberships, roles)
 * through test-only policies that exist only in gym_platform_test. Never used for assertions:
 * those always go through the runtime role or the API.
 */
const fixturesUrl = process.env.TEST_FIXTURES_DATABASE_URL;
export const fixturesDb: DatabaseClient | undefined = fixturesUrl
  ? createPrismaClient({ connectionString: fixturesUrl })
  : undefined;

export const hasher = createPasswordHasher(new HashLimiter(8, 256));

export async function makeAuthApp(
  secret = SECRET,
  extra: { membershipResolver?: MembershipResolver } = {},
): Promise<App> {
  const auth = setupAuth({
    db: db!,
    secret,
    baseURL: API_URL,
    appTrustedOrigins: [DASHBOARD_ORIGIN],
    platformTrustedOrigins: [PLATFORM_ORIGIN],
    secureCookies: true,
    passwordHasher: hasher,
  });
  return buildApp(
    { logger: false, corsOrigins: [DASHBOARD_ORIGIN, PLATFORM_ORIGIN], trustProxy: [PROXY_IP] },
    { checkDatabase: async () => {}, auth, ...extra },
  );
}

export async function resetAuthTables() {
  // audit_log is append-only (unconditional triggers, no test exception) and references gyms, so
  // gyms can no longer be TRUNCATEd (TRUNCATE ... CASCADE would reach audit_log). Tenancy rows are
  // removed with DELETE through the test-only fixture role; audit rows are never deleted. Tests
  // identify their own audit events by request ID / fresh test users.
  if (fixturesDb) {
    await fixturesDb.$executeRawUnsafe('DELETE FROM gym_membership_roles');
    await fixturesDb.$executeRawUnsafe('DELETE FROM gym_memberships');
    await fixturesDb.$executeRawUnsafe('DELETE FROM gyms');
  }
  await adminDb!.$executeRawUnsafe(
    'TRUNCATE platform_admins, two_factors, sessions, accounts, verifications, rate_limits, users CASCADE',
  );
}

let counter = 0;
export async function createUser(options: { platformAdmin?: boolean } = {}) {
  counter += 1;
  const email = `user${counter}-${Date.now()}@gym.test`;
  const id = crypto.randomUUID();
  await db!.user.create({ data: { id, email, name: email, emailVerified: true } });
  await db!.account.create({
    data: {
      id: crypto.randomUUID(),
      userId: id,
      accountId: id,
      providerId: 'credential',
      password: await hasher.hash(PASSWORD),
    },
  });
  if (options.platformAdmin) await adminDb!.platformAdmin.create({ data: { userId: id } });
  return { id, email };
}

let ipCounter = 0;
/** A fresh client IP per call so per-IP rate limits never interfere between tests. */
export const freshIp = () => {
  ipCounter += 1;
  return `198.51.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};

export interface Credentials {
  /** Signed token as the browser holds it in the cookie and the mobile app holds it. */
  token: string;
  setCookie: string;
  status: number;
  body: Record<string, unknown> | null;
}

type Surface = 'app' | 'platform';
const base = (surface: Surface) => (surface === 'app' ? '/v1/auth' : '/v1/platform/auth');
const origin = (surface: Surface) => (surface === 'app' ? DASHBOARD_ORIGIN : PLATFORM_ORIGIN);
const cookieName = (surface: Surface) => (surface === 'app' ? APP_COOKIE : PLATFORM_COOKIE);

export async function signIn(
  app: App,
  email: string,
  options: { surface?: Surface; password?: string; ip?: string } = {},
): Promise<Credentials> {
  const surface = options.surface ?? 'app';
  const res = await app.inject({
    method: 'POST',
    url: `${base(surface)}/sign-in/email`,
    remoteAddress: options.ip ?? freshIp(),
    headers: { origin: origin(surface), 'content-type': 'application/json' },
    payload: { email, password: options.password ?? PASSWORD },
  });
  const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).join('\n');
  const match = setCookie.match(new RegExp(`${cookieName(surface).replace(/\./g, '\\.')}=([^;]+)`));
  return {
    token: match ? decodeURIComponent(match[1]!) : '',
    setCookie,
    status: res.statusCode,
    body: res.body ? (JSON.parse(res.body) as Record<string, unknown>) : null,
  };
}

export const webHeaders = (token: string, surface: Surface = 'app') => ({
  cookie: `${cookieName(surface)}=${encodeURIComponent(token)}`,
  origin: origin(surface),
});
export const mobileHeaders = (token: string) => ({ authorization: `Bearer ${token}` });

/** Returns the signed-in user's email, or null when the credentials are not accepted. */
export async function whoAmI(
  app: App,
  headers: Record<string, string>,
  surface: Surface = 'app',
): Promise<string | null> {
  const res = await app.inject({
    method: 'GET',
    url: `${base(surface)}/get-session`,
    headers,
    remoteAddress: freshIp(),
  });
  if (res.statusCode !== 200 || !res.body || res.body === 'null') return null;
  return (JSON.parse(res.body) as { user?: { email?: string } } | null)?.user?.email ?? null;
}

export async function post(
  app: App,
  url: string,
  headers: Record<string, string>,
  payload: object = {},
) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', ...headers },
    payload,
    remoteAddress: freshIp(),
  });
}

/**
 * Test shortcut: marks the user as 2FA-enrolled and creates a session row without driving the
 * TOTP flow (covered by the auth suite). The row holds the hash; the returned value is signed
 * with the server secret, exactly like a real sign-in.
 */
export async function enrolledSession(userId: string) {
  const { createHmac, randomBytes } = await import('node:crypto');
  const { hashSessionToken } = await import('../../src/modules/auth/hashed-session-adapter');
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
