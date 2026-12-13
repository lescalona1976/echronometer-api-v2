import express from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { authenticate } from '../src/middleware/authenticate.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import type { AuthRepository } from '../src/modules/auth/auth.repository.js';
import type { NotificationsRepository } from '../src/modules/notifications/notifications.repository.js';
import { notificationRoutes } from '../src/modules/notifications/notifications.routes.js';
import { notificationArchiveSchema, notificationListSchema, NOTIFICATIONS_PAGE_SIZE } from '../src/modules/notifications/notifications.schema.js';
import { notificationView, NotificationsService } from '../src/modules/notifications/notifications.service.js';
import { WorkoutNotices } from '../src/modules/workouts/workouts.notices.js';
import type { NoticeSubject, WorkoutsStore } from '../src/modules/workouts/workouts.model.js';
import type { PushNotice, PushSender } from '../src/shared/push.js';
import type { Sessions } from '../src/shared/sessions.js';
import { Tokens } from '../src/shared/tokens.js';
import { Clock, FakeRepository, FakeSessions, makeUser, TEST_SECRET } from './authFakes.js';

const logger = pino({ level: 'silent' });

// La bandeja (08-AVISOS): la vista de cada fila, los esquemas, las rutas con un almacén en memoria y el id del aviso en el push.

type Row = { idUser: string; idNotification: string; title: string; body: string; payload: string; registerDate: number; status: number; archivedAt: number | null };

const workoutPayload = (type: 'new_workout' | 'schedule_workout', extra: Record<string, unknown> = {}) =>
  JSON.stringify({ typeElement: type, workoutId: 'w1', idHorse: 'h1', horseName: 'Luna Tormenta', ...extra });

// El mismo comportamiento que el repositorio de MySQL, en memoria.
class FakeNotifications {
  rows: Row[] = [];
  add(row: Partial<Row> & { idUser: string; idNotification: string }): void {
    this.rows.push({ title: 'T', body: 'B', payload: workoutPayload('new_workout'), registerDate: 1_765_000_000 + this.rows.length, status: 0, archivedAt: null, ...row });
  }
  private mine(idUser: string, id: string) {
    return this.rows.filter((row) => row.idUser === idUser && row.idNotification === id);
  }
  async list(idUser: string, archived: boolean, page: number) {
    const all = this.rows
      .filter((row) => row.idUser === idUser && (row.archivedAt !== null) === archived)
      .sort((a, b) => b.registerDate - a.registerDate);
    const rows = all.slice((page - 1) * NOTIFICATIONS_PAGE_SIZE, page * NOTIFICATIONS_PAGE_SIZE).map((row) => ({
      idNotification: row.idNotification, title: row.title, body: row.body, payload: row.payload,
      sentAt: row.registerDate, status: row.status, archived: row.archivedAt === null ? 0 : 1,
    }));
    return { total: all.length, rows: rows as unknown as RowDataPacket[] };
  }
  async unread(idUser: string) {
    return this.rows.filter((row) => row.idUser === idUser && row.status === 0 && row.archivedAt === null).length;
  }
  async markRead(idUser: string, id: string) {
    const found = this.mine(idUser, id);
    for (const row of found) row.status = 1;
    return found.length > 0;
  }
  async markAllRead(idUser: string) {
    const found = this.rows.filter((row) => row.idUser === idUser && row.status === 0 && row.archivedAt === null);
    for (const row of found) row.status = 1;
    return found.length;
  }
  async setArchived(idUser: string, id: string, archived: boolean) {
    const found = this.mine(idUser, id);
    for (const row of found) row.archivedAt = archived ? (row.archivedAt ?? 1) : null;
    return found.length > 0;
  }
  async archiveMany(idUser: string, ids: string[]) {
    if (!ids.every((id) => this.mine(idUser, id).length > 0)) return null;
    let changed = 0;
    for (const id of ids) {
      for (const row of this.mine(idUser, id)) {
        if (row.archivedAt === null) {
          row.archivedAt = 1;
          changed++;
        }
      }
    }
    return changed;
  }
}

function build() {
  const users = new FakeRepository(new Clock());
  const sessions = new FakeSessions();
  const tokens = new Tokens(TEST_SECRET, 3600);
  const store = new FakeNotifications();
  const app = express();
  app.use(express.json());
  app.use(
    '/notifications',
    notificationRoutes(
      authenticate(tokens, sessions as unknown as Sessions, logger),
      new NotificationsService(store as unknown as NotificationsRepository, users as unknown as AuthRepository),
    ),
  );
  app.use(errorHandler(logger));
  async function signedIn(overrides = {}) {
    const user = users.add(makeUser(overrides));
    await sessions.register({
      idUser: user.id, deviceId: 'device-a', platform: 'android', deviceBrand: 'Samsung', deviceModel: 'SM-A346M',
      appVersion: '2.5.0+250', osVersion: '16', userAgent: null, ip: '127.0.0.1',
    });
    return { user, auth: { Authorization: `Bearer ${tokens.sign({ idUser: user.id, deviceId: 'device-a' })}` } };
  }
  return { app, store, users, signedIn };
}

describe('notificationView', () => {
  const row = (fields: Record<string, unknown>) => ({ idNotification: 'notif_1', title: 'Workout Completed', body: 'x', sentAt: 1_765_465_862, status: 0, archived: 0, ...fields }) as unknown as RowDataPacket;

  it('maps a workout notice: id is idNotification, the date in UTC, the photo from the payload', () => {
    const view = notificationView(row({ payload: workoutPayload('new_workout', { imageUrl: 'https://eworkoutspace.example/p.jpg' }) }));
    expect(view).toEqual({
      id: 'notif_1',
      type: 'new_workout',
      title: 'Workout Completed',
      body: 'x',
      photoUrl: 'https://eworkoutspace.example/p.jpg',
      data: { typeElement: 'new_workout', workoutId: 'w1', idHorse: 'h1', horseName: 'Luna Tormenta', imageUrl: 'https://eworkoutspace.example/p.jpg' },
      sentAt: '2025-12-11T15:11:02.000Z',
      read: false,
      archived: false,
    });
  });

  it('the panel, unknown types and unreadable payloads are general', () => {
    expect(notificationView(row({ payload: JSON.stringify({ type: 'manual_notification', sentBy: 'u', imageUrl: '' }) }))).toMatchObject({ type: 'general', photoUrl: null });
    expect(notificationView(row({ payload: JSON.stringify({ typeElement: 'stream_start' }) })).type).toBe('general');
    expect(notificationView(row({ payload: 'not json' }))).toMatchObject({ type: 'general', data: null });
    expect(notificationView(row({ payload: '' }))).toMatchObject({ type: 'general', data: null });
    expect(notificationView(row({ payload: workoutPayload('schedule_workout'), status: 1, archived: 1 }))).toMatchObject({ type: 'schedule_workout', read: true, archived: true });
  });
});

describe('notification schemas', () => {
  it('lists page 1 of the active ones by default, and nothing else is accepted', () => {
    expect(notificationListSchema.parse({})).toEqual({ page: 1, archived: false });
    expect(notificationListSchema.parse({ page: '3', archived: 'true' })).toEqual({ page: 3, archived: true });
    expect(notificationListSchema.safeParse({ searchKey: 'x' }).success).toBe(false);
    expect(notificationListSchema.safeParse({ page: '0' }).success).toBe(false);
  });

  it('archives from 1 to 200', () => {
    expect(notificationArchiveSchema.safeParse({ ids: [] }).success).toBe(false);
    expect(notificationArchiveSchema.safeParse({ ids: Array.from({ length: 201 }, (_, i) => `n${i}`) }).success).toBe(false);
    expect(notificationArchiveSchema.safeParse({ ids: ['notif_1'] }).success).toBe(true);
  });
});

describe('/notifications', () => {
  it('needs a session', async () => {
    const { app } = build();
    expect((await request(app).get('/notifications')).status).toBe(401);
  });

  it('lists only mine, newest first, 50 per page, with the unread count', async () => {
    const { app, store, signedIn } = await build();
    const { user, auth } = await signedIn();
    for (let i = 0; i < 53; i++) store.add({ idUser: user.id, idNotification: `notif_${i}`, status: i < 50 ? 1 : 0 });
    store.add({ idUser: 'someone-else', idNotification: 'notif_other' });
    const first = await request(app).get('/notifications').set(auth);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ total: 53, unread: 3, page: 1, pageSize: 50 });
    expect(first.body.data).toHaveLength(50);
    expect(first.body.data[0].id).toBe('notif_52');
    const second = await request(app).get('/notifications?page=2').set(auth);
    expect(second.body.data.map((item: { id: string }) => item.id)).toEqual(['notif_2', 'notif_1', 'notif_0']);
    expect((await request(app).get('/notifications/unread-count').set(auth)).body).toEqual({ unread: 3 });
  });

  it('read: 204, idempotent; someone else\'s or unknown is 404 NOTIFICATION_NOT_FOUND', async () => {
    const { app, store, signedIn } = build();
    const { user, auth } = await signedIn();
    store.add({ idUser: user.id, idNotification: 'notif_a' });
    store.add({ idUser: 'someone-else', idNotification: 'notif_b' });
    expect((await request(app).post('/notifications/notif_a/read').set(auth)).status).toBe(204);
    expect((await request(app).post('/notifications/notif_a/read').set(auth)).status).toBe(204);
    const other = await request(app).post('/notifications/notif_b/read').set(auth);
    expect(other.status).toBe(404);
    expect(other.body.error.code).toBe('NOTIFICATION_NOT_FOUND');
    expect(store.rows.find((row) => row.idNotification === 'notif_b')?.status).toBe(0);
    expect((await request(app).get('/notifications/unread-count').set(auth)).body).toEqual({ unread: 0 });
  });

  it('read-all marks only the active ones', async () => {
    const { app, store, signedIn } = build();
    const { user, auth } = await signedIn();
    store.add({ idUser: user.id, idNotification: 'notif_a' });
    store.add({ idUser: user.id, idNotification: 'notif_b' });
    store.add({ idUser: user.id, idNotification: 'notif_c', archivedAt: 1 });
    const response = await request(app).post('/notifications/read-all').set(auth);
    expect(response.body).toEqual({ updated: 2, unread: 0 });
    expect(store.rows.find((row) => row.idNotification === 'notif_c')?.status).toBe(0);
  });

  it('delete archives, restore brings it back, and the archived list shows it', async () => {
    const { app, store, signedIn } = build();
    const { user, auth } = await signedIn();
    store.add({ idUser: user.id, idNotification: 'notif_a' });
    expect((await request(app).delete('/notifications/notif_a').set(auth)).status).toBe(204);
    expect(store.rows).toHaveLength(1);
    expect((await request(app).get('/notifications').set(auth)).body.total).toBe(0);
    expect((await request(app).get('/notifications?archived=true').set(auth)).body.data[0]).toMatchObject({ id: 'notif_a', archived: true });
    expect((await request(app).get('/notifications/unread-count').set(auth)).body).toEqual({ unread: 0 });
    expect((await request(app).post('/notifications/notif_a/restore').set(auth)).status).toBe(204);
    expect((await request(app).get('/notifications').set(auth)).body.total).toBe(1);
  });

  it('archive in a batch is all or nothing', async () => {
    const { app, store, signedIn } = build();
    const { user, auth } = await signedIn();
    store.add({ idUser: user.id, idNotification: 'notif_a' });
    store.add({ idUser: user.id, idNotification: 'notif_b' });
    store.add({ idUser: 'someone-else', idNotification: 'notif_x' });
    const refused = await request(app).post('/notifications/archive').set(auth).send({ ids: ['notif_a', 'notif_x'] });
    expect(refused.status).toBe(404);
    expect(store.rows.filter((row) => row.archivedAt !== null)).toHaveLength(0);
    const done = await request(app).post('/notifications/archive').set(auth).send({ ids: ['notif_a', 'notif_b', 'notif_a'] });
    expect(done.body).toEqual({ archived: 2, unread: 0 });
    expect((await request(app).post('/notifications/archive').set(auth).send({ ids: ['notif_a'] })).body).toEqual({ archived: 0, unread: 0 });
  });

  it('a blocked account gets 403 ACCOUNT_DISABLED', async () => {
    const { app, signedIn } = build();
    const { auth } = await signedIn({ status: 0 });
    const response = await request(app).get('/notifications').set(auth);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('refuses unknown query parameters (the 2.3.1 search was retired)', async () => {
    const { app, signedIn } = build();
    const { auth } = await signedIn();
    expect((await request(app).get('/notifications?searchKey=x').set(auth)).status).toBe(400);
  });
});

describe('the workout notice carries its idNotification (08-AVISOS, § 4)', () => {
  it('one id for every recipient row, and the same in the push data', async () => {
    const saved: unknown[][] = [];
    const sent: PushNotice[] = [];
    const subject: NoticeSubject = { idWorkout: 'w1', date: '2026-12-11T09:20:00', utcOffset: -360, idHorse: 'h1', horseName: 'Luna Tormenta', media: null, actorName: 'Karla Mora' };
    const store = {
      noticeSubject: async () => subject,
      noticeRecipients: async () => ['u2', 'u3'],
      saveNotices: async (...args: unknown[]) => void saved.push(args),
      pushTargets: async () => [{ token: 'fid_aaaaaaaaaaaaaaaaaa', unread: 2 }],
    } as unknown as WorkoutsStore;
    const push: PushSender = { send: async (_tokens, notice) => (sent.push(notice), { sent: 1, failed: 0 }) };
    await new WorkoutNotices(store, push, logger, () => Date.parse('2026-12-11T15:30:00Z')).deliver('u1', 'w1', 'executed');
    const [idUsers, idNotification, , , payload] = saved[0]!;
    expect(idUsers).toEqual(['u2', 'u3']);
    expect(idNotification).toMatch(/^notif_[0-9a-f-]{36}$/);
    expect(sent[0]!.data.idNotification).toBe(idNotification);
    // El payload guardado no cambia: la 2.3.1 lo lee igual.
    expect(JSON.parse(payload as string)).not.toHaveProperty('idNotification');

    // Tres días después, lo mismo ya no es noticia: ni fila ni push (Luis, 12-Dic).
    const late = await new WorkoutNotices(store, push, logger, () => Date.parse('2026-12-14T15:30:00Z')).deliver('u1', 'w1', 'executed');
    expect(late).toEqual({ recipients: 0, sent: 0, failed: 0 });
    expect([saved.length, sent.length]).toEqual([1, 1]);
  });
});
