import { randomUUID } from 'node:crypto';
import { withActorContext, type DatabaseClient } from '@gym/db';
import { parseAuditMetadata } from '@gym/validation';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, UnauthorizedError, ValidationError } from '../../lib/errors';
import { markGuard } from '../../lib/route-access';
import { noMembershipResolver, type MembershipResolver } from '../authz/membership';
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
  /** Gym roles for the TD-029 two-factor rule. Defaults to "no memberships". */
  membershipResolver?: MembershipResolver;
}

/**
 * Platform sign-in for accounts that are not Super Admins is answered exactly like an
 * unknown email (security review M5): the email is replaced with an address that can never
 * exist, so Better Auth runs its normal unknown-user path (dummy password hash, same 401
 * body, same rate limiting). `.invalid` is a reserved TLD (RFC 2606) and accounts are never
 * created through public sign-up (TD-027).
 */
const nonexistentEmail = () => `no-account-${randomUUID()}@platform-signin.invalid`;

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

/**
 * `/list-sessions` response allow-list (TD-024 follow-up, I-2b). Better Auth returns the stored
 * session row, whose `token` is the `sha256:` hash. Only these fields reach the client; any other
 * field (token, userId, future additions) is dropped. `current` marks the caller's own session.
 */
const listedSessionSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
  ipAddress: z.string().nullable().optional(),
  userAgent: z.string().nullable().optional(),
});

export interface ListedSession {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  current: boolean;
}

export function toListedSessions(body: unknown, currentSessionId: string): ListedSession[] {
  const rows = z.array(listedSessionSchema).parse(body);
  const current = currentSessionId.toLowerCase();
  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
    ipAddress: row.ipAddress ?? null,
    userAgent: row.userAgent ?? null,
    current: row.id.toLowerCase() === current,
  }));
}

/** Like sendWebResponse, but replaces a successful `/list-sessions` body with the allow-list. */
async function sendListSessionsResponse(
  reply: FastifyReply,
  response: Response,
  session: AuthenticatedSession | null,
) {
  if (response.status !== 200) return sendWebResponse(reply, response);
  // Never pass a 200 body through unfiltered, even if our own session lookup found nothing.
  const listed = toListedSessions(await response.json(), session?.sessionId ?? '');
  void reply.status(200);
  response.headers.forEach((value, key) => {
    // The body changes, so length/encoding headers from Better Auth no longer apply.
    if (key === 'set-cookie' || key === 'content-length' || key === 'content-encoding') return;
    void reply.header(key, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) void reply.header('set-cookie', cookies);
  return reply.type('application/json; charset=utf-8').send(JSON.stringify(listed));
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
  const memberships = deps.membershipResolver ?? noMembershipResolver;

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
    if (!session.twoFactorEnabled && (await requiresTwoFactor(db, memberships, session.userId))) {
      throw new TwoFactorEnrolmentRequiredError();
    }
  }

  /** Guard: authenticated on this surface and TD-029 two-factor policy met. */
  function requireSession(surface: AuthSurface) {
    return markGuard('session', async (request: FastifyRequest) => {
      const session = await loadSession(surface, request);
      if (!session) throw new UnauthorizedError();
      await enforceTwoFactorPolicy(session);
      request.authSession = session;
    });
  }

  /** M5: non-admins get the unknown-account path on the platform surface. */
  async function platformSignInBody(body: unknown): Promise<unknown> {
    if (!body || typeof body !== 'object') return body;
    const email = (body as { email?: unknown }).email;
    if (typeof email !== 'string') return body;
    const admin = await db.user.findFirst({
      where: { email: email.trim().toLowerCase(), platformAdmin: { isNot: null } },
      select: { id: true },
    });
    return admin ? body : { ...body, email: nonexistentEmail() };
  }

  for (const surface of ['app', 'platform'] as const) {
    const base = AUTH_BASE_PATH[surface];

    for (const route of FORWARDED_AUTH_ROUTES) {
      app.route({
        method: route.method,
        url: base + route.path,
        config: {
          access: 'public',
          reason: 'Better Auth endpoint: authenticates itself (allow-listed, TD-023)',
        },
        handler: async (request, reply) => {
          let session: AuthenticatedSession | null = null;
          if (!ENROLMENT_ALLOWED.has(route.path)) {
            session = await loadSession(surface, request);
            if (session) await enforceTwoFactorPolicy(session);
          }
          let body: unknown = request.body ?? {};
          if (surface === 'platform' && route.path === '/sign-in/email') {
            body = await platformSignInBody(body);
          }
          const url = new URL(request.url, baseURL);
          const webRequest = new Request(url, {
            method: request.method,
            headers: toHeaders(request, clientIpHeader),
            body: request.method === 'GET' ? undefined : JSON.stringify(body),
          });
          const response = await auths[surface].handler(webRequest);
          if (route.path === '/list-sessions') {
            return sendListSessionsResponse(reply, response, session);
          }
          return sendWebResponse(reply, response);
        },
      });
    }

    // Everything else under the auth base path is not exposed.
    app.all(
      `${base}/*`,
      { config: { access: 'public', reason: 'Returns 404 for every non-allow-listed auth path' } },
      async (request, reply) =>
        reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Route not found', requestId: request.id },
        }),
    );

    const guard = requireSession(surface);

    // Replacement for Better Auth's /revoke-session (TD-024): by session ID, own sessions only.
    //
    // Audit (Phase 2 Step 2): one interactive transaction, one connection. The row is locked,
    // the audit event is written (the database re-checks that the session belongs to the actor),
    // then the row is deleted. Any failure rolls back both. Unknown/foreign IDs: no event and the
    // same response as before.
    app.post(`${base}/sessions/revoke`, { preHandler: guard }, async (request) => {
      const session = request.authSession!;
      const body = z.object({ sessionId: z.uuid() }).safeParse(request.body);
      if (!body.success) throw new ValidationError('sessionId must be a UUID');
      const sessionId = body.data.sessionId.toLowerCase();
      const revoked = await withActorContext(db, { actorUserId: session.userId }, async (tx) => {
        // Ownership is part of the WHERE clause: another user's session ID matches nothing.
        const owned = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM public.sessions
          WHERE id = ${sessionId}::uuid AND user_id = ${session.userId}::uuid
          FOR UPDATE`;
        if (owned.length === 0) return false;
        const metadata = parseAuditMetadata('SESSION_REVOKED', {
          current: sessionId === session.sessionId.toLowerCase(),
        });
        await tx.$queryRaw`
          SELECT public.audit_record('ACCOUNT'::public.audit_scope,
            'SESSION_REVOKED'::public.audit_action, 'session', ${sessionId}::uuid,
            ${request.id}::uuid, ${JSON.stringify(metadata)}::jsonb)`;
        const { count } = await tx.session.deleteMany({
          where: { id: sessionId, userId: session.userId },
        });
        if (count !== 1) throw new Error('session revocation: locked row was not deleted');
        return true;
      });
      return { revoked };
    });

    // Replacement for /revoke-other-sessions: never revokes the current session.
    // Audit: the deletion and the OTHER_SESSIONS_REVOKED event (also for count 0) share one
    // interactive transaction. `count` is the number of rows THIS operation deleted; the database
    // checks it is a non-negative integer and that the kept session belongs to the actor.
    app.post(`${base}/sessions/revoke-others`, { preHandler: guard }, async (request) => {
      const session = request.authSession!;
      const count = await withActorContext(db, { actorUserId: session.userId }, async (tx) => {
        const deleted = await tx.session.deleteMany({
          where: { userId: session.userId, id: { not: session.sessionId } },
        });
        const metadata = parseAuditMetadata('OTHER_SESSIONS_REVOKED', { count: deleted.count });
        await tx.$queryRaw`
          SELECT public.audit_record('ACCOUNT'::public.audit_scope,
            'OTHER_SESSIONS_REVOKED'::public.audit_action, 'session', ${session.sessionId}::uuid,
            ${request.id}::uuid, ${JSON.stringify(metadata)}::jsonb)`;
        return deleted.count;
      });
      return { revoked: count };
    });
  }

  return {
    /** Route guard for business endpoints: authenticated and TD-029 two-factor policy met. */
    requireSession,
  };
}
