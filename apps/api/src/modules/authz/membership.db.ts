import type { DatabaseClient } from '@gym/db';
import { isGymRole, type GymRole } from '@gym/permissions';
import type { MembershipResolver } from './membership';

/**
 * Database-backed membership lookup (closes M6). Calls the SECURITY DEFINER functions from the
 * tenancy_core migration, which return role names ONLY for an ACTIVE membership in an ACTIVE
 * gym. They run without a tenant context, before any gym is selected.
 *
 * Fail closed: an empty result means "no membership" (null). Database errors propagate (500),
 * never an empty answer that could be read as "no two-factor requirement".
 *
 * Limitation (documented): the functions trust the user ID passed here, which comes from the
 * verified session. They are not an identity boundary against arbitrary SQL as gym_app.
 */
export function createDbMembershipResolver(db: DatabaseClient): MembershipResolver {
  const toRoles = (value: unknown): GymRole[] =>
    Array.isArray(value) ? value.filter(isGymRole) : [];

  return {
    async activeGymRoles(userId, gymId) {
      const rows = await db.$queryRaw<{ roles: unknown }[]>`
        SELECT public.auth_active_gym_roles(${userId}::uuid, ${gymId}::uuid)::text[] AS roles`;
      const roles = toRoles(rows[0]?.roles);
      return roles.length > 0 ? roles : null;
    },
    async activeRolesInAnyGym(userId) {
      const rows = await db.$queryRaw<{ roles: unknown }[]>`
        SELECT public.auth_active_roles_any_gym(${userId}::uuid)::text[] AS roles`;
      return toRoles(rows[0]?.roles);
    },
  };
}
