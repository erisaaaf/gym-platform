import type { ApiErrorBody } from '@gym/validation';
import type { FastifyError, FastifyInstance } from 'fastify';
import { AppError } from '../lib/errors';

function errorBody(
  code: string,
  message: string,
  requestId: string,
  details?: unknown,
): ApiErrorBody {
  return { error: { code, message, requestId, ...(details === undefined ? {} : { details }) } };
}

/**
 * One consistent error format for every endpoint (see @gym/validation apiErrorSchema).
 * Internal error details are logged but never sent to clients.
 */
export function registerErrorHandling(app: FastifyInstance) {
  app.setNotFoundHandler((request, reply) => {
    void reply.status(404).send(errorBody('NOT_FOUND', 'Route not found', request.id));
  });

  app.setErrorHandler((error: FastifyError | AppError, request, reply) => {
    if (error instanceof AppError) {
      if (error.statusCode >= 500) request.log.error({ err: error }, error.message);
      return reply
        .status(error.statusCode)
        .send(errorBody(error.code, error.message, request.id, error.details));
    }

    // Fastify's own schema validation errors.
    if ('validation' in error && error.validation) {
      return reply
        .status(400)
        .send(
          errorBody('VALIDATION_ERROR', 'Request validation failed', request.id, error.validation),
        );
    }

    // Client errors raised by Fastify itself (malformed JSON, payload too large, ...).
    const status = 'statusCode' in error ? error.statusCode : undefined;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply
        .status(status)
        .send(errorBody(error.code ?? 'BAD_REQUEST', error.message, request.id));
    }

    request.log.error({ err: error }, 'Unhandled error');
    return reply
      .status(500)
      .send(errorBody('INTERNAL_ERROR', 'An unexpected error occurred', request.id));
  });
}
