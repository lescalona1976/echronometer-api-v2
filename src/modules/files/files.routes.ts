import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import type { TokenClaims } from '../../shared/tokens.js';
import {
  fileAudienceSchema,
  fileCompleteSchema,
  fileFromLiveSchema,
  fileRefQuerySchema,
  fileUploadSchema,
  type FileAudienceInput,
  type FileCompleteInput,
  type FileFromLiveInput,
  type FileUploadInput,
} from './files.schema.js';
import type { FilesService } from './files.service.js';

const me = (locals: Record<string, unknown>) => (locals.auth as TokenClaims).idUser;
const targetId = (locals: Record<string, unknown>) => (locals.params as { id: string }).id;
const idParams = z.object({ id: z.guid() }).strict();

// Las subidas directas (02-MAS, 3.7; 04-TRABAJOS, 4.6), como `files.routes.ts` de eAuction. Todo con sesión: la identidad sale
// del token.
export function fileRoutes(requireAuth: RequestHandler, service: FilesService): Router {
  const router = Router();

  router.post('/uploads', requireAuth, validate(fileUploadSchema), async (_req, res) => {
    res.status(201).json(await service.requestUpload(me(res.locals), res.locals.body as FileUploadInput));
  });

  router.post('/uploads/complete', requireAuth, validate(fileCompleteSchema), async (_req, res) => {
    res.json(await service.complete(me(res.locals), res.locals.body as FileCompleteInput));
  });

  return router;
}

// Quitar la foto del caballo (se monta en `/horses`).
export function horseFileRoutes(requireAuth: RequestHandler, service: FilesService): Router {
  const router = Router();
  router.delete('/:id/photo', requireAuth, validate(idParams, 'params'), async (_req, res) => {
    res.json(await service.removeHorsePhoto(me(res.locals), targetId(res.locals)));
  });
  return router;
}

// Los archivos del trabajo, 4.6 (se monta en `/workouts`).
export function workoutFileRoutes(requireAuth: RequestHandler, service: FilesService): Router {
  const router = Router();
  router.put('/:id/files/audience', requireAuth, validate(idParams, 'params'), validate(fileAudienceSchema), async (_req, res) => {
    const { ref, audience } = res.locals.body as FileAudienceInput;
    res.json(await service.setAudience(me(res.locals), targetId(res.locals), ref, audience));
  });
  // 09-EN_VIVO: lo que ya subió en vivo.
  router.post('/:id/files/from-live', requireAuth, validate(idParams, 'params'), validate(fileFromLiveSchema), async (_req, res) => {
    res.json(await service.attachFromLive(me(res.locals), targetId(res.locals), res.locals.body as FileFromLiveInput));
  });
  router.delete('/:id/files', requireAuth, validate(idParams, 'params'), validate(fileRefQuerySchema, 'query'), async (_req, res) => {
    const { ref } = res.locals.query as { ref: string };
    res.json(await service.removeWorkoutFile(me(res.locals), targetId(res.locals), ref));
  });
  return router;
}
