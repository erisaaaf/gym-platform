import type { MembershipResponse } from '@gym/validation';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accessFor } from '../../data-access/access';
import type {
  MembershipRecord,
  MembershipRepository,
} from '../../data-access/memberships.repository';
import { NotFoundError, ValidationError } from '../../lib/errors';
import type { Authorization } from '../authz/authorization';

/**
 * Read-only gym memberships (Phase 2 Step 1; T2/T4 resource; scoped access since Step 3 / M4).
 *
 * - List and by-ID: `memberships.read` (Owner and Admin), scope 'all'.
 * - `/memberships/me`: `memberships.read.self` (all five roles), scope 'self' only. The user
 *   comes only from the verified session; there is no ID in the URL to point elsewhere.
 * - Handlers have no database client: they pass the guard-issued access object to the
 *   repository, which applies the gym (tenant transaction + RLS) and the scope filter.
 * - Explicit field allow-list: no user ID, name, e-mail, session, account or 2FA data.
 * - A membership ID from another gym is indistinguishable from a non-existent one (404).
 */

const toResponse = (row: MembershipRecord): MembershipResponse => ({
  id: row.id,
  status: row.status,
  roles: row.roles.map((r) => r.role),
  joinedAt: row.joinedAt ? row.joinedAt.toISOString() : null,
  createdAt: row.createdAt.toISOString(),
});

const membershipIdSchema = z.uuid();

export function membershipRoutes(
  app: FastifyInstance,
  authz: Authorization,
  repositories: { memberships: MembershipRepository },
) {
  const { memberships } = repositories;
  const readAll = authz.requireGymAccess({ resource: 'memberships', allow: ['memberships.read'] });
  const readSelf = authz.requireGymAccess({
    resource: 'memberships',
    allow: ['memberships.read.self'],
  });

  app.get('/v1/gyms/:gymId/memberships', { preHandler: readAll }, async (request) => {
    const rows = await memberships.list(accessFor(request, readAll));
    return { memberships: rows.map(toResponse) };
  });

  // Static segment: Fastify matches it before the `:membershipId` route below.
  app.get('/v1/gyms/:gymId/memberships/me', { preHandler: readSelf }, async (request) => {
    const row = await memberships.findSelf(accessFor(request, readSelf));
    if (!row) throw new NotFoundError('Membership not found');
    return { membership: toResponse(row) };
  });

  app.get('/v1/gyms/:gymId/memberships/:membershipId', { preHandler: readAll }, async (request) => {
    const parsed = membershipIdSchema.safeParse(
      (request.params as Record<string, unknown>).membershipId,
    );
    if (!parsed.success) throw new ValidationError('membershipId must be a UUID');
    const row = await memberships.findById(accessFor(request, readAll), parsed.data);
    if (!row) throw new NotFoundError('Membership not found');
    return { membership: toResponse(row) };
  });
}
