import { assertRestrictedRuntimeRole, checkDatabaseConnection, createPrismaClient } from '@gym/db';
import { buildApp } from './app';
import { loadEnv } from './config/env';

async function main() {
  const env = loadEnv();

  const logger = {
    level: env.LOG_LEVEL,
    // Never write credentials or session tokens to logs.
    redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    ...(env.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty' } } : {}),
  };

  const db = createPrismaClient({ connectionString: env.DATABASE_URL });

  // Security foundation (TD-006 / TD-022): refuse to run with a role that could bypass
  // Row-Level Security or change the schema.
  await assertRestrictedRuntimeRole(db);

  const app = await buildApp(
    { logger, corsOrigins: env.CORS_ORIGINS },
    { checkDatabase: () => checkDatabaseConnection(db) },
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
