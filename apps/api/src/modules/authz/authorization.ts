import type { DatabaseClient } from '@gym/db';
import {
  authorizeGym,
  authorizePlatform,
  gymPermissionsFor,
  gymRolesRequireTwoFactor,
  isGymPermission,
  isGymRole,
  isPlatformPermission,
  isScopedPermission,
  platformPermissionsFor,
  type GymPermission,
  type PlatformPermission,
  type Principal,
} from '@gym/permissions';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createGymAccessGuards, type VerifiedGymMember } from '../../data-access/access';
import { AppError, ForbiddenError, UnauthorizedError } from '../../lib/errors';
import { markGuard } from '../../lib/route-access';
import type { AuthSurface } from '../auth/auth';
import { TwoFactorEnrolmentRequiredError } from '../auth/auth.routes';
import { noMembershipResolver, type MembershipResolver } from './membership';

export { noMembershipResolver, type MembershipResolver } from './membership';

/**
 * Server-side authorization (TD-009) on top of the existing authentication.
 *
 * - Identity comes only from the verified session (request.authSession).
 * - Platform roles come only from the database (platform_admins).
 * - Gym roles come only from the MembershipResolver (active membership in an active gym).
 *   Until the tenancy tables exist the default resolver returns "no membership", so every
 *   gym permission is denied.
 * - The gym ID comes only from the URL path and must be a UUID. Headers, query strings and
 *   bodies are never consulted for gym ID or roles.
 */

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export class InvalidGymContextError extends AppError {
  constructor() {
    super(400, 'INVALID_GYM_CONTEXT', 'A valid gym ID is required in the request path');
  }
}

/** Thrown at startup when a route tries to authorize with a scoped permission (M4). */
export class ScopedPermissionGuardError extends Error {
  constructor(permission: string) {
    super(
      `"${permission}" is a scoped permission (self/assigned/own/shared). It cannot authorize a ` +
        'route on its own because nothing would force the query to be filtered. Use ' +
        'requireGymAccess (data-access/access.ts) with a scoped repository instead.',
    );
    this.name = 'ScopedPermissionGuardError';
  }
}

export type SessionGuard = (surface: AuthSurface) => (request: FastifyRequest) => Promise<void>;

export interface AuthorizationDeps {
  db: DatabaseClient;
  requireSession: SessionGuard;
  membershipResolver?: MembershipResolver;
}

const gymIdSchema = z.uuid();

/** A generic message: never reveal whether the gym exists or which permission was missing. */
const forbidden = () => new ForbiddenError();

export function createAuthorization(deps: AuthorizationDeps) {
  const resolver = deps.membershipResolver ?? noMembershipResolver;

  async function platformRolesOf(userId: string): Promise<Principal['platformRoles']> {
    const admin = await deps.db.platformAdmin.findUnique({
      where: { userId },
      select: { userId: true },
    });
    return admin ? ['SUPER_ADMIN'] : [];
  }

  function sessionOf(request: FastifyRequest) {
    if (!request.authSession) throw new UnauthorizedError();
    return request.authSession;
  }

  /** Guard: platform (Super Admin) permission, on the platform surface only. */
  function requirePlatformPermission(permission: PlatformPermission) {
    if (!isPlatformPermission(permission)) {
      throw new Error(`Unknown platform permission: ${permission}`);
    }
    const requireSession = deps.requireSession('platform');
    return markGuard('platform-permission', async (request: FastifyRequest) => {
      await requireSession(request);
      const session = sessionOf(request);
      const principal: Principal = {
        userId: session.userId,
        platformRoles: await platformRolesOf(session.userId),
      };
      if (!authorizePlatform(principal, permission).allowed) throw forbidden();
      request.principal = principal;
    });
  }

  const requireAppSession = deps.requireSession('app');

  /**
   * Shared by both gym guards: app-surface session, `:gymId` from the path (UUID, lower case),
   * an ACTIVE membership in an ACTIVE gym (database resolver), and the TD-029 per-gym 2FA rule.
   */
  async function verifyGymMember(request: FastifyRequest): Promise<VerifiedGymMember> {
    await requireAppSession(request);
    const session = sessionOf(request);
    const params = (request.params ?? {}) as Record<string, unknown>;
    const parsed = gymIdSchema.safeParse(params.gymId);
    if (!parsed.success) throw new InvalidGymContextError();
    const gymId = parsed.data.toLowerCase();

    const roles = await resolver.activeGymRoles(session.userId, gymId);
    if (!roles) throw forbidden();
    const knownRoles = roles.filter(isGymRole);

    // TD-029, second layer: the session guard already applies the rule account-wide;
    // this re-checks against the roles held in THIS gym, so a privileged role can never be
    // exercised without 2FA even if the account-wide lookup were wrong.
    if (!session.twoFactorEnabled && gymRolesRequireTwoFactor(knownRoles)) {
      throw new TwoFactorEnrolmentRequiredError();
    }
    return { userId: session.userId, gymId, roles: knownRoles };
  }

  /**
   * Guard: an UNSCOPED gym permission for the gym in the `:gymId` path parameter, on the
   * app surface (dashboard + mobile). Platform roles do not apply.
   * Scoped permissions are refused at startup (M4): use requireGymAccess for those.
   */
  function requireGymPermission(permission: GymPermission) {
    if (!isGymPermission(permission)) throw new Error(`Unknown gym permission: ${permission}`);
    if (isScopedPermission(permission)) throw new ScopedPermissionGuardError(permission);
    return markGuard('gym-permission', async (request: FastifyRequest) => {
      const member = await verifyGymMember(request);
      const principal: Principal = {
        userId: member.userId,
        platformRoles: [],
        gym: { gymId: member.gymId, roles: member.roles },
      };
      if (!authorizeGym(principal, member.gymId, permission).allowed) throw forbidden();
      request.principal = principal;
    });
  }

  /**
   * Guard for scoped data access (M4): issues a trusted access object for the repositories.
   * See data-access/access.ts.
   */
  const requireGymAccess = createGymAccessGuards(verifyGymMember, (guard) =>
    markGuard('gym-access', guard),
  );

  return { requirePlatformPermission, requireGymPermission, requireGymAccess };
}

export type Authorization = ReturnType<typeof createAuthorization>;

/** What the caller may do, for UI decisions only. The server re-checks on every request. */
export function describePermissions(principal: Principal) {
  return {
    platform: [...platformPermissionsFor(principal.platformRoles)].sort(),
    gym: principal.gym
      ? {
          gymId: principal.gym.gymId,
          roles: [...principal.gym.roles],
          permissions: [...gymPermissionsFor(principal.gym.roles)].sort(),
        }
      : null,
  };
}
