import type { GymRole } from '@gym/permissions';

/**
 * The ONLY source of a user's gym roles. Implemented on the database when the tenancy
 * tables exist (next Phase 2 step). Implementations must return roles only for an ACTIVE
 * membership in an ACTIVE gym.
 */
export interface MembershipResolver {
  /** Roles of the user in this gym, or null if there is no active membership/active gym. */
  activeGymRoles(userId: string, gymId: string): Promise<readonly GymRole[] | null>;
  /** Roles across ALL of the user's active memberships (account-wide rules, TD-029). */
  activeRolesInAnyGym(userId: string): Promise<readonly GymRole[]>;
}

/** Deny-by-default resolver used until gym memberships exist in the database. */
export const noMembershipResolver: MembershipResolver = {
  activeGymRoles: async () => null,
  activeRolesInAnyGym: async () => [],
};
