import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import Fastify, { type FastifyServerOptions } from 'fastify';
import { registerAuthRoutes, type AuthRouteDeps } from './modules/auth/auth.routes';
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
};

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
  if (deps.auth) registerAuthRoutes(app, deps.auth);

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
