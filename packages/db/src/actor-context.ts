import type { DatabaseClient } from './client';
import type { TenantTransaction } from './tenant';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ActorContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActorContextError';
  }
}

export interface ActorContext {
  /** The authenticated user. Must come from the verified session, never from request data. */
  actorUserId: string;
  /** Optional gym context (not used by ACCOUNT-scope events). */
  gymId?: string;
}

/**
 * Runs `fn` in ONE interactive transaction with the actor (and optional gym) set as
 * transaction-local settings (`app.current_actor_id`, `app.current_gym_id`), for operations that
 * write audit events with `audit_record` (docs/AUDIT_LOG_DESIGN.md).
 *
 * The business change and the audit insert use the same `tx`, so they share one connection and
 * commit or roll back together. Settings end with the transaction (no pooled leakage).
 *
 * The actor setting is not an identity boundary: any role can set it (TD-006 note). Only pass the
 * user ID of the session that the API has authenticated.
 */
export async function withActorContext<T>(
  db: DatabaseClient,
  context: ActorContext,
  fn: (tx: TenantTransaction) => Promise<T>,
): Promise<T> {
  if (!UUID.test(context.actorUserId)) throw new ActorContextError('actorUserId must be a UUID');
  if (context.gymId !== undefined && !UUID.test(context.gymId)) {
    throw new ActorContextError('gymId must be a UUID');
  }
  const actor = context.actorUserId.toLowerCase();
  const gym = context.gymId?.toLowerCase() ?? null;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_catalog.set_config('app.current_actor_id', ${actor}, true)`;
    if (gym !== null) {
      await tx.$queryRaw`SELECT pg_catalog.set_config('app.current_gym_id', ${gym}, true)`;
    }
    const [row] = await tx.$queryRaw<{ actor: string | null; gym: string | null }[]>`
      SELECT pg_catalog.current_setting('app.current_actor_id', true) AS actor,
             NULLIF(pg_catalog.current_setting('app.current_gym_id', true), '') AS gym`;
    if (row?.actor !== actor || (row?.gym ?? null) !== gym) {
      throw new ActorContextError('actor context could not be established');
    }
    return fn(tx);
  });
}
