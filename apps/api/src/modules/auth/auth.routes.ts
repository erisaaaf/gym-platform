import type { DatabaseClient } from '@gym/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, UnauthorizedError, ValidationError } from '../../lib/errors';
import { AUTH_BASE_PATH, type Auth, type AuthSurface } from './auth';
import { requiresTwoFactor } from './two-factor-policy';

/**
 * The only Better Auth endpoints we expose (allow-list, TD-023). Everything else under the
 * auth base path is 404, even if a future Better Auth version or plugin adds routes.
 */
export const FORWARDED_AUTH_ROUTES = [
  { method: 'POST', path: '/sign-in/email' },
  { method: 'POST', path: '/sign-out' },
  { method: 'GET', path: '/get-session' },
  { method: 'GET', path: '/list-sessions' },
  { method: 'POST', path: '/change-password' },
  { method: 'POST', path: '/two-factor/enable' },
  { method: 'POST', path: '/two-factor/disable' },
  { method: 'POST', path: '/two-factor/get-totp-uri' },
  { method: 'POST', path: '/two-factor/verify-totp' },
  { method: 'POST', path: '/two-factor/verify-backup-code' },
  { method: 'POST', path: '/two-factor/generate-backup-codes' },
] as const;

/**
 * Reachable by a privileged user who has not completed 2FA enrolment (TD-029): sign in/out,
 * read the session, and the enrolment/recovery flow. Everything else is refused.
 */
const ENROLMENT_ALLOWED = new Set([
  '/sign-in/email',
  '/sign-out',
  '/get-session',
  '/two-factor/enable',
  '/two-factor/get-totp-uri',
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
]);

export class TwoFactorEnrolmentRequiredError extends AppError {
  constructor() {
    super(
      403,
      'TWO_FACTOR_ENROLMENT_REQUIRED',
      'Two-factor authentication must be set up before using this account',
    );
  }
}

export interface AuthenticatedSession {
  surface: AuthSurface;
  userId: string;
  sessionId: string;
  email: string;
  twoFactorEnabled: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    authSession?: AuthenticatedSession;
  }
}

export interface AuthRouteDeps {
  db: DatabaseClient;
  auths: Record<AuthSurface, Auth>;
  /** Header our layer sets with the verified client IP (incoming values are discarded). */
  clientIpHeader: string;
  /** Public API origin, used to build the URL Better Auth sees. */
  baseURL: string;
}

function toHeaders(request: FastifyRequest, clientIpHeader: string): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined || key.toLowerCase() === clientIpHeader) continue;
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
    else headers.set(key, String(value));
  }
  // request.ip honours Fastify's trustProxy setting: only trusted proxies can influence it.
  headers.set(clientIpHeader, request.ip);
  return headers;
}

async function sendWebResponse(reply: FastifyReply, response: Response) {
  void reply.status(response.status);
  response.headers.forEach((value, key) => {
    if (key === 'set-cookie') return;
    void reply.header(key, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) void reply.header('set-cookie', cookies);
  const text = await response.text();
  return reply.send(text.length > 0 ? text : null);
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps) {
  const { auths, db, clientIpHeader, baseURL } = deps;

  async function loadSession(
    surface: AuthSurface,
    request: FastifyRequest,
  ): Promise<AuthenticatedSession | null> {
    const result = await auths[surface].api.getSession({
      headers: toHeaders(request, clientIpHeader),
    });
    if (!result) return null;
    return {
      surface,
      userId: result.user.id,
      sessionId: result.session.id,
      email: result.user.email,
      twoFactorEnabled: Boolean((result.user as { twoFactorEnabled?: boolean }).twoFactorEnabled),
    };
  }

  async function enforceTwoFactorPolicy(session: AuthenticatedSession) {
    if (!session.twoFactorEnabled && (await requiresTwoFactor(db, session.userId))) {
      throw new TwoFactorEnrolmentRequiredError();
    }
  }

  for (const surface of ['app', 'platform'] as const) {
    const base = AUTH_BASE_PATH[surface];

    for (const route of FORWARDED_AUTH_ROUTES) {
      app.route({
        method: route.method,
        url: base + route.path,
        handler: async (request, reply) => {
          if (!ENROLMENT_ALLOWED.has(route.path)) {
            const session = await loadSession(surface, request);
            if (session) await enforceTwoFactorPolicy(session);
          }
          const url = new URL(request.url, baseURL);
          const webRequest = new Request(url, {
            method: request.method,
            headers: toHeaders(request, clientIpHeader),
            body: request.method === 'GET' ? undefined : JSON.stringify(request.body ?? {}),
          });
          return sendWebResponse(reply, await auths[surface].handler(webRequest));
        },
      });
    }

    // Everything else under the auth base path is not exposed.
    app.all(`${base}/*`, async (request, reply) =>
      reply.status(404).send({
        error: { code: 'NOT_FOUND', message: 'Route not found', requestId: request.id },
      }),
    );

    const requireSession = async (request: FastifyRequest) => {
      const session = await loadSession(surface, request);
      if (!session) throw new UnauthorizedError();
      await enforceTwoFactorPolicy(session);
      request.authSession = session;
      return session;
    };

    // Replacement for Better Auth's /revoke-session (TD-024): by session ID, own sessions only.
    app.post(`${base}/sessions/revoke`, async (request) => {
      const session = await requireSession(request);
      const body = z.object({ sessionId: z.uuid() }).safeParse(request.body);
      if (!body.success) throw new ValidationError('sessionId must be a UUID');
      // Ownership is part of the WHERE clause: another user's session ID matches nothing.
      const { count } = await db.session.deleteMany({
        where: { id: body.data.sessionId, userId: session.userId },
      });
      return { revoked: count === 1 };
    });

    // Replacement for /revoke-other-sessions: never revokes the current session.
    app.post(`${base}/sessions/revoke-others`, async (request) => {
      const session = await requireSession(request);
      const { count } = await db.session.deleteMany({
        where: { userId: session.userId, id: { not: session.sessionId } },
      });
      return { revoked: count };
    });
  }

  return {
    /** Route guard for business endpoints (later phases): authenticated + 2FA policy met. */
    requireSession: (surface: AuthSurface) => async (request: FastifyRequest) => {
      const session = await loadSession(surface, request);
      if (!session) throw new UnauthorizedError();
      await enforceTwoFactorPolicy(session);
      request.authSession = session;
    },
  };
}
