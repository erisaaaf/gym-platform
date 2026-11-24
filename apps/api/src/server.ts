import { assertRestrictedRuntimeRole, checkDatabaseConnection } from '@gym/db';
import { createPrismaClient } from '@gym/db/client';
import { buildApp } from './app';
import { loadEnv } from './config/env';
import { setupAuth } from './modules/auth';
import { createDbMembershipResolver } from './modules/authz/membership.db';

async function main() {
  const env = loadEnv();

  const logger = {
    level: env.LOG_LEVEL,
    // Never write credentials or session tokens to logs.
    redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    ...(env.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty' } } : {}),
  };

  // The only database client in this process (path d): any other client, before or after, fails.
  const db = createPrismaClient({ connectionString: env.DATABASE_URL, exclusive: true });

  // Security foundation (TD-006 / TD-022): refuse to run with a role that could bypass
  // Row-Level Security or change the schema.
  await assertRestrictedRuntimeRole(db);

  const auth = setupAuth({
    db,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.API_PUBLIC_URL,
    appTrustedOrigins: env.APP_TRUSTED_ORIGINS,
    platformTrustedOrigins: env.PLATFORM_TRUSTED_ORIGINS,
    // Secure cookies everywhere except plain-HTTP local development.
    secureCookies: env.API_PUBLIC_URL.startsWith('https://') || env.NODE_ENV === 'production',
  });

  const app = await buildApp(
    { logger, corsOrigins: env.CORS_ORIGINS, trustProxy: env.TRUSTED_PROXIES },
    {
      checkDatabase: () => checkDatabaseConnection(db),
      auth,
      // Gym roles come only from the database (active membership in an active gym).
      membershipResolver: createDbMembershipResolver(db),
    },
  );

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down');
    try {
      await app.close();
      await db.$disconnect();
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, 'Error during shutdown');
      process.exit(1);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: env.HOST, port: env.PORT });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
