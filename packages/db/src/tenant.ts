import type { DatabaseClient } from './client';

/** The Prisma client available inside an interactive transaction. */
export type TenantTransaction = Parameters<Parameters<DatabaseClient['$transaction']>[0]>[0];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class TenantContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

/**
 * Runs `fn` inside ONE interactive transaction whose tenant context is `gymId` (TD-006).
 *
 * - The context is set with `set_config('app.current_gym_id', $1, true)`: transaction-local,
 *   so it ends at commit/rollback and never leaks to the next user of a pooled connection
 *   (safe with transaction-mode poolers).
 * - Row-Level Security on tenant tables only returns rows of this gym. Queries made OUTSIDE
 *   this helper have no context and see no tenant rows (fail closed).
 * - Call it only AFTER the request's membership has been validated (requireGymPermission).
 *   The setting itself is not a security boundary: any role can set it (see TD-006 note).
 *
 * Never set the tenant context any other way (no session-level SET; enforced by a test).
 */
export async function withTenantContext<T>(
  db: DatabaseClient,
  gymId: string,
  fn: (tx: TenantTransaction) => Promise<T>,
): Promise<T> {
  if (!UUID.test(gymId)) throw new TenantContextError('gymId must be a UUID');
  const expected = gymId.toLowerCase();
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_catalog.set_config('app.current_gym_id', ${expected}, true)`;
    const [row] = await tx.$queryRaw<{ gym_id: string | null }[]>`
      SELECT pg_catalog.current_setting('app.current_gym_id', true) AS gym_id`;
    if (row?.gym_id !== expected) {
      throw new TenantContextError('tenant context could not be established');
    }
    return fn(tx);
  });
}
