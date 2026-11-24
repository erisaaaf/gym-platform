import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

export interface CreatePrismaClientOptions {
  /** PostgreSQL connection string. At runtime this must be the restricted `gym_app` role. */
  connectionString: string;
  /** Log every SQL query (development only). */
  logQueries?: boolean;
}

export class MultipleDatabaseClientsError extends Error {
  constructor() {
    super(
      'Refusing to create a second database client in this process. The API creates exactly ' +
        'one client (server.ts) and hands it to the data-access layer (security review path d).',
    );
    this.name = 'MultipleDatabaseClientsError';
  }
}

let created = 0;

/** Tests create several clients (runtime, migrator, fixtures roles). Vitest sets VITEST. */
const isTestRun = () => process.env.VITEST !== undefined;

/**
 * Creates a Prisma client backed by the `pg` driver adapter.
 *
 * Only `apps/api/src/server.ts`, the operator scripts and tests may import this module
 * (`@gym/db/client`; enforced by ESLint and apps/api/test/architecture.test.ts). Outside a test
 * run, a second call in the same process throws (path d: no module can open its own
 * connection next to the shared one).
 */
export function createPrismaClient({
  connectionString,
  logQueries = false,
}: CreatePrismaClientOptions) {
  if (created > 0 && !isTestRun()) throw new MultipleDatabaseClientsError();
  created += 1;
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({
    adapter,
    log: logQueries ? ['query', 'warn', 'error'] : ['warn', 'error'],
  });
}
