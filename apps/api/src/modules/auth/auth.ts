import { randomUUID } from 'node:crypto';
import type { DatabaseClient } from '@gym/db';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { bearer, twoFactor } from 'better-auth/plugins';
import { withHashedSessionTokens } from './hashed-session-adapter';
import type { PasswordHasher } from './password';

/**
 * Two authentication surfaces share one user and session store but never share cookies
 * (TD-003, TD-026):
 *   - `app`: Gym Dashboard, Trainer Portal (web, cookie `gym.session_token`) and the member
 *     mobile app (bearer token).
 *   - `platform`: Super Admin app (web only, cookie `gym_platform.session_token`, no bearer,
 *     shorter sessions).
 */
export type AuthSurface = 'app' | 'platform';

export const AUTH_BASE_PATH: Record<AuthSurface, string> = {
  app: '/v1/auth',
  platform: '/v1/platform/auth',
};

/**
 * Better Auth endpoints that must never be reachable (TD-023, TD-024, TD-027).
 * `/revoke-session` and `/revoke-other-sessions` are replaced by session-ID based endpoints
 * because, with hashed tokens, they would need to accept stored hashes as lookup keys.
 */
export const DISABLED_AUTH_PATHS = [
  '/sign-up/email',
  '/revoke-session',
  '/revoke-other-sessions',
  '/revoke-sessions',
  '/update-session',
  '/update-user',
  '/change-email',
  '/delete-user',
  '/delete-user/callback',
  '/request-password-reset',
  '/reset-password',
  '/verify-email',
  '/send-verification-email',
  '/link-social',
  '/unlink-account',
  '/list-accounts',
  '/account-info',
  '/refresh-token',
  '/get-access-token',
  '/sign-in/social',
] as const;

export interface AuthConfig {
  db: DatabaseClient;
  surface: AuthSurface;
  secret: string;
  /** Public URL of the API (origin only). */
  baseURL: string;
  /** Exact browser origins allowed for this surface (TD-026). */
  trustedOrigins: string[];
  passwordHasher: PasswordHasher;
  /** Header set by our own Fastify layer with the verified client IP. */
  clientIpHeader: string;
  /** Always true outside unit tests of the HTTP layer; secure cookies are the production setting. */
  secureCookies: boolean;
}

/** Rate limits (TD-023): enabled in every environment, stored in PostgreSQL. */
export const AUTH_RATE_LIMITS = {
  window: 60,
  max: 60,
  customRules: {
    '/sign-in/email': { window: 60, max: 5 },
    '/two-factor/verify-totp': { window: 60, max: 5 },
    '/two-factor/verify-backup-code': { window: 60, max: 5 },
    '/two-factor/enable': { window: 60, max: 5 },
    '/change-password': { window: 60, max: 5 },
  },
} as const;

export function createAuth(config: AuthConfig) {
  const isPlatform = config.surface === 'platform';
  return betterAuth({
    appName: 'Gym Platform',
    secret: config.secret,
    baseURL: config.baseURL,
    basePath: AUTH_BASE_PATH[config.surface],
    trustedOrigins: config.trustedOrigins,
    telemetry: { enabled: false },
    database: withHashedSessionTokens(prismaAdapter(config.db, { provider: 'postgresql' })),
    disabledPaths: [...DISABLED_AUTH_PATHS],
    emailAndPassword: {
      enabled: true,
      disableSignUp: true, // TD-027
      minPasswordLength: 12,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
      password: config.passwordHasher,
    },
    account: { accountLinking: { enabled: false } },
    session: isPlatform
      ? { expiresIn: 60 * 60 * 12, updateAge: 60 * 60 } // Super Admin: 12 h, refreshed hourly
      : { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 }, // 7 days, refreshed daily
    rateLimit: { enabled: true, storage: 'database', ...AUTH_RATE_LIMITS },
    advanced: {
      // Better Auth turns its origin/CSRF checks OFF when NODE_ENV=test. We force them on
      // everywhere so tests exercise the production behaviour and a wrong NODE_ENV on a
      // server cannot silently disable CSRF protection.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      cookiePrefix: isPlatform ? 'gym_platform' : 'gym',
      useSecureCookies: config.secureCookies,
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' },
      ipAddress: { ipAddressHeaders: [config.clientIpHeader] },
      database: { generateId: () => randomUUID() },
    },
    plugins: [
      twoFactor({ issuer: 'Gym Platform' }),
      // Mobile only. `requireSignature` rejects raw tokens (TD-024).
      ...(isPlatform ? [] : [bearer({ requireSignature: true })]),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
