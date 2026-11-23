import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

export interface CreatePrismaClientOptions {
  /** PostgreSQL connection string. At runtime this must be the restricted `gym_app` role. */
  connectionString: string;
  /** Log every SQL query (development only). */
  logQueries?: boolean;
}

/**
 * Creates a Prisma client backed by the `pg` driver adapter.
 *
 * Create ONE client per process and reuse it. Each client owns a connection pool.
 */
export function createPrismaClient({
  connectionString,
  logQueries = false,
}: CreatePrismaClientOptions) {
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({
    adapter,
    log: logQueries ? ['query', 'warn', 'error'] : ['warn', 'error'],
  });
}

export type DatabaseClient = ReturnType<typeof createPrismaClient>;

/** Cheap connectivity check used by the API readiness endpoint. Touches no tables. */
export async function checkDatabaseConnection(db: DatabaseClient): Promise<void> {
  await db.$queryRaw`SELECT 1`;
}

export class UnsafeDatabaseRoleError extends Error {
  constructor(role: string, reasons: string[]) {
    super(
      `Refusing to start: database role "${role}" is not safe for the API runtime (${reasons.join(', ')}). ` +
        'Connect as the restricted runtime role (gym_app). See packages/db/sql/setup-roles.sql.',
    );
    this.name = 'UnsafeDatabaseRoleError';
  }
}

/**
 * Roles that must never run the API, whatever their attributes: the migrator, the lookup
 * function owner, the test-only fixture role (test database only) and the superuser.
 */
const NON_RUNTIME_ROLES = new Set([
  'gym_migrator',
  'gym_auth_reader',
  'gym_test_fixtures',
  'postgres',
]);

/**
 * Guards tenant isolation (TD-006): a superuser, a BYPASSRLS role or the schema owner would
 * silently ignore Row-Level Security. The API calls this at startup and refuses to run if the
 * connection role has any of those powers.
 */
export async function assertRestrictedRuntimeRole(db: DatabaseClient): Promise<void> {
  const rows = await db.$queryRaw<
    { role: string; is_superuser: boolean; bypass_rls: boolean; can_create: boolean }[]
  >`
    SELECT current_user AS role,
           r.rolsuper AS is_superuser,
           r.rolbypassrls AS bypass_rls,
           has_schema_privilege(current_user, 'public', 'CREATE') AS can_create
    FROM pg_roles r
    WHERE r.rolname = current_user
  `;
  const row = rows[0];
  if (!row) throw new UnsafeDatabaseRoleError('unknown', ['role not found']);

  const reasons: string[] = [];
  if (NON_RUNTIME_ROLES.has(row.role)) reasons.push('is not the runtime role');
  if (row.is_superuser) reasons.push('is a superuser');
  if (row.bypass_rls) reasons.push('can bypass row-level security');
  if (row.can_create) reasons.push('can create objects in the public schema');
  if (reasons.length > 0) throw new UnsafeDatabaseRoleError(row.role, reasons);
}
