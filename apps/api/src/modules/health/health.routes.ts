import type { LivenessResponse, ReadinessResponse } from '@gym/validation';
import type { FastifyInstance } from 'fastify';

export interface HealthDependencies {
  /** Resolves when the database is reachable; rejects otherwise. */
  checkDatabase: () => Promise<void>;
  /** Maximum time the readiness probe waits for the database. */
  readinessTimeoutMs?: number;
}

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Health endpoints for load balancers, uptime monitors and the apps.
 * Unversioned on purpose: they are infrastructure, not part of the public business API.
 */
export function healthRoutes(app: FastifyInstance, deps: HealthDependencies) {
  const timeoutMs = deps.readinessTimeoutMs ?? 2_000;

  app.get('/health', async (): Promise<LivenessResponse> => ({ status: 'ok' }));

  app.get('/health/ready', async (request, reply): Promise<ReadinessResponse> => {
    try {
      await withTimeout(deps.checkDatabase(), timeoutMs);
      return { status: 'ok', checks: { database: 'ok' } };
    } catch (error) {
      request.log.warn({ err: error }, 'Readiness check failed: database unavailable');
      void reply.status(503);
      return { status: 'unavailable', checks: { database: 'unavailable' } };
    }
  });
}
