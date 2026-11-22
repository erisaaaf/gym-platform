import type { DatabaseClient } from '@gym/db';
import type { FastifyInstance } from 'fastify';
import { describePermissions, type SessionGuard } from './authorization';

/**
 * GET /v1/platform/me/permissions: the signed-in Super Admin app user's platform permissions.
 * For UI decisions only (what to show); every action is re-authorized on the server.
 */
export function authzRoutes(
  app: FastifyInstance,
  requireSession: SessionGuard,
  db: DatabaseClient,
) {
  app.get(
    '/v1/platform/me/permissions',
    { preHandler: requireSession('platform') },
    async (request) => {
      const userId = request.authSession!.userId;
      const admin = await db.platformAdmin.findUnique({
        where: { userId },
        select: { userId: true },
      });
      return describePermissions({ userId, platformRoles: admin ? ['SUPER_ADMIN'] : [] });
    },
  );
}
