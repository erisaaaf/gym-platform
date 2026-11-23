import { z } from 'zod';

/**
 * Audit metadata schemas (docs/AUDIT_LOG_DESIGN.md §6). Values are computed by the SERVER;
 * API callers never send audit metadata. The database function audit_record enforces the same
 * exact key sets and types, so both layers reject unknown keys and invalid values.
 */

/** Writable in Phase 2 Step 2. All other actions are reserved and rejected by the database. */
export const WRITABLE_AUDIT_ACTIONS = ['SESSION_REVOKED', 'OTHER_SESSIONS_REVOKED'] as const;
export type WritableAuditAction = (typeof WRITABLE_AUDIT_ACTIONS)[number];

export const auditMetadataSchemas = {
  /** `current`: the revoked session is the one making the request. */
  SESSION_REVOKED: z.strictObject({ current: z.boolean() }),
  /** `count`: rows deleted by this operation (not a guarantee about sessions after commit). */
  OTHER_SESSIONS_REVOKED: z.strictObject({ count: z.number().int().min(0).max(999_999_999) }),
} as const satisfies Record<WritableAuditAction, z.ZodType>;

export type AuditMetadata<A extends WritableAuditAction> = z.infer<
  (typeof auditMetadataSchemas)[A]
>;

/** Mirrors the audit_metadata_size CHECK (bytes of the JSON text). */
export const AUDIT_METADATA_MAX_BYTES = 4096;

/** Validates server-computed metadata before it is sent to audit_record. Throws on mismatch. */
export function parseAuditMetadata<A extends WritableAuditAction>(
  action: A,
  metadata: unknown,
): AuditMetadata<A> {
  const parsed = auditMetadataSchemas[action].parse(metadata) as AuditMetadata<A>;
  if (new TextEncoder().encode(JSON.stringify(parsed)).length > AUDIT_METADATA_MAX_BYTES) {
    throw new Error('audit metadata exceeds the size limit');
  }
  return parsed;
}
