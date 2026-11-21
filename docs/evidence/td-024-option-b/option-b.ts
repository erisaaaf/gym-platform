import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { bearer, twoFactor } from 'better-auth/plugins';
import { createOTP } from '@better-auth/utils/otp';
import { base32 } from '@better-auth/utils/base32';
import { createHMAC } from '@better-auth/utils/hmac';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';
import { hashedSessionTokens, hashToken } from './hashed-adapter';

const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: 'postgresql://postgres:postgres_local_only@localhost:5440/auth_spike',
  }),
});
const SECRET = 'spike-secret-one-at-least-32-characters-xx';
const MODE = process.argv[2] === 'A' ? 'A' : 'B';
const BASE = 'http://localhost:4100';

const make = (secret: string) => {
  const base = prismaAdapter(prisma, { provider: 'postgresql' });
  return betterAuth({
    secret,
    baseURL: BASE,
    basePath: '/v1/auth',
    telemetry: { enabled: false },
    database: MODE === 'B' ? hashedSessionTokens(base) : base,
    emailAndPassword: { enabled: true },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    plugins: [bearer({ requireSignature: true }), twoFactor()],
    rateLimit: { enabled: false },
    advanced: { useSecureCookies: true, database: { generateId: () => crypto.randomUUID() } },
  });
};
let auth = make(SECRET);

const results: [string, boolean, string?][] = [];
const check = (name: string, ok: boolean, info?: string) => results.push([name, ok, info]);
const call = (
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: object } = {},
) =>
  auth.handler(
    new Request(BASE + '/v1/auth' + path, {
      method: init.method ?? (init.body ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', origin: BASE, ...init.headers },
      body: init.body ? JSON.stringify(init.body) : undefined,
    }),
  );
const COOKIE = '__Secure-better-auth.session_token';
const signIn = async (email: string, password = 'correct horse battery') => {
  const r = await call('/sign-in/email', { body: { email, password } });
  const sc = r.headers.get('set-cookie') ?? '';
  const m = sc.match(new RegExp(COOKIE.replace(/[.]/g, '\\.') + '=([^;]+)'));
  return {
    status: r.status,
    cookie: m ? decodeURIComponent(m[1]!) : '',
    bearer: r.headers.get('set-auth-token') ?? '',
    json: await r.json().catch(() => null),
  };
};
const web = (v: string) => ({ cookie: `${COOKIE}=${encodeURIComponent(v)}` });
const mob = (v: string) => ({ authorization: `Bearer ${v}` });
const me = async (h: Record<string, string>) =>
  (await call('/get-session', { headers: h }).then((r) => r.json()))?.user?.email ?? null;
import { signCookieValue } from './node_modules/better-call/dist/crypto.mjs';
const sign = async (secret: string, value: string) =>
  decodeURIComponent(await signCookieValue(value, secret));

await prisma.session.deleteMany();
await prisma.twoFactor.deleteMany();
await prisma.account.deleteMany();
await prisma.user.deleteMany();
for (const e of ['a@test.dev', 'b@test.dev'])
  await call('/sign-up/email', { body: { email: e, password: 'correct horse battery', name: e } });
await prisma.session.deleteMany();

// Basic: original client token works on web (cookie) and mobile (bearer)
const a = await signIn('a@test.dev');
const raw = a.cookie.split('.')[0]!;
check(
  'sign-in returns signed token (cookie == bearer)',
  a.status === 200 && a.cookie === a.bearer && a.cookie.includes('.'),
);
check('web cookie works', (await me(web(a.cookie))) === 'a@test.dev');
check('mobile bearer works', (await me(mob(a.bearer))) === 'a@test.dev');
const row = await prisma.session.findFirst({
  where: { userId: (await prisma.user.findFirst({ where: { email: 'a@test.dev' } }))!.id },
});
const stored = row!.token;
check(
  `S7 DB value differs from client token (${MODE})`,
  stored !== raw && !a.cookie.includes(stored),
  `stored=${stored.slice(0, 14)}…`,
);
// S1: DB value, unsigned
check('S1 DB value unsigned as bearer rejected', (await me(mob(stored))) === null);
check('S1 DB value unsigned as cookie rejected', (await me(web(stored))) === null);
check('S1 raw token unsigned as bearer rejected', (await me(mob(raw))) === null);
// Stronger: DB value signed with the REAL secret (attacker has DB + secret)
check('helper reproduces the real signed token', (await sign(SECRET, raw)) === a.cookie);
const storedSigned = await sign(SECRET, stored);
check(
  MODE === 'A'
    ? 'A: DB value + real secret = usable session (expected, residual risk)'
    : 'DB value signed with real secret (web) rejected',
  MODE === 'A'
    ? (await me(web(storedSigned))) === 'a@test.dev'
    : (await me(web(storedSigned))) === null,
);
check(
  MODE === 'A' ? 'A: same via mobile bearer' : 'DB value signed with real secret (mobile) rejected',
  MODE === 'A'
    ? (await me(mob(storedSigned))) === 'a@test.dev'
    : (await me(mob(storedSigned))) === null,
);
// S2: other secret
const forged = await sign('another-secret-at-least-32-characters-yy', raw);
check('S2 wrong-secret signature rejected (web)', (await me(web(forged))) === null);
check('S2 wrong-secret signature rejected (mobile)', (await me(mob(forged))) === null);

// list-sessions: what does the client receive?
const list = await call('/list-sessions', { headers: web(a.cookie) }).then((r) => r.json());
check('list-sessions returns 1 session', Array.isArray(list) && list.length === 1);
check(
  'list-sessions exposes no usable token',
  !list.some((s: any) => s.token === raw),
  `token field: ${String(list[0]?.token).slice(0, 14)}…`,
);

// Sliding refresh: make session look old so getSession extends expiresAt
await prisma.session.update({
  where: { id: row!.id },
  data: { expiresAt: new Date(Date.now() + 3600e3) },
});
await me(web(a.cookie));
const after = await prisma.session.findUnique({ where: { id: row!.id } });
check(
  'sliding refresh extends expiresAt',
  after!.expiresAt.getTime() > Date.now() + 6 * 24 * 3600e3,
);
check('session still valid after refresh', (await me(mob(a.bearer))) === 'a@test.dev');

// S6: user B revokes A's session using A's raw token or the stored value
const b = await signIn('b@test.dev');
await call('/revoke-session', { headers: web(b.cookie), body: { token: raw } });
await call('/revoke-session', { headers: web(b.cookie), body: { token: stored } });
check('S6 other user cannot revoke session', (await me(web(a.cookie))) === 'a@test.dev');

// revoke-session by own listed token (legit UI flow)
const a2 = await signIn('a@test.dev');
const listed = (await call('/list-sessions', { headers: web(a.cookie) }).then((r) =>
  r.json(),
)) as any[];
const otherListed = listed.find((s) => s.id !== row!.id);
await call('/revoke-session', { headers: web(a.cookie), body: { token: otherListed.token } });
check('revoke-session with token from list-sessions works', (await me(web(a2.cookie))) === null);

// revoke-other-sessions
const a3 = await signIn('a@test.dev');
await call('/revoke-other-sessions', { headers: web(a.cookie), body: {} });
check('revoke-other-sessions: other session revoked', (await me(mob(a3.bearer))) === null);
check('revoke-other-sessions: current session kept', (await me(web(a.cookie))) === 'a@test.dev');

// change password with revokeOtherSessions
const a4 = await signIn('a@test.dev');
const cp = await call('/change-password', {
  headers: web(a.cookie),
  body: {
    currentPassword: 'correct horse battery',
    newPassword: 'correct horse battery 2',
    revokeOtherSessions: true,
  },
});
const cpJson: any = await cp.json();
const newTok = (cp.headers.get('set-auth-token') ?? '') || '';
check('change-password ok', cp.status === 200, `status ${cp.status}`);
check('change-password revokes other sessions', (await me(mob(a4.bearer))) === null);
check('change-password new token works', newTok !== '' && (await me(mob(newTok))) === 'a@test.dev');
await call('/change-password', {
  headers: mob(newTok),
  body: { currentPassword: 'correct horse battery 2', newPassword: 'correct horse battery' },
});

// S3: sign-out (web and mobile)
const w = await signIn('a@test.dev');
const m = await signIn('a@test.dev');
await call('/sign-out', { headers: web(w.cookie), body: {} });
await call('/sign-out', { headers: mob(m.bearer), body: {} });
check('S3 web sign-out invalidates immediately', (await me(web(w.cookie))) === null);
check('S3 mobile sign-out invalidates immediately', (await me(mob(m.bearer))) === null);

// S4: expired / deleted row; and cleanup of expired row
const e = await signIn('a@test.dev');
const eRow = (await prisma.session.findMany({ orderBy: { createdAt: 'desc' }, take: 1 }))[0]!;
await prisma.session.update({
  where: { id: eRow.id },
  data: { expiresAt: new Date(Date.now() - 1000) },
});
check('S4 expired session rejected', (await me(web(e.cookie))) === null);
check(
  'expired row cleaned up on use',
  (await prisma.session.findUnique({ where: { id: eRow.id } })) === null,
);
const d = await signIn('a@test.dev');
await prisma.session.deleteMany({
  where: { token: MODE === 'B' ? hashToken(d.cookie.split('.')[0]!) : d.cookie.split('.')[0]! },
});
check('S4 deleted row rejected', (await me(mob(d.bearer))) === null);

// Two-factor flow (session created only after TOTP)
const t = await signIn('b@test.dev');
const en: any = await call('/two-factor/enable', {
  headers: web(t.cookie),
  body: { password: 'correct horse battery' },
}).then((r) => r.json());
const secret = new URL(en.totpURI).searchParams.get('secret')!;
const otp = createOTP(new TextDecoder().decode(base32.decode(secret)));
const v1 = await call('/two-factor/verify-totp', {
  headers: web(t.cookie),
  body: { code: await otp.totp() },
});
check('2FA enable + verify', v1.status === 200, `status ${v1.status}`);
const t2 = await signIn('b@test.dev');
check(
  '2FA sign-in gives no session before TOTP',
  t2.json?.twoFactorRedirect === true && t2.cookie === '',
);
const twoFaCookie = (
  await call('/sign-in/email', { body: { email: 'b@test.dev', password: 'correct horse battery' } })
).headers.get('set-cookie')!;
const tfc = twoFaCookie
  .split(',')
  .map((c) => c.trim().split(';')[0])
  .filter((c) => c.includes('two_factor'))
  .join('; ');
const v2 = await call('/two-factor/verify-totp', {
  headers: { cookie: tfc },
  body: { code: await otp.totp() },
});
const tok2 = v2.headers.get('set-auth-token') ?? '';
check(
  '2FA verify issues working session',
  v2.status === 200 && (await me(mob(tok2))) === 'b@test.dev',
  `status ${v2.status}`,
);

// S5: secret rotation invalidates all sessions
const s = await signIn('a@test.dev');
auth = make('rotated-secret-at-least-32-characters-zz');
check(
  'S5 old session rejected after secret rotation',
  (await me(web(s.cookie))) === null && (await me(mob(s.bearer))) === null,
);
const s2 = await signIn('a@test.dev');
check('sign-in works after rotation', (await me(web(s2.cookie))) === 'a@test.dev');

// Adapter surface: any session-touching method the wrapper does not handle?
const methods = Object.keys(
  (auth as any).$context ? await (auth as any).$context.then((c: any) => c.adapter) : {},
);
console.log('adapter methods:', methods.join(', '));

console.log(
  `\n=== Option ${MODE} (better-auth ${JSON.parse(require('fs').readFileSync('node_modules/better-auth/package.json', 'utf8')).version}) ===`,
);
for (const [n, ok, info] of results)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${info ? '  [' + info + ']' : ''}`);
console.log(`${results.filter((r) => r[1]).length}/${results.length} passed`);
await prisma.$disconnect();
