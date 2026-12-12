import { Router, type RequestHandler } from 'express';
import { validate } from '../../middleware/validate.js';
import type { TokenClaims } from '../../shared/tokens.js';
import {
  notificationArchiveSchema,
  notificationListSchema,
  notificationParamsSchema,
  type NotificationArchiveInput,
  type NotificationListQuery,
} from './notifications.schema.js';
import type { NotificationsService } from './notifications.service.js';

// `/notifications` (08-AVISOS), copia de eAuction 2.0. Todo con sesión: los avisos son del usuario del token. Las rutas fijas
// van antes que `/:id`.
export function notificationRoutes(requireAuth: RequestHandler, service: NotificationsService): Router {
  const router = Router();
  const user = (res: { locals: Record<string, unknown> }) => (res.locals.auth as TokenClaims).idUser;
  const id = (res: { locals: Record<string, unknown> }) => (res.locals.params as { id: string }).id;

  router.get('/', requireAuth, validate(notificationListSchema, 'query'), async (_req, res) => {
    res.json(await service.list(user(res), res.locals.query as NotificationListQuery));
  });

  router.get('/unread-count', requireAuth, async (_req, res) => {
    res.json(await service.unreadCount(user(res)));
  });

  router.post('/read-all', requireAuth, async (_req, res) => {
    res.json(await service.markAllRead(user(res)));
  });

  router.post('/archive', requireAuth, validate(notificationArchiveSchema), async (_req, res) => {
    res.json(await service.archiveMany(user(res), (res.locals.body as NotificationArchiveInput).ids));
  });

  router.post('/:id/read', requireAuth, validate(notificationParamsSchema, 'params'), async (_req, res) => {
    await service.markRead(user(res), id(res));
    res.status(204).end();
  });

  router.post('/:id/restore', requireAuth, validate(notificationParamsSchema, 'params'), async (_req, res) => {
    await service.setArchived(user(res), id(res), false);
    res.status(204).end();
  });

  // Archivar, no borrar: se deshace con `/:id/restore`, como eAuction.
  router.delete('/:id', requireAuth, validate(notificationParamsSchema, 'params'), async (_req, res) => {
    await service.setArchived(user(res), id(res), true);
    res.status(204).end();
  });

  return router;
}
