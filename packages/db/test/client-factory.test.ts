/**
 * Path d: outside a test run, only one database client may be created per process.
 * No database connection is made (Prisma connects lazily).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const URL = 'postgresql://nobody:nothing@127.0.0.1:1/none';

describe('createPrismaClient (path d)', () => {
  const vitestFlag = process.env.VITEST;
  afterEach(() => {
    process.env.VITEST = vitestFlag;
    vi.resetModules();
  });

  it('refuses a second client in a non-test process', async () => {
    delete process.env.VITEST;
    vi.resetModules();
    const { createPrismaClient, MultipleDatabaseClientsError } =
      await import('../src/client-factory');
    const first = createPrismaClient({ connectionString: URL });
    expect(() => createPrismaClient({ connectionString: URL })).toThrow(
      MultipleDatabaseClientsError,
    );
    await first.$disconnect();
  });

  it('allows several clients in tests', async () => {
    vi.resetModules();
    const { createPrismaClient } = await import('../src/client-factory');
    const a = createPrismaClient({ connectionString: URL });
    const b = createPrismaClient({ connectionString: URL });
    await Promise.all([a.$disconnect(), b.$disconnect()]);
  });

  it('is not exported from the package root', async () => {
    const root = await import('../src');
    expect('createPrismaClient' in root).toBe(false);
  });
});
