import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { AppError } from '../core/errors.js';

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new AppError('NOT_FOUND', 'Resource not found'));
};

// Embudo único: todo error sale con la misma forma, y un fallo interno nunca revela detalles.
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, req, res, _next) => {
    if (error instanceof AppError) {
      res.status(error.status).json({
        error: { code: error.code, message: error.message, details: error.details },
      });
      return;
    }

    // El JSON mal formado llega de body-parser como un error con status 400.
    if (isBadRequestFromParser(error)) {
      res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'Invalid request body' } });
      return;
    }

    // El id de la petición va al log, no a la respuesta: el cliente ya lo tiene en la cabecera.
    logger.error({ err: error, method: req.method, path: req.path, requestId: res.locals.requestId }, 'Unhandled error');
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  };
}

function isBadRequestFromParser(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && status >= 400 && status < 500;
}
