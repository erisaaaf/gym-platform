// End-to-end check of TD-026 through the REAL proxies: the built API (`dist/server.js`) and
// both Next.js apps (`next start`), production mode, talking to the test database.
//
// Prerequisites: `pnpm build` with API_URL=http://localhost:4000, test database migrated,
// TEST_APP_DATABASE_URL / TEST_DATABASE_URL set. Run: pnpm --filter @gym/api test:e2e
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { adminDb, createUser, db, PASSWORD, resetAuthTables } from '../test/auth/helpers';

const API = 'http://localhost:4000';
const DASHBOARD = 'http://localhost:3100';
const PLATFORM = 'http://localhost:3101';
const repo = resolve(import.meta.dirname, '../../..');
const children: ChildProcess[] = [];
const results: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) => results.push({ name, ok, detail });

function start(name: string, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
  child.on('exit', (code) => {
    if (code && code !== 0) console.error(`[${name}] exited with ${code}\n${output.slice(-2000)}`);
  });
  children.push(child);
}

async function waitFor(url: string) {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${url}`);
}

const cookieFrom = (res: Response, name: string) => {
  const header = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return header ? { header, pair: header.split(';')[0]! } : undefined;
};
const session = async (url: string, cookie: string) => {
  const res = await fetch(url, { headers: { cookie } });
  const text = await res.text();
  return {
    status: res.status,
    email:
      res.ok && text && text !== 'null'
        ? ((JSON.parse(text) as { user?: { email?: string } }).user?.email ?? null)
        : null,
  };
};

const resetRateLimits = () => adminDb!.$executeRawUnsafe('TRUNCATE rate_limits');

async function main() {
  await resetAuthTables();
  // A Super Admin (not yet 2FA-enrolled): only Super Admins can sign in on the platform
  // surface (review fix M5); sign-in and get-session stay reachable before enrolment.
  const user = await createUser({ platformAdmin: true });

  start('api', 'node', ['dist/server.js'], resolve(repo, 'apps/api'), {
    NODE_ENV: 'production',
    PORT: '4000',
    HOST: '127.0.0.1',
    LOG_LEVEL: 'warn',
    DATABASE_URL: process.env.TEST_APP_DATABASE_URL,
    API_PUBLIC_URL: API,
    BETTER_AUTH_SECRET: randomBytes(32).toString('base64url'),
    APP_TRUSTED_ORIGINS: DASHBOARD,
    PLATFORM_TRUSTED_ORIGINS: PLATFORM,
    CORS_ORIGINS: '',
    TRUSTED_PROXIES: '127.0.0.1,::1',
  });
  // Started with `node` directly (no shell) so that killing the child stops the server.
  const nextBin = (app: string) => resolve(repo, `apps/${app}/node_modules/next/dist/bin/next`);
  start(
    'dashboard',
    'node',
    [nextBin('dashboard'), 'start', '--port', '3100'],
    resolve(repo, 'apps/dashboard'),
    { API_URL: API },
  );
  start(
    'platform',
    'node',
    [nextBin('platform'), 'start', '--port', '3101'],
    resolve(repo, 'apps/platform'),
    { API_URL: API },
  );
  await Promise.all([waitFor(`${API}/health`), waitFor(DASHBOARD), waitFor(PLATFORM)]);

  // 1. Sign in through the dashboard proxy.
  const signIn = await fetch(`${DASHBOARD}/api/v1/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: DASHBOARD },
    body: JSON.stringify({ email: user.email, password: PASSWORD }),
  });
  const dash = cookieFrom(signIn, '__Secure-gym.session_token');
  check('dashboard proxy: sign-in succeeds', signIn.status === 200, `status ${signIn.status}`);
  check(
    'dashboard cookie: HttpOnly, Secure, SameSite=Lax, no Domain (host-only)',
    Boolean(
      dash &&
      /HttpOnly/i.test(dash.header) &&
      /Secure/i.test(dash.header) &&
      /SameSite=Lax/i.test(dash.header) &&
      !/Domain=/i.test(dash.header),
    ),
    dash?.header.replace(/=[^;]+/, '=<redacted>'),
  );
  check(
    'dashboard proxy: session works',
    (await session(`${DASHBOARD}/api/v1/auth/get-session`, dash!.pair)).email === user.email,
  );

  // 2. Isolation between the two web apps.
  check(
    'platform proxy ignores the dashboard cookie',
    (await session(`${PLATFORM}/api/v1/platform/auth/get-session`, dash!.pair)).email === null,
  );
  check(
    'dashboard proxy does not expose the Super Admin API',
    (await session(`${DASHBOARD}/api/v1/platform/auth/get-session`, dash!.pair)).status === 404,
  );
  check(
    'platform proxy does not expose the dashboard API',
    (await session(`${PLATFORM}/api/v1/auth/get-session`, dash!.pair)).status === 404,
  );

  const platSignIn = await fetch(`${PLATFORM}/api/v1/platform/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PLATFORM },
    body: JSON.stringify({ email: user.email, password: PASSWORD }),
  });
  const plat = cookieFrom(platSignIn, '__Secure-gym_platform.session_token');
  check(
    'platform proxy: sign-in sets its own cookie name',
    platSignIn.status === 200 && Boolean(plat),
  );
  check(
    'dashboard proxy ignores the platform cookie (cookies shared across localhost ports)',
    (await session(`${DASHBOARD}/api/v1/auth/get-session`, plat!.pair)).email === null,
  );
  check(
    'with both cookies present, each app sees only its own session',
    (await session(`${PLATFORM}/api/v1/platform/auth/get-session`, `${dash!.pair}; ${plat!.pair}`))
      .email === user.email,
  );

  // 2b. M5: an ordinary account cannot sign in on the Super Admin surface, and the answer is
  // indistinguishable from an unknown account.
  const member = await createUser();
  const platAttempt = (email: string) =>
    fetch(`${PLATFORM}/api/v1/platform/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: PLATFORM },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
  const memberRes = await platAttempt(member.email);
  const unknownRes = await platAttempt('nobody-at-all@gym.test');
  const memberBody = await memberRes.text();
  const unknownBody = await unknownRes.text();
  check(
    'platform proxy: non-admin sign-in refused like an unknown account',
    memberRes.status === 401 &&
      unknownRes.status === 401 &&
      memberBody === unknownBody &&
      memberRes.headers.getSetCookie().length === 0,
    `status ${memberRes.status}/${unknownRes.status}`,
  );
  await resetRateLimits();

  // 3. CSRF through the proxy.
  const csrf = await fetch(`${DASHBOARD}/api/v1/auth/sign-out`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://evil.example',
      cookie: dash!.pair,
    },
    body: '{}',
  });
  check(
    'cross-site sign-out through the proxy is rejected',
    csrf.status === 403,
    `status ${csrf.status}`,
  );
  const crossApp = await fetch(`${PLATFORM}/api/v1/platform/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: DASHBOARD },
    body: JSON.stringify({ email: user.email, password: PASSWORD }),
  });
  check(
    'the dashboard origin cannot sign in to the Super Admin surface',
    crossApp.status === 403,
    `status ${crossApp.status}`,
  );

  // 4. Client IP forwarding: what the API recorded for the session created via the proxy.
  const row = await db!.session.findFirst({
    where: { userId: user.id },
    orderBy: { createdAt: 'asc' },
  });
  check(
    'API records the client IP forwarded by the proxy',
    row?.ipAddress === '127.0.0.1' ||
      row?.ipAddress === '::1' ||
      row?.ipAddress === '::ffff:127.0.0.1',
    `ipAddress=${row?.ipAddress}`,
  );

  // 4b. Does Next.js forward the X-Forwarded-For chain? Locally the real client and the proxy
  // are both 127.0.0.1 (trusted), so a client-supplied hop becomes visible. In production
  // the client address is not trusted, so Fastify picks the real client (right-most
  // untrusted hop); a forged left-most value is ignored (covered by API tests).
  await resetRateLimits();
  const probe = await fetch(`${DASHBOARD}/api/v1/auth/sign-in/email`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: DASHBOARD,
      'x-forwarded-for': '203.0.113.9',
    },
    body: JSON.stringify({ email: user.email, password: PASSWORD }),
  });
  const probeRow = await db!.session.findFirst({
    where: { userId: user.id },
    orderBy: { createdAt: 'desc' },
  });
  check(
    'Next.js forwards the X-Forwarded-For chain to the API',
    probe.status === 200 && probeRow?.ipAddress === '203.0.113.9',
    `ipAddress=${probeRow?.ipAddress}`,
  );
  await resetRateLimits();

  // 5. Rate limiting through the proxy.
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    const res = await fetch(`${DASHBOARD}/api/v1/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: DASHBOARD },
      body: JSON.stringify({ email: user.email, password: 'wrong password!!' }),
    });
    statuses.push(res.status);
  }
  check(
    'rate limit applies through the proxy (5 attempts, then 429)',
    statuses.slice(0, 5).every((s) => s === 401) && statuses[5] === 429,
    statuses.join(','),
  );
}

main()
  .catch((error: unknown) =>
    check('e2e run', false, error instanceof Error ? error.message : String(error)),
  )
  .finally(async () => {
    for (const child of children) child.kill();
    await db?.$disconnect();
    await adminDb?.$disconnect();
    for (const r of results)
      console.warn(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  [${r.detail}]` : ''}`);
    const failed = results.filter((r) => !r.ok).length;
    console.warn(`${results.length - failed}/${results.length} passed`);
    process.exit(failed === 0 ? 0 : 1);
  });
