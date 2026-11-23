import { describe, expect, it } from 'vitest';
import { parseAuditMetadata, WRITABLE_AUDIT_ACTIONS } from '../src';

describe('audit metadata (server-computed, strict)', () => {
  it('only the two session events are writable', () => {
    expect(WRITABLE_AUDIT_ACTIONS).toEqual(['SESSION_REVOKED', 'OTHER_SESSIONS_REVOKED']);
  });

  it('SESSION_REVOKED accepts exactly { current: boolean }', () => {
    expect(parseAuditMetadata('SESSION_REVOKED', { current: true })).toEqual({ current: true });
    for (const bad of [
      {},
      { current: 'yes' },
      { current: true, extra: 1 },
      { current: true, token: 'x' },
      null,
      [],
    ]) {
      expect(() => parseAuditMetadata('SESSION_REVOKED', bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('OTHER_SESSIONS_REVOKED accepts exactly { count: non-negative integer }, including 0', () => {
    expect(parseAuditMetadata('OTHER_SESSIONS_REVOKED', { count: 0 })).toEqual({ count: 0 });
    expect(parseAuditMetadata('OTHER_SESSIONS_REVOKED', { count: 7 })).toEqual({ count: 7 });
    for (const bad of [
      {},
      { count: -1 },
      { count: 1.5 },
      { count: '2' },
      { count: 1e12 },
      { count: 1, current: true },
    ]) {
      expect(
        () => parseAuditMetadata('OTHER_SESSIONS_REVOKED', bad),
        JSON.stringify(bad),
      ).toThrow();
    }
  });
});
