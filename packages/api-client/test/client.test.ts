import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient } from '../src';

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createApiClient', () => {
  it('calls the right URL and returns parsed data', async () => {
    const fetch = vi.fn(async () => jsonResponse(200, { status: 'ok' }));
    const client = createApiClient({ baseUrl: 'http://api.test/', fetch });

    await expect(client.health.liveness()).resolves.toEqual({ status: 'ok' });
    expect(fetch).toHaveBeenCalledWith('http://api.test/health', expect.any(Object));
  });

  it('turns API error bodies into ApiError with code and requestId', async () => {
    const fetch = vi.fn(async () =>
      jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'Nope', requestId: 'req-1' } }),
    );
    const client = createApiClient({ baseUrl: 'http://api.test', fetch });

    const error = await client.health.liveness().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: 'NOT_FOUND', requestId: 'req-1' });
  });

  it('reports network failures as status 0', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const client = createApiClient({ baseUrl: 'http://api.test', fetch });

    await expect(client.health.liveness()).rejects.toMatchObject({
      status: 0,
      code: 'NETWORK_ERROR',
    });
  });

  it('rejects responses that do not match the schema', async () => {
    const fetch = vi.fn(async () => jsonResponse(200, { status: 'weird' }));
    const client = createApiClient({ baseUrl: 'http://api.test', fetch });

    await expect(client.health.liveness()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('returns an unavailable readiness result on 503 instead of throwing', async () => {
    const fetch = vi.fn(async () =>
      jsonResponse(503, { error: { code: 'SERVICE_UNAVAILABLE', message: 'db down' } }),
    );
    const client = createApiClient({ baseUrl: 'http://api.test', fetch });

    await expect(client.health.readiness()).resolves.toEqual({
      status: 'unavailable',
      checks: { database: 'unavailable' },
    });
  });
});
