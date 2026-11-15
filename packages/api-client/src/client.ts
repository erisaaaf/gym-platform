import {
  apiErrorSchema,
  livenessResponseSchema,
  readinessResponseSchema,
  type LivenessResponse,
  type ReadinessResponse,
} from '@gym/validation';
import type { z } from 'zod';

/** Thrown for any non-2xx response or unreachable API. */
export class ApiError extends Error {
  /** HTTP status, or 0 when the API could not be reached. */
  readonly status: number;
  /** Stable error code from the API error body, e.g. `NOT_FOUND`. */
  readonly code: string;
  readonly requestId: string | undefined;

  constructor(message: string, status: number, code: string, requestId?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export interface ApiClientOptions {
  /** Base URL of the API, e.g. `http://localhost:4000`. */
  baseUrl: string;
  /** Injected for tests and for platform-specific fetch implementations. */
  fetch?: typeof globalThis.fetch;
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
}

export function createApiClient({
  baseUrl,
  fetch = globalThis.fetch,
  timeoutMs = 10_000,
}: ApiClientOptions) {
  const root = baseUrl.replace(/\/+$/, '');

  async function request<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${root}${path}`, {
        ...init,
        headers: { accept: 'application/json', ...init?.headers },
        signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new ApiError(
        `API unreachable: ${cause instanceof Error ? cause.message : String(cause)}`,
        0,
        'NETWORK_ERROR',
      );
    }

    const body: unknown = await response.json().catch(() => undefined);

    if (!response.ok) {
      const parsed = apiErrorSchema.safeParse(body);
      if (parsed.success) {
        const { code, message, requestId } = parsed.data.error;
        throw new ApiError(message, response.status, code, requestId);
      }
      throw new ApiError(`Unexpected ${response.status} response`, response.status, 'UNKNOWN');
    }

    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError(
        'API response did not match the expected shape',
        response.status,
        'INVALID_RESPONSE',
      );
    }
    return parsed.data;
  }

  return {
    health: {
      /** Is the API process up? */
      liveness: (): Promise<LivenessResponse> => request('/health', livenessResponseSchema),
      /**
       * Can the API serve traffic? The API answers 503 with a readiness body when a
       * dependency is down; that is reported as `unavailable` instead of thrown.
       */
      readiness: async (): Promise<ReadinessResponse> => {
        try {
          return await request('/health/ready', readinessResponseSchema);
        } catch (error) {
          if (error instanceof ApiError && error.status === 503) {
            return { status: 'unavailable', checks: { database: 'unavailable' } };
          }
          throw error;
        }
      },
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
