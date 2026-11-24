// createPrismaClient is NOT exported here: it lives in the `@gym/db/client` entry point, which
// only server.ts, operator scripts and tests may import (security review path d).
export {
  assertRestrictedRuntimeRole,
  checkDatabaseConnection,
  UnsafeDatabaseRoleError,
} from './client';
export type { DatabaseClient } from './client';
export { TenantContextError, withTenantContext } from './tenant';
export type { TenantTransaction } from './tenant';
export { ActorContextError, withActorContext } from './actor-context';
export type { ActorContext } from './actor-context';
