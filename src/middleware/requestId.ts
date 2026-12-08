import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

export const REQUEST_ID_HEADER = 'X-Request-Id';

// Solo se acepta un identificador corto y sin caracteres raros: nada del cliente llega crudo a los logs.
const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;

// Cada petición lleva un identificador: el de nginx o la app si es válido, o uno nuevo. Viaja en la respuesta
// y en los logs, para seguir un fallo de punta a punta sin exponer detalles internos.
export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.get(REQUEST_ID_HEADER);
  const id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.locals.requestId = id;
  res.setHeader(REQUEST_ID_HEADER, id);
  next();
};
