import { z } from 'zod';

// La llave pública de un aviso es `idNotification` (`notif_<uuid>` del API 1, del 2.0 y del panel; varchar(45)).
const id = z.string().min(1).max(45);

// 50 por página, como eAuction 2.0 (08-AVISOS, § 2).
export const NOTIFICATIONS_PAGE_SIZE = 50;
// El lote de archivar, como eAuction 2.0.
export const NOTIFICATIONS_BATCH_MAX = 200;

// Tus avisos. `archived=true` lista solo los archivados. Sin búsqueda: se retiró (doc 01, 11-Dic, abierto 2).
export const notificationListSchema = z
  .object({
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    archived: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  })
  .strict();

export type NotificationListQuery = z.infer<typeof notificationListSchema>;

export const notificationParamsSchema = z.object({ id }).strict();

export const notificationArchiveSchema = z.object({ ids: z.array(id).min(1).max(NOTIFICATIONS_BATCH_MAX) }).strict();

export type NotificationArchiveInput = z.infer<typeof notificationArchiveSchema>;
