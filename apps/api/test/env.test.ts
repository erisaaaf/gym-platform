import { describe, expect, it } from 'vitest';
import { InvalidEnvironmentError, loadEnv } from '../src/config/env';

const valid = {
  DATABASE_URL: 'postgresql://gym_app:pw@localhost:5432/gym_platform',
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

  it('rejects non-PostgreSQL database URLs', () => {
    expect(() => loadEnv({ DATABASE_URL: 'mysql://user@localhost/db' })).toThrow(/postgresql/);
  });
});
