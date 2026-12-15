import { Router, type RequestHandler } from 'express';
import { validate } from '../../middleware/validate.js';
import type { TokenClaims } from '../../shared/tokens.js';
import {
  commentSchema,
  horseChangeQuerySchema,
  putWorkoutSchema,
  shareCodeParamsSchema,
  shareLinkSchema,
  workoutMarksSchema,
  workoutParamsSchema,
  type CommentInput,
  type HorseChangeQuery,
  type PutWorkoutInput,
  type ShareLinkInput,
  type WorkoutMarksInput,
} from './workouts.schema.js';
import type { WorkoutsService } from './workouts.service.js';

export type WorkoutRouteDependencies = { requireAuth: RequestHandler; service: WorkoutsService };

const me = (locals: Record<string, unknown>) => (locals.auth as TokenClaims).idUser;
const workoutId = (locals: Record<string, unknown>) => (locals.params as { id: string }).id;

// Los trabajos (04-TRABAJOS, 4.2 a 4.5). nginx quita `/v2` y aquí se montan en `/workouts`. Todo con sesión. La bajada va por
// /sync/changes (4.1), con la fuente de este módulo.
export function workoutRoutes({ requireAuth, service }: WorkoutRouteDependencies): Router {
  const router = Router();
  router.use(requireAuth);

  router.put('/:id', validate(workoutParamsSchema, 'params'), validate(putWorkoutSchema), async (_req, res) => {
    const result = await service.putWorkout(me(res.locals), workoutId(res.locals), res.locals.body as PutWorkoutInput);
    res.status(result.status).json(result.body);
  });

  // 4.2b: quién deja de verlo si cambia de caballo, antes de confirmar.
  router.get('/:id/horse-change', validate(workoutParamsSchema, 'params'), validate(horseChangeQuerySchema, 'query'), async (_req, res) => {
    res.json(await service.horseChange(me(res.locals), workoutId(res.locals), (res.locals.query as HorseChangeQuery).idHorse));
  });

  router.put('/:id/me', validate(workoutParamsSchema, 'params'), validate(workoutMarksSchema), async (_req, res) => {
    res.json(await service.setMarks(me(res.locals), workoutId(res.locals), res.locals.body as WorkoutMarksInput));
  });

  router.put('/:id/comments/me', validate(workoutParamsSchema, 'params'), validate(commentSchema), async (_req, res) => {
    res.json(await service.putComment(me(res.locals), workoutId(res.locals), res.locals.body as CommentInput));
  });

  router.delete('/:id/comments/me', validate(workoutParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.deleteComment(me(res.locals), workoutId(res.locals)));
  });

  router.delete('/:id', validate(workoutParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.deleteWorkout(me(res.locals), workoutId(res.locals)));
  });

  router.post('/:id/share-links', validate(workoutParamsSchema, 'params'), validate(shareLinkSchema), async (_req, res) => {
    const result = await service.createShareLink(me(res.locals), workoutId(res.locals), res.locals.body as ShareLinkInput);
    res.status(result.status).json(result.body);
  });

  // 4.7b: lo que recibí por enlaces y vale; y «Quitar de mi cuenta».
  router.get('/received', async (_req, res) => {
    res.json(await service.receivedList(me(res.locals)));
  });

  router.delete('/:id/received', validate(workoutParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.removeReceived(me(res.locals), workoutId(res.locals)));
  });

  return router;
}

// 4.7, sin sesión: el trabajo compartido, en `/share-links/workout/:code`. Se monta antes que los enlaces de Caballos, que piden
// sesión para todo `/share-links`. Sin caché ni indexado, como las páginas públicas de eAuction: el enlace es de quien lo recibe.
export function workoutShareRoutes(service: WorkoutsService, requireAuth: RequestHandler): Router {
  const router = Router();
  const shareCode = (locals: Record<string, unknown>) => (locals.params as { code: string }).code;
  // 4.7b, con sesión: qué pasaría al agregarlo, y agregarlo. Van antes que `/:code`, que no pide sesión.
  router.get('/:code/me', requireAuth, validate(shareCodeParamsSchema, 'params'), async (_req, res) => {
    res.set('Cache-Control', 'no-store').json(await service.receivePreview(me(res.locals), shareCode(res.locals)));
  });
  router.post('/:code/accept', requireAuth, validate(shareCodeParamsSchema, 'params'), async (_req, res) => {
    res.json(await service.receiveAccept(me(res.locals), shareCode(res.locals)));
  });
  router.get('/:code', validate(shareCodeParamsSchema, 'params'), async (_req, res) => {
    const view = await service.publicShare((res.locals.params as { code: string }).code);
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }).json(view);
  });
  return router;
}
