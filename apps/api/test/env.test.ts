import { describe, expect, it } from 'vitest';
import { InvalidEnvironmentError, loadEnv } from '../src/config/env';

const valid = {
  DATABASE_URL: 'postgresql://gym_app:pw@localhost:5432/gym_platform',
  API_PUBLIC_URL: 'http://localhost:4000',
  BETTER_AUTH_SECRET: 'a'.repeat(16) + 'B'.repeat(16) + '0123456789',
};

describe('loadEnv', () => {
  it('applies safe defaults', () => {
    const env = loadEnv(valid);
    expect(env).toMatchObject({ NODE_ENV: 'development', PORT: 4000, CORS_ORIGINS: [] });
  });

  it('parses a comma-separated CORS origin list', () => {
    const env = loadEnv({ ...valid, CORS_ORIGINS: 'http://a.test, http://b.test,' });
    expect(env.CORS_ORIGINS).toEqual(['http://a.test', 'http://b.test']);
  });

  it('fails fast and lists every problem', () => {
    try {
      loadEnv({ PORT: 'not-a-number', CORS_ORIGINS: 'not a url' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidEnvironmentError);
      const message = (error as Error).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('PORT');
      expect(message).toContain('CORS_ORIGINS');
    }
  });

  it('rejects short or placeholder auth secrets', () => {
    expect(() => loadEnv({ ...valid, BETTER_AUTH_SECRET: 'short' })).toThrow(/BETTER_AUTH_SECRET/);
    expect(() =>
      loadEnv({ ...valid, BETTER_AUTH_SECRET: 'change-me-change-me-change-me-change-me' }),
    ).toThrow(/placeholder/);
  });

  it('parses trusted origins and proxies', () => {
    const env = loadEnv({
      ...valid,
      APP_TRUSTED_ORIGINS: 'http://localhost:3000',
      PLATFORM_TRUSTED_ORIGINS: 'http://localhost:3001',
      TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24',
    });
    expect(env.APP_TRUSTED_ORIGINS).toEqual(['http://localhost:3000']);
    expect(env.PLATFORM_TRUSTED_ORIGINS).toEqual(['http://localhost:3001']);
    expect(env.TRUSTED_PROXIES).toEqual(['127.0.0.1', '10.0.0.0/24']);
  });

  it('rejects non-PostgreSQL database URLs', () => {
    expect(() => loadEnv({ DATABASE_URL: 'mysql://user@localhost/db' })).toThrow(/postgresql/);
  });
});
