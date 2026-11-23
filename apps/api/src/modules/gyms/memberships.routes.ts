import { withTenantContext, type DatabaseClient } from '@gym/db';
import type { MembershipResponse } from '@gym/validation';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NotFoundError, ValidationError } from '../../lib/errors';
import type { Authorization } from '../authz/authorization';

/**
 * Read-only gym memberships (Phase 2 Step 1; T2/T4 resource).
 *
 * - Guarded by requireGymPermission('memberships.read') (Owner and Admin only).
 * - Data is read through withTenantContext, using the gym ID the guard validated, so
 *   Row-Level Security limits every query to that gym.
 * - Explicit field allow-list: no user ID, name, e-mail, session, account or 2FA data.
 * - A membership ID from another gym is indistinguishable from a non-existent one (404).
 */

const MEMBERSHIP_SELECT = {
  id: true,
  status: true,
  joinedAt: true,
  createdAt: true,
  roles: { select: { role: true }, orderBy: { role: 'asc' } },
} as const;

type MembershipRow = {
  id: string;
  status: MembershipResponse['status'];
  joinedAt: Date | null;
  createdAt: Date;
  roles: { role: MembershipResponse['roles'][number] }[];
};

const toResponse = (row: MembershipRow): MembershipResponse => ({
  id: row.id,
  status: row.status,
  roles: row.roles.map((r) => r.role),
  joinedAt: row.joinedAt ? row.joinedAt.toISOString() : null,
  createdAt: row.createdAt.toISOString(),
});

const membershipIdSchema = z.uuid();

/** The gym validated by requireGymPermission. Never read the gym ID from anywhere else. */
function verifiedGymId(request: FastifyRequest): string {
  const gymId = request.principal?.gym?.gymId;
  if (!gymId) throw new Error('requireGymPermission must run before this handler');
  return gymId;
}

export function membershipRoutes(app: FastifyInstance, authz: Authorization, db: DatabaseClient) {
  const guard = authz.requireGymPermission('memberships.read');

  app.get('/v1/gyms/:gymId/memberships', { preHandler: guard }, async (request) => {
    const rows = await withTenantContext(db, verifiedGymId(request), (tx) =>
      tx.gymMembership.findMany({
        select: MEMBERSHIP_SELECT,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    );
    return { memberships: rows.map(toResponse) };
  });

  app.get('/v1/gyms/:gymId/memberships/:membershipId', { preHandler: guard }, async (request) => {
    const parsed = membershipIdSchema.safeParse(
      (request.params as Record<string, unknown>).membershipId,
    );
    if (!parsed.success) throw new ValidationError('membershipId must be a UUID');
    const row = await withTenantContext(db, verifiedGymId(request), (tx) =>
      tx.gymMembership.findFirst({ where: { id: parsed.data }, select: MEMBERSHIP_SELECT }),
    );
    if (!row) throw new NotFoundError('Membership not found');
    return { membership: toResponse(row) };
  });
}
