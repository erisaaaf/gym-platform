import { z } from 'zod';

/**
 * The single error format returned by every API endpoint.
 * `code` is stable and machine-readable; `message` is for humans and may change.
 */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    details: z.unknown().optional(),
  }),
});

export type ApiErrorBody = z.infer<typeof apiErrorSchema>;
