import { Router, type RequestHandler } from 'express';
import { validate } from '../../middleware/validate.js';
import type { TokenClaims } from '../../shared/tokens.js';
import {
  commentSchema,
  putWorkoutSchema,
  workoutMarksSchema,
  workoutParamsSchema,
  type CommentInput,
  type PutWorkoutInput,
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

  return router;
}
