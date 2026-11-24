import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

export interface CreatePrismaClientOptions {
  /** PostgreSQL connection string. At runtime this must be the restricted `gym_app` role. */
  connectionString: string;
  /** Log every SQL query (development only). */
  logQueries?: boolean;
  /**
   * The API runtime client (`apps/api/src/server.ts`): it must be the ONLY client in its process.
   * Creating it fails if any client already exists, and once it exists every further
   * `createPrismaClient` call fails (security review path d).
   */
  exclusive?: boolean;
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
let exclusiveCreated = false;

/**
 * Creates a Prisma client backed by the `pg` driver adapter.
 *
 * Only `apps/api/src/server.ts`, the operator scripts and tests may import this module
 * (`@gym/db/client`; enforced by ESLint and apps/api/test/architecture.test.ts).
 *
 * Path d, at runtime: the API process creates its client with `exclusive: true`, so no other
 * client can exist next to it, in either order. There is no environment-variable exception.
 * Processes that never create the API runtime client (test runners, the e2e harness, operator
 * scripts) may use several clients, e.g. one per database role.
 */
export function createPrismaClient({
  connectionString,
  logQueries = false,
  exclusive = false,
}: CreatePrismaClientOptions) {
  if (exclusiveCreated || (exclusive && created > 0)) throw new MultipleDatabaseClientsError();
  created += 1;
  if (exclusive) exclusiveCreated = true;
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({
    adapter,
    log: logQueries ? ['query', 'warn', 'error'] : ['warn', 'error'],
  });
}
