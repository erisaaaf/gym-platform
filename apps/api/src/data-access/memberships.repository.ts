import { withTenantContext, type DatabaseClient } from '@gym/db';
import { assertIssued, type GymAccess, type ScopeOf, type SelfScope } from './access';

/**
 * Gym memberships (Phase 2 Step 1 resource, scoped in Step 3 / M4).
 *
 * Every method:
 *  1. checks the access object (`assertIssued`: genuine, right resource, allowed scope);
 *  2. opens its own tenant transaction for `access.gymId` (Row-Level Security limits every
 *     query to that gym);
 *  3. builds the gym + scope filter itself (`whereFor`) and combines it with the caller's
 *     condition using AND, so a caller condition can narrow the result but never widen it.
 * Handlers never receive the database client.
 */

const MEMBERSHIP_SELECT = {
  id: true,
  status: true,
  joinedAt: true,
  createdAt: true,
  roles: { select: { role: true }, orderBy: { role: 'asc' } },
} as const;

export interface MembershipRecord {
  id: string;
  status: 'INVITED' | 'ACTIVE' | 'DISABLED';
  joinedAt: Date | null;
  createdAt: Date;
  roles: { role: 'OWNER' | 'ADMIN' | 'RECEPTIONIST' | 'TRAINER' | 'MEMBER' }[];
}

type MembershipScope = ScopeOf<'memberships'>;

/** The ONLY place where a membership scope becomes a filter. Exhaustive by construction. */
function scopeFilter(scope: MembershipScope): { userId?: string } {
  switch (scope.kind) {
    case 'all':
      return {};
    case 'self':
      return { userId: scope.userId };
    default: {
      const unhandled: never = scope;
      throw new Error(`Unhandled membership scope: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Gym + scope. The gym is applied twice on purpose (TD-006 layer 2): explicitly here, and by
 * Row-Level Security inside the tenant transaction opened for the same gym.
 */
const whereFor = (access: GymAccess<'memberships'>) => ({
  gymId: access.gymId,
  ...scopeFilter(access.scope),
});

export function createMembershipRepository(db: DatabaseClient) {
  return Object.freeze({
    /** Memberships of the gym visible under this scope. */
    async list(access: GymAccess<'memberships'>): Promise<MembershipRecord[]> {
      assertIssued(access, 'memberships');
      const scoped = whereFor(access);
      return withTenantContext(db, access.gymId, (tx) =>
        tx.gymMembership.findMany({
          where: { AND: [scoped] },
          select: MEMBERSHIP_SELECT,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      );
    },

    /** One membership by ID, or null if it is not visible under this scope (or another gym's). */
    async findById(
      access: GymAccess<'memberships'>,
      membershipId: string,
    ): Promise<MembershipRecord | null> {
      assertIssued(access, 'memberships');
      const scoped = whereFor(access);
      return withTenantContext(db, access.gymId, (tx) =>
        tx.gymMembership.findFirst({
          where: { AND: [scoped, { id: membershipId }] },
          select: MEMBERSHIP_SELECT,
        }),
      );
    },

    /** The caller's own membership in the access object's gym. Self scope only. */
    async findSelf(access: GymAccess<'memberships', SelfScope>): Promise<MembershipRecord | null> {
      assertIssued(access, 'memberships', ['self']);
      const scoped = whereFor(access);
      return withTenantContext(db, access.gymId, (tx) =>
        tx.gymMembership.findFirst({ where: { AND: [scoped] }, select: MEMBERSHIP_SELECT }),
      );
    },
  });
}

export type MembershipRepository = ReturnType<typeof createMembershipRepository>;
