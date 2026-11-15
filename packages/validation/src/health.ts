import { z } from 'zod';

/** GET /health: liveness. The process is up. Never touches dependencies. */
export const livenessResponseSchema = z.object({
  status: z.literal('ok'),
});

/** GET /health/ready: readiness. The API can serve traffic (database reachable). */
export const readinessResponseSchema = z.object({
  status: z.enum(['ok', 'unavailable']),
  checks: z.object({
    database: z.enum(['ok', 'unavailable']),
  }),
});

export type LivenessResponse = z.infer<typeof livenessResponseSchema>;
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;
