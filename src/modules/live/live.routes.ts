import { Router, type RequestHandler } from 'express';
import { validate } from '../../middleware/validate.js';
import type { TokenClaims } from '../../shared/tokens.js';
import { endLiveSchema, liveParamsSchema, putLiveSchema, type EndLiveInput, type PutLiveInput } from './live.schema.js';
import type { LiveService } from './live.service.js';

const me = (locals: Record<string, unknown>) => (locals.auth as TokenClaims).idUser;
const liveId = (locals: Record<string, unknown>) => (locals.params as { id: string }).id;

// La transmisión en vivo (09-EN_VIVO). Todo con sesión: la identidad sale del token.
export function liveRoutes(requireAuth: RequestHandler, service: LiveService): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/', async (_req, res) => {
    res.json(await service.list(me(res.locals)));
  });

  router.get('/:id', validate(liveParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.watch(me(res.locals), liveId(res.locals)));
  });

  router.put('/:id', validate(liveParamsSchema, 'params'), validate(putLiveSchema), async (_req, res) => {
    const result = await service.put(me(res.locals), liveId(res.locals), res.locals.body as PutLiveInput);
    res.status(result.status).json(result.body);
  });

  router.post('/:id/end', validate(liveParamsSchema, 'params'), validate(endLiveSchema), async (_req, res) => {
    res.json(await service.end(me(res.locals), liveId(res.locals), res.locals.body as EndLiveInput));
  });

  return router;
}
