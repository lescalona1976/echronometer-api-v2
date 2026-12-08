import { Router, type RequestHandler } from 'express';
import { validate } from '../../middleware/validate.js';
import type { TokenClaims } from '../../shared/tokens.js';
import {
  changesQuerySchema,
  horseParamsSchema,
  horseUserParamsSchema,
  legacyParamsSchema,
  marksSchema,
  putHorseSchema,
  setAccessSchema,
  shareLinkSchema,
  tokenParamsSchema,
  type ChangesQuery,
  type MarksInput,
  type PutHorseInput,
  type SetAccessInput,
  type ShareLinkInput,
} from './horses.schema.js';
import type { HorsesService } from './horses.service.js';

export type HorseRouteDependencies = { requireAuth: RequestHandler; service: HorsesService };

const me = (locals: Record<string, unknown>) => (locals.auth as TokenClaims).idUser;
const horseParams = (locals: Record<string, unknown>) => locals.params as { id: string };

// Los caballos (03-CABALLOS, 4.2 a 4.10). nginx quita `/v2` y aquí se montan en `/horses`. Todo con sesión.
export function horseRoutes({ requireAuth, service }: HorseRouteDependencies): Router {
  const router = Router();
  router.use(requireAuth);

  router.put('/:id', validate(horseParamsSchema, 'params'), validate(putHorseSchema), async (_req, res) => {
    const result = await service.putHorse(me(res.locals), horseParams(res.locals).id, res.locals.body as PutHorseInput);
    res.status(result.status).json(result.body);
  });

  router.put('/:id/me', validate(horseParamsSchema, 'params'), validate(marksSchema), async (_req, res) => {
    res.json(await service.updateMarks(me(res.locals), horseParams(res.locals).id, res.locals.body as MarksInput));
  });

  router.delete('/:id/me', validate(horseParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.removeMine(me(res.locals), horseParams(res.locals).id));
  });

  router.get('/:id/impact', validate(horseParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.impact(me(res.locals), horseParams(res.locals).id));
  });

  router.delete('/:id', validate(horseParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.deleteHorse(me(res.locals), horseParams(res.locals).id));
  });

  router.get('/:id/users', validate(horseParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.listUsers(me(res.locals), horseParams(res.locals).id));
  });

  router.put('/:id/users/:idUser', validate(horseUserParamsSchema, 'params'), validate(setAccessSchema), async (_req, res) => {
    const { id, idUser } = res.locals.params as { id: string; idUser: string };
    res.json(await service.setAccess(me(res.locals), id, idUser, res.locals.body as SetAccessInput));
  });

  router.delete('/:id/users/:idUser', validate(horseUserParamsSchema, 'params'), async (_req, res) => {
    const { id, idUser } = res.locals.params as { id: string; idUser: string };
    res.json(await service.removeUser(me(res.locals), id, idUser));
  });

  router.post('/:id/share-links', validate(horseParamsSchema, 'params'), validate(shareLinkSchema), async (_req, res) => {
    res.status(201).json(await service.createShareLink(me(res.locals), horseParams(res.locals).id, res.locals.body as ShareLinkInput));
  });

  return router;
}

// Recibir un caballo por enlace (4.11 y 4.12), en `/share-links`. Los viejos van antes, para que `legacy` no se lea como código.
export function shareLinkRoutes({ requireAuth, service }: HorseRouteDependencies): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/legacy/:ref', validate(legacyParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.previewLegacyLink(me(res.locals), (res.locals.params as { ref: string }).ref));
  });

  router.post('/legacy/:ref/accept', validate(legacyParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.acceptLegacyLink(me(res.locals), (res.locals.params as { ref: string }).ref));
  });

  router.get('/:token', validate(tokenParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.previewShareLink(me(res.locals), (res.locals.params as { token: string }).token));
  });

  router.post('/:token/accept', validate(tokenParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.acceptShareLink(me(res.locals), (res.locals.params as { token: string }).token));
  });

  return router;
}

// La sincronización (4.1), en `/sync`.
export function syncRoutes({ requireAuth, service }: HorseRouteDependencies): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/changes', validate(changesQuerySchema, 'query'), async (_req, res) => {
    res.json(await service.changes(me(res.locals), res.locals.query as ChangesQuery));
  });

  return router;
}
