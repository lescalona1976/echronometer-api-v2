import type { RowDataPacket } from 'mysql2/promise';
import { AppError } from '../../core/errors.js';
import { requireActiveUser } from '../../shared/activeUser.js';
import { MESSAGES } from '../../shared/messages.js';
import type { AuthRepository } from '../auth/auth.repository.js';
import type { NotificationsRepository } from './notifications.repository.js';
import { NOTIFICATIONS_PAGE_SIZE, type NotificationListQuery } from './notifications.schema.js';

export type NotificationType = 'new_workout' | 'schedule_workout' | 'general';

export type NotificationView = {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  photoUrl: string | null;
  data: Record<string, unknown> | null;
  sentAt: string | null;
  read: boolean;
  archived: boolean;
};

const WORKOUT_TYPES: readonly string[] = ['new_workout', 'schedule_workout'];

// `payload` es texto JSON (varchar): ilegible o vacío da null.
function payload(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object' && !Buffer.isBuffer(value)) return value as Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// Un aviso como lo ve la app (08-AVISOS, § 2). Los de trabajos traen `typeElement`; el del panel, `type: manual_notification`.
export function notificationView(row: RowDataPacket): NotificationView {
  const data = payload(row.payload);
  const typeElement = typeof data?.typeElement === 'string' ? data.typeElement : '';
  const image = typeof data?.imageUrl === 'string' ? data.imageUrl.trim() : '';
  return {
    id: String(row.idNotification),
    type: (WORKOUT_TYPES.includes(typeElement) ? typeElement : 'general') as NotificationType,
    title: typeof row.title === 'string' ? row.title : '',
    body: typeof row.body === 'string' ? row.body : '',
    photoUrl: /^https?:\/\//.test(image) ? image : null,
    data,
    sentAt: row.sentAt === null || row.sentAt === undefined ? null : new Date(Number(row.sentAt) * 1000).toISOString(),
    read: Number(row.status) === 1,
    archived: Number(row.archived) === 1,
  };
}

// La bandeja (tramo 3c), el centro de avisos de eAuction 2.0. La identidad sale del token; lo que no es tuyo es un 404.
export class NotificationsService {
  constructor(
    private readonly notifications: NotificationsRepository,
    private readonly users: AuthRepository,
  ) {}

  async list(idUser: string, query: NotificationListQuery) {
    await requireActiveUser(this.users, idUser);
    const [{ total, rows }, unread] = await Promise.all([
      this.notifications.list(idUser, query.archived, query.page),
      this.notifications.unread(idUser),
    ]);
    return { total, unread, page: query.page, pageSize: NOTIFICATIONS_PAGE_SIZE, data: rows.map(notificationView) };
  }

  async unreadCount(idUser: string): Promise<{ unread: number }> {
    await requireActiveUser(this.users, idUser);
    return { unread: await this.notifications.unread(idUser) };
  }

  async markRead(idUser: string, idNotification: string): Promise<void> {
    await requireActiveUser(this.users, idUser);
    if (!(await this.notifications.markRead(idUser, idNotification))) throw notFound();
  }

  async markAllRead(idUser: string): Promise<{ updated: number; unread: number }> {
    await requireActiveUser(this.users, idUser);
    const updated = await this.notifications.markAllRead(idUser);
    return { updated, unread: await this.notifications.unread(idUser) };
  }

  async setArchived(idUser: string, idNotification: string, archived: boolean): Promise<void> {
    await requireActiveUser(this.users, idUser);
    if (!(await this.notifications.setArchived(idUser, idNotification, archived))) throw notFound();
  }

  // Varias de una vez, todo o nada. Las que ya estaban archivadas se cuentan como hechas.
  async archiveMany(idUser: string, ids: string[]): Promise<{ archived: number; unread: number }> {
    await requireActiveUser(this.users, idUser);
    const archived = await this.notifications.archiveMany(idUser, [...new Set(ids)]);
    if (archived === null) throw notFound();
    return { archived, unread: await this.notifications.unread(idUser) };
  }
}

const notFound = () => new AppError('NOTIFICATION_NOT_FOUND', MESSAGES.NOTIFICATION_NOT_FOUND);
