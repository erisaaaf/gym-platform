import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import Fastify, { type FastifyServerOptions } from 'fastify';
import { createMembershipRepository } from './data-access/memberships.repository';
import { enforceRouteClassification, type RouteAccessRecord } from './lib/route-access';
import { registerAuthRoutes, type AuthRouteDeps } from './modules/auth/auth.routes';
import {
  createAuthorization,
  type Authorization,
  type MembershipResolver,
} from './modules/authz/authorization';
import { authzRoutes } from './modules/authz/authz.routes';
import { membershipRoutes } from './modules/gyms/memberships.routes';
import { healthRoutes, type HealthDependencies } from './modules/health/health.routes';
import { registerErrorHandling } from './plugins/error-handler';

export interface AppOptions {
  logger: FastifyServerOptions['logger'];
  /** Browser origins allowed to call the API. Everything else is refused by CORS. */
  corsOrigins: string[];
  /**
   * Fastify `trustProxy`: which proxies may set X-Forwarded-For. `false` = only the TCP peer
   * counts. Rate limiting relies on this, so it must list only our own proxies.
   */
  trustProxy?: string[] | false;
}

export type AppDependencies = HealthDependencies & {
  /** Authentication (Phase 2). Optional so infrastructure tests can run without it. */
  auth?: AuthRouteDeps;
  /**
   * Resolves a user's active roles in a gym. Defaults to "no membership" (deny all gym
   * permissions) until the tenancy tables exist.
   */
  membershipResolver?: MembershipResolver;
};

declare module 'fastify' {
  interface FastifyInstance {
    /** Authorization preHandlers (present when auth is configured). */
    authorization?: Authorization;
    /** Every registered route with its access classification (M1). */
    routeAccess: RouteAccessRecord[];
  }
}

/**
 * Builds the Fastify application without starting it. Dependencies are injected so tests
 * can run the real HTTP pipeline (via `app.inject`) without opening a port.
 *
 * Modules are registered here. Phase 2 adds auth and the tenant context; later phases add
 * business modules under the `/v1` prefix.
 */
export async function buildApp(options: AppOptions, deps: AppDependencies) {
  const app = Fastify({
    logger: options.logger,
    // Always generate our own request IDs; never trust one supplied by the client.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    bodyLimit: 1_048_576, // 1 MB. File uploads will use direct-to-storage URLs (TD-014).
    trustProxy: options.trustProxy && options.trustProxy.length > 0 ? options.trustProxy : false,
  });

  // M1: must be installed before any route is registered. Unclassified routes fail startup.
  app.decorate('routeAccess', enforceRouteClassification(app));

  app.addHook('onSend', async (request, reply) => {
    void reply.header('x-request-id', request.id);
  });

  await app.register(helmet);
  await app.register(cors, {
    origin: (origin, callback) => {
      // Requests without an Origin header (mobile app, server-to-server, curl) are not
      // subject to CORS. Authentication, not CORS, protects them.
      if (!origin || options.corsOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
  });

  registerErrorHandling(app);
  healthRoutes(app, deps);
  if (deps.auth) {
    const guards = registerAuthRoutes(app, {
      ...deps.auth,
      ...(deps.membershipResolver ? { membershipResolver: deps.membershipResolver } : {}),
    });
    const authorization = createAuthorization({
      db: deps.auth.db,
      requireSession: guards.requireSession,
      ...(deps.membershipResolver ? { membershipResolver: deps.membershipResolver } : {}),
    });
    app.decorate('authorization', authorization);
    authzRoutes(app, guards.requireSession, deps.auth.db);
    // Data access (M4): route modules receive repositories, never the database client.
    const repositories = { memberships: createMembershipRepository(deps.auth.db) };
    membershipRoutes(app, authorization, repositories);
  }

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
