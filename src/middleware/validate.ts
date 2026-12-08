import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';
import { AppError } from '../core/errors.js';

type RequestPart = 'body' | 'query' | 'params';

// Valida una parte de la petición. Los esquemas se escriben con `.strict()`: una clave
// desconocida es un error. La 1.0 las borraba en silencio, y eso escondía defectos.
export function validate(schema: ZodType, part: RequestPart = 'body'): RequestHandler {
  return (req, res, next) => {
    const result = schema.safeParse(req[part]);
    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      next(new AppError('VALIDATION_FAILED', 'Invalid request', details));
      return;
    }

    // En Express 5, `req.query` es solo lectura: el dato ya validado va en `res.locals`.
    res.locals[part] = result.data;
    next();
  };
}
