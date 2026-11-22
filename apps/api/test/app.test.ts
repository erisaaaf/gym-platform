import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app';
import { ForbiddenError } from '../src/lib/errors';

const ALLOWED_ORIGIN = 'http://localhost:3000';

async function makeApp(checkDatabase: () => Promise<void> = async () => {}) {
  return buildApp({ logger: false, corsOrigins: [ALLOWED_ORIGIN] }, { checkDatabase });
}

describe('API application', () => {
  let app: App | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  describe('GET /health', () => {
    it('returns ok without touching the database', async () => {
      let dbCalled = false;
      app = await makeApp(async () => {
        dbCalled = true;
      });
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
      expect(dbCalled).toBe(false);
    });
  });

  describe('GET /health/ready', () => {
    it('returns 200 when the database is reachable', async () => {
      app = await makeApp(async () => {});
      const res = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok', checks: { database: 'ok' } });
    });

    it('returns 503 when the database check fails', async () => {
      app = await makeApp(async () => {
        throw new Error('connection refused');
      });
      const res = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: 'unavailable', checks: { database: 'unavailable' } });
    });

    it('returns 503 when the database check hangs', async () => {
      app = await buildApp(
        { logger: false, corsOrigins: [] },
        { checkDatabase: () => new Promise(() => {}), readinessTimeoutMs: 50 },
      );
      const res = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(res.statusCode).toBe(503);
    });
  });

  describe('error format', () => {
    it('returns the standard error body and a request id for unknown routes', async () => {
      app = await makeApp();
      const res = await app.inject({ method: 'GET', url: '/does-not-exist' });
      expect(res.statusCode).toBe(404);
      const body = res.json();
      expect(body.error.code).toBe('NOT_FOUND');
      expect(body.error.requestId).toBe(res.headers['x-request-id']);
    });

    it('maps AppError subclasses to their status and code', async () => {
      app = await makeApp();
      app.get(
        '/forbidden-probe',
        { config: { access: 'public', reason: 'test-only route for the error handler' } },
        async () => {
          throw new ForbiddenError();
        },
      );
      const res = await app.inject({ method: 'GET', url: '/forbidden-probe' });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    });

    it('hides internal error details from clients', async () => {
      app = await makeApp();
      app.get(
        '/boom',
        { config: { access: 'public', reason: 'test-only route for the error handler' } },
        async () => {
          throw new Error('secret connection string leaked');
        },
      );
      const res = await app.inject({ method: 'GET', url: '/boom' });
      expect(res.statusCode).toBe(500);
      expect(res.json().error).toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      });
      expect(res.body).not.toContain('secret');
    });

    it('rejects malformed JSON with a 400 in the standard format', async () => {
      app = await makeApp();
      app.post(
        '/echo',
        { config: { access: 'public', reason: 'test-only route for the error handler' } },
        async (request) => request.body,
      );
      const res = await app.inject({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'application/json' },
        payload: '{not json',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toEqual(expect.any(String));
    });
  });

  describe('request ids', () => {
    it('ignores client-supplied request ids', async () => {
      app = await makeApp();
      const res = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { 'x-request-id': 'attacker-chosen' },
      });
      expect(res.headers['x-request-id']).not.toBe('attacker-chosen');
    });
  });

  describe('security headers and CORS', () => {
    it('sets security headers', async () => {
      app = await makeApp();
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['strict-transport-security']).toBeDefined();
    });

    it('allows configured browser origins', async () => {
      app = await makeApp();
      const res = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { origin: ALLOWED_ORIGIN },
      });
      expect(res.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    });

    it('does not allow unknown browser origins', async () => {
      app = await makeApp();
      const res = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { origin: 'https://evil.example' },
      });
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });
});
