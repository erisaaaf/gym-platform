/**
 * Integration tests against the real local test database (`pnpm db:up`).
 * These run the full HTTP pipeline with a real Prisma client and the real runtime role.
 */
import { assertRestrictedRuntimeRole, checkDatabaseConnection, type DatabaseClient } from '@gym/db';
import { createPrismaClient } from '@gym/db/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Copy apps/api/.env.example to apps/api/.env.`);
  return value;
}

describe('API with a real database', () => {
  let appDb: DatabaseClient;
  let migratorDb: DatabaseClient;

  beforeAll(() => {
    appDb = createPrismaClient({ connectionString: requireEnv('TEST_APP_DATABASE_URL') });
    migratorDb = createPrismaClient({ connectionString: requireEnv('TEST_DATABASE_URL') });
  });

  afterAll(async () => {
    await Promise.all([appDb?.$disconnect(), migratorDb?.$disconnect()]);
  });

  it('readiness endpoint reports the database as ok', async () => {
    const app = await buildApp(
      { logger: false, corsOrigins: [] },
      { checkDatabase: () => checkDatabaseConnection(appDb) },
    );
    try {
      const res = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok', checks: { database: 'ok' } });
    } finally {
      await app.close();
    }
  });

  it('accepts the restricted runtime role (gym_app)', async () => {
    await expect(assertRestrictedRuntimeRole(appDb)).resolves.toBeUndefined();
  });

  it('refuses to run as the migrator role, which owns the schema', async () => {
    await expect(assertRestrictedRuntimeRole(migratorDb)).rejects.toThrow(
      /can create objects in the public schema/,
    );
  });
});
