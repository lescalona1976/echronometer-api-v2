import { Router, type RequestHandler } from 'express';
import { validate } from '../../middleware/validate.js';
import type { TokenClaims } from '../../shared/tokens.js';
import { fileCompleteSchema, fileUploadSchema, type FileCompleteInput, type FileUploadInput } from './files.schema.js';
import type { FilesService } from './files.service.js';

// Las subidas directas (02-MAS, 3.7), como `files.routes.ts` de eAuction. Todo con sesión: la identidad sale del token.
export function fileRoutes(requireAuth: RequestHandler, service: FilesService): Router {
  const router = Router();

  router.post('/uploads', requireAuth, validate(fileUploadSchema), async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    res.status(201).json(await service.requestUpload(idUser, res.locals.body as FileUploadInput));
  });

  router.post('/uploads/complete', requireAuth, validate(fileCompleteSchema), async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    res.json(await service.complete(idUser, res.locals.body as FileCompleteInput));
  });

  return router;
}
