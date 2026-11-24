/**
 * Path d: the API runtime client (`exclusive: true`) must be the only client in its process.
 * No environment variable can switch this off. No database connection is made (Prisma connects
 * lazily). Each test loads a fresh copy of the module, i.e. a fresh "process".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const URL = 'postgresql://nobody:nothing@127.0.0.1:1/none';
const fresh = async () => {
  vi.resetModules();
  return import('../src/client-factory');
};

describe('createPrismaClient (path d)', () => {
  const clients: { $disconnect(): Promise<void> }[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.$disconnect()));
  });

  it('after the exclusive runtime client, any further client is refused', async () => {
    const { createPrismaClient, MultipleDatabaseClientsError } = await fresh();
    clients.push(createPrismaClient({ connectionString: URL, exclusive: true }));
    expect(() => createPrismaClient({ connectionString: URL })).toThrow(
      MultipleDatabaseClientsError,
    );
    expect(() => createPrismaClient({ connectionString: URL, exclusive: true })).toThrow(
      MultipleDatabaseClientsError,
    );
  });

  it('the exclusive runtime client is refused if another client already exists', async () => {
    const { createPrismaClient, MultipleDatabaseClientsError } = await fresh();
    clients.push(createPrismaClient({ connectionString: URL }));
    expect(() => createPrismaClient({ connectionString: URL, exclusive: true })).toThrow(
      MultipleDatabaseClientsError,
    );
  });

  it('the guard does not depend on VITEST or any other environment variable', async () => {
    const saved = process.env.VITEST;
    delete process.env.VITEST;
    try {
      const { createPrismaClient, MultipleDatabaseClientsError } = await fresh();
      clients.push(createPrismaClient({ connectionString: URL, exclusive: true }));
      expect(() => createPrismaClient({ connectionString: URL })).toThrow(
        MultipleDatabaseClientsError,
      );
    } finally {
      process.env.VITEST = saved;
    }
    const { createPrismaClient, MultipleDatabaseClientsError } = await fresh();
    clients.push(createPrismaClient({ connectionString: URL, exclusive: true }));
    expect(() => createPrismaClient({ connectionString: URL })).toThrow(
      MultipleDatabaseClientsError,
    );
  });

  it('processes without the runtime client (tests, e2e harness, scripts) may use several roles', async () => {
    const { createPrismaClient } = await fresh();
    clients.push(createPrismaClient({ connectionString: URL }));
    clients.push(createPrismaClient({ connectionString: URL }));
    clients.push(createPrismaClient({ connectionString: URL }));
  });

  it('is not exported from the package root', async () => {
    const root = await import('../src');
    expect('createPrismaClient' in root).toBe(false);
  });
});
