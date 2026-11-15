import { describe, expect, it } from 'vitest';
import { apiErrorSchema, readinessResponseSchema } from '../src';

describe('readinessResponseSchema', () => {
  it('accepts a healthy response', () => {
    const body = { status: 'ok', checks: { database: 'ok' } };
    expect(readinessResponseSchema.parse(body)).toEqual(body);
  });

  it('rejects unknown status values', () => {
    const result = readinessResponseSchema.safeParse({
      status: 'maybe',
      checks: { database: 'ok' },
    });
    expect(result.success).toBe(false);
  });
});

describe('apiErrorSchema', () => {
  it('requires a code and a message', () => {
    expect(apiErrorSchema.safeParse({ error: { code: 'NOT_FOUND' } }).success).toBe(false);
    expect(apiErrorSchema.safeParse({ error: { code: 'NOT_FOUND', message: 'x' } }).success).toBe(
      true,
    );
  });
});
