import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core/errors.js';
import type { AuthRepository } from '../src/modules/auth/auth.repository.js';
import { fileFromLiveSchema, fileUploadSchema } from '../src/modules/files/files.schema.js';
import { FilesService, mediaItems } from '../src/modules/files/files.service.js';
import { readTicket } from '../src/modules/files/files.tickets.js';
import type { HorsesStore, MediaUpdate } from '../src/modules/horses/horses.model.js';
import {
  LIVE_TIMEOUT_SECONDS,
  MAX_LIVE_FILES,
  VIEWER_SECONDS,
  type LiveEndReason,
  type LiveFile,
  type LiveHorseInput,
  type LiveRecipient,
  type LiveRecord,
  type LiveSnapshot,
  type LiveStore,
  type SaveResult,
} from '../src/modules/live/live.model.js';
import { LiveNotices } from '../src/modules/live/live.notices.js';
import { endLiveSchema, putLiveSchema } from '../src/modules/live/live.schema.js';
import { LiveService } from '../src/modules/live/live.service.js';
import type { MeRepository } from '../src/modules/me/me.repository.js';
import type { WorkoutContext, WorkoutRecord, WorkoutsStore } from '../src/modules/workouts/workouts.model.js';
import { fcmMessage, type PushNotice } from '../src/shared/push.js';
import { Clock, FakeRepository, TEST_SECRET, makeUser } from './authFakes.js';
import { FakeFileStore } from './meFakes.js';

// 09-EN_VIVO, sobre un doble en memoria con las mismas reglas del repositorio. Las consultas reales, los bloqueos y las llaves en
// cascada las certifica scripts/certify-live.mjs contra echronometer_test.

const LUNA: string = randomUUID();
const BRAVO: string = randomUUID();
const WORKOUT: string = randomUUID();

type Row = LiveSnapshot & { id: string; createdBy: string; receivedAt: number; endReason: LiveEndReason | null; endedAt: number | null; horses: (LiveHorseInput & { idWorkout: string | null })[] };

class FakeLiveStore implements LiveStore {
  rows = new Map<string, Row>();
  access = new Map<string, Map<string, string>>([[LUNA, new Map()], [BRAVO, new Map()]]);
  names = new Map<string, string>([[LUNA, 'Luna Tormenta'], [BRAVO, 'Bravo Real']]);
  people = new Map<string, Map<string, number | null>>();
  attached = new Map<string, LiveFile[]>();
  saved = new Set<string>();
  constructor(private readonly clock: Clock) {}

  private watches(idUser: string, idHorse: string) {
    const level = this.access.get(idHorse)?.get(idUser);
    return level !== undefined && level !== 'Blocked' && level !== 'Suspended';
  }

  async save(idUser: string, idLive: string, snapshot: LiveSnapshot, horses: LiveHorseInput[]): Promise<SaveResult> {
    const before = this.rows.get(idLive);
    if (before && before.createdBy !== idUser) return { status: 'not_found' };
    if (before?.endReason) return { status: 'ended' };
    const people = new Map<string, LiveRecipient>();
    for (const { idHorse } of horses) {
      for (const other of this.access.get(idHorse)!.keys()) {
        if (other === idUser || !this.watches(other, idHorse)) continue;
        const person = people.get(other) ?? { idUser: other, horses: [] };
        person.horses.push({ idHorse, name: this.names.get(idHorse)! });
        people.set(other, person);
      }
    }
    if (!before && people.size === 0) return { status: 'no_audience' };
    if (before && before.seq >= snapshot.seq) {
      return { status: 'ok', created: false, applied: false, seq: before.seq, notify: [], audience: people.size, viewers: await this.viewers(idLive) };
    }
    const list = horses.map((horse) => ({ ...horse, idWorkout: null }));
    this.rows.set(idLive, { ...snapshot, id: idLive, createdBy: idUser, receivedAt: this.clock.now, endReason: null, endedAt: null, horses: list });
    const known = this.people.get(idLive) ?? new Map<string, number | null>();
    this.people.set(idLive, known);
    const notify = snapshot.phase === 'stopped' ? [] : [...people.values()].filter((person) => !known.has(person.idUser));
    for (const person of notify) known.set(person.idUser, null);
    return { status: 'ok', created: !before, applied: true, seq: snapshot.seq, notify, audience: people.size, viewers: await this.viewers(idLive) };
  }

  async find(idLive: string): Promise<LiveRecord | null> {
    const row = this.rows.get(idLive);
    if (!row) return null;
    return { ...row, createdByName: 'Iván Solís', registerDate: '', endedAt: row.endedAt ? new Date(row.endedAt).toISOString() : null, signalAgeMs: this.clock.now - row.receivedAt };
  }

  async levels(idUser: string, idHorses: string[]) {
    const found = idHorses.map((id) => [id, this.access.get(id)?.get(idUser)] as const);
    return new Map(found.filter((entry): entry is readonly [string, string] => entry[1] !== undefined));
  }

  async horses(idUser: string, idLives: string[], all: boolean) {
    return new Map(
      idLives.map((id) => [
        id,
        this.rows.get(id)!.horses
          .filter((horse) => all || this.watches(idUser, horse.idHorse))
          .map((horse) => ({
            ...horse, name: this.names.get(horse.idHorse)!, sire: '', dame: '', gender: 'mare', color: '', media: null,
            saved: horse.idWorkout !== null && this.saved.has(horse.idWorkout),
          })),
      ]),
    );
  }

  async open(idUser: string) {
    const lives: LiveRecord[] = [];
    for (const row of this.rows.values()) {
      const live = (await this.find(row.id))!;
      if (row.endReason || live.signalAgeMs >= LIVE_TIMEOUT_SECONDS * 1000) continue;
      if (row.createdBy === idUser || row.horses.some((horse) => this.watches(idUser, horse.idHorse))) lives.push(live);
    }
    return lives;
  }

  async files(idLive: string) {
    return this.attached.get(idLive) ?? [];
  }
  async viewers(idLive: string) {
    return [...(this.people.get(idLive)?.values() ?? [])].filter((at) => at !== null && this.clock.now - at < VIEWER_SECONDS * 1000).length;
  }
  async seen(idLive: string, idUser: string) {
    this.people.get(idLive)!.set(idUser, this.clock.now);
  }
  async end(idLive: string, reason: LiveEndReason, workouts: { idHorse: string; idWorkout: string }[]) {
    const row = this.rows.get(idLive)!;
    if (row.endReason !== null && !(row.endReason === 'stopped' && reason === 'saved')) return false;
    row.endReason = reason;
    row.endedAt ??= this.clock.now;
    for (const { idHorse, idWorkout } of workouts) for (const horse of row.horses) if (horse.idHorse === idHorse) horse.idWorkout = idWorkout;
    return true;
  }
  async addFile(idLive: string, file: { key: string; type: string }) {
    const list = await this.files(idLive);
    if (list.some((item) => item.key === file.key)) return true;
    if (list.length >= MAX_LIVE_FILES) return false;
    this.attached.set(idLive, [...list, { ...file, uploadedAt: new Date(this.clock.now).toISOString() }]);
    return true;
  }
  async findFile(idLive: string, key: string) {
    return (await this.files(idLive)).find((file) => file.key === key) ?? null;
  }
  async takeFiles(idLive: string) {
    const keys = (await this.files(idLive)).map((file) => file.key);
    this.attached.delete(idLive);
    return keys;
  }
}

const FID = (n: number) => String(n).padStart(22, 'A');

function build() {
  const clock = new Clock();
  const users = new FakeRepository(clock);
  const store = new FakeLiveStore(clock);
  const bucket = new FakeFileStore();
  const pushes: { tokens: string[]; notice: PushNotice }[] = [];
  const tokens = new Map<string, { token: string; unread: number }[]>();
  const notices = new LiveNotices(
    { pushTargets: async (ids) => ids.flatMap((id) => tokens.get(id) ?? []) },
    { send: async (list, notice) => { pushes.push({ tokens: list, notice }); return { sent: list.length, failed: 0 }; } },
    pino({ level: 'silent' }),
  );
  const service = new LiveService(users as unknown as AuthRepository, store, bucket, notices);

  const workout = { id: WORKOUT, idHorse: LUNA, createdBy: '', media: null, version: 1, date: '2026-12-12T06:45:00' } as unknown as WorkoutRecord;
  const workouts = {
    context: async (idUser: string): Promise<WorkoutContext> => {
      const accessType = store.access.get(LUNA)!.get(idUser) ?? null;
      return { workout: { ...workout, createdBy: idUser }, laps: [], marks: null, accessType, horseless: false, visible: accessType !== null };
    },
    updateMedia: async (_user: string, _id: string, update: MediaUpdate) => {
      const next = update(workout.media);
      if (next === null) return false;
      Object.assign(workout, { media: next, version: workout.version + 1 });
      return true;
    },
  } as unknown as WorkoutsStore;
  const files = new FilesService(
    bucket, users as unknown as AuthRepository, {} as unknown as MeRepository, {} as unknown as HorsesStore, workouts, store, TEST_SECRET, 'app/', () => clock.now,
  );

  let count = 0;
  const person = (levels: Record<string, string> = {}) => {
    const user = users.add(makeUser({ email: `${randomUUID()}@example.invalid`, firstName: 'Iván', lastName: 'Solís' }));
    for (const [idHorse, level] of Object.entries(levels)) store.access.get(idHorse)!.set(user.id, level);
    tokens.set(user.id, [{ token: FID(++count), unread: 2 }]);
    return user.id;
  };
  const put = (idUser: string, idLive: string, body: Record<string, unknown> = {}) =>
    service.put(idUser, idLive, putLiveSchema.parse({ seq: 1, phase: 'ready', distance: '05 Furlongs', elapsedMs: 0, horses: [{ idHorse: LUNA }], ...body }));
  async function upload(idUser: string, idLive: string, contentType = 'image/jpeg') {
    const permit = await files.requestUpload(idUser, fileUploadSchema.parse({ purpose: 'live', contentType, size: 1000, idLive }));
    const ticket = readTicket(TEST_SECRET, permit.ticket, clock.now)!;
    bucket.put(permit.key, ticket.size, ticket.contentType);
    return { permit, complete: () => files.complete(idUser, { ticket: permit.ticket }) };
  }
  return { clock, users, store, bucket, service, files, workout, pushes, tokens, person, put, upload };
}

const code = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'OK';
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return error.code;
  }
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('live schemas', () => {
  const base = { seq: 1, phase: 'ready', distance: '05 Furlongs', elapsedMs: 0, horses: [{ idHorse: LUNA }] };
  it('fills what is missing, because each snapshot is complete', () => {
    expect(putLiveSchema.parse(base)).toEqual({
      ...base, surface: '', customColor: '', laps: [], weatherData: null, comments: '', isVisibleComments: 0, horses: [{ idHorse: LUNA, idScheduled: null }],
    });
  });
  it('broadcasts from the wire too', () => {
    expect(putLiveSchema.safeParse({ ...base, distance: '02 Furlongs Plus' }).success).toBe(true);
    expect(putLiveSchema.safeParse({ ...base, distance: '03 Furlongs Plus' }).success).toBe(false);
  });
  it('rejects no horses, repeated horses, laps that do not grow and unknown keys', () => {
    for (const bad of [{ horses: [] }, { horses: [{ idHorse: LUNA }, { idHorse: LUNA }] }, { laps: [12.4, 12.4] }, { idUser: 'x' }, { seq: 0 }, { phase: 'finished' }]) {
      expect(putLiveSchema.safeParse({ ...base, ...bad }).success).toBe(false);
    }
  });
  it('takes the workouts only when saved', () => {
    const workouts = [{ idHorse: LUNA, idWorkout: WORKOUT }];
    expect(endLiveSchema.safeParse({ reason: 'saved', workouts }).success).toBe(true);
    expect(endLiveSchema.safeParse({ reason: 'discarded', workouts }).success).toBe(false);
  });
});

describe('PUT /live/:id', () => {
  it('opens once, notifies each person once and reports how many', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    t.person({ [LUNA]: 'Owner' });
    t.person({ [LUNA]: 'Guest' });
    t.person({ [LUNA]: 'Blocked' });
    const id = randomUUID();
    expect(await t.put(trainer, id)).toEqual({ status: 201, body: { id, seq: 1, applied: true, notified: 2, audience: 2, viewers: 0 } });
    expect(await t.put(trainer, id, { seq: 2, phase: 'running' })).toMatchObject({ status: 200, body: { notified: 0, audience: 2 } });
    await flush();
    expect(t.pushes.flatMap((push) => push.tokens)).toHaveLength(2);
  });

  it('an old or repeated snapshot changes nothing', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    const owner = t.person({ [LUNA]: 'Owner' });
    const id = randomUUID();
    await t.put(trainer, id, { seq: 5, phase: 'running', elapsedMs: 30000, laps: [12.4, 24.5] });
    expect((await t.put(trainer, id, { seq: 4, phase: 'running', elapsedMs: 20000, laps: [12.4] })).body).toMatchObject({ seq: 5, applied: false });
    expect((await t.service.watch(owner, id)).live.laps).toHaveLength(2);
  });

  it('only who times the horse transmits, and never alone', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    expect(await code(t.put(trainer, randomUUID()))).toBe('LIVE_NO_AUDIENCE');
    expect(await code(t.put(t.person({ [LUNA]: 'Guest' }), randomUUID()))).toBe('FORBIDDEN');
    expect(await code(t.put(t.person({ [LUNA]: 'Blocked' }), randomUUID()))).toBe('ACCESS_BLOCKED');
    expect(await code(t.put(t.person(), randomUUID()))).toBe('HORSE_NOT_FOUND');
    // Uno de los dos no es suyo: no enciende.
    expect(await code(t.put(trainer, randomUUID(), { horses: [{ idHorse: LUNA }, { idHorse: BRAVO }] }))).toBe('HORSE_NOT_FOUND');
  });

  it('nobody else can write in it, and it does not reopen after the end', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    const owner = t.person({ [LUNA]: 'Owner' });
    const id = randomUUID();
    await t.put(trainer, id);
    expect(await code(t.put(owner, id, { seq: 9 }))).toBe('LIVE_NOT_FOUND');
    expect(await code(t.service.end(owner, id, { reason: 'stopped', workouts: [] }))).toBe('LIVE_NOT_FOUND');
    await t.service.end(trainer, id, { reason: 'stopped', workouts: [] });
    expect(await code(t.put(trainer, id, { seq: 9 }))).toBe('LIVE_ENDED');
  });

  it('a horse lost halfway is dropped and the rest goes on; with none left, it is refused', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer', [BRAVO]: 'Trainer' });
    const owner = t.person({ [LUNA]: 'Owner', [BRAVO]: 'Owner' });
    const id = randomUUID();
    const horses = [{ idHorse: LUNA }, { idHorse: BRAVO }];
    await t.put(trainer, id, { horses });
    t.store.access.get(LUNA)!.delete(trainer);
    await t.put(trainer, id, { seq: 2, horses });
    expect((await t.service.watch(owner, id)).live.horses.map((horse) => horse.name)).toEqual(['Bravo Real']);
    t.store.access.get(BRAVO)!.set(trainer, 'Guest');
    expect(await code(t.put(trainer, id, { seq: 3, horses: [{ idHorse: BRAVO }] }))).toBe('FORBIDDEN');
  });
});

describe('the notice', () => {
  it('names to each person only their horses, goes only to 2.5 and keeps the badge', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer', [BRAVO]: 'Trainer' });
    const both = t.person({ [LUNA]: 'Owner', [BRAVO]: 'Guest' });
    const one = t.person({ [BRAVO]: 'Guest' });
    t.tokens.get(one)!.push({ token: 'classic-token:of-2.3.1', unread: 2 });
    const id = randomUUID();
    await t.put(trainer, id, { horses: [{ idHorse: LUNA }, { idHorse: BRAVO }] });
    await flush();
    const of = (idUser: string) => t.pushes.find((push) => push.tokens.includes(t.tokens.get(idUser)![0]!.token))!;
    expect(t.pushes).toHaveLength(2);
    expect(of(both).notice).toMatchObject({ title: 'Luna Tormenta + Bravo Real, live', body: 'Iván Solís is about to start timing. Tap to watch.', badge: 2, ttlSeconds: 600 });
    expect(of(one).notice.title).toBe('Bravo Real, live');
    expect(of(one).notice.data).toMatchObject({ typeElement: 'live', idLive: id, idHorse: BRAVO, horseName: 'Bravo Real' });
    expect(of(one).tokens).toHaveLength(1);
    expect(JSON.stringify(of(one))).not.toContain('Luna');
  });

  it('another horse added later notifies only who was missing', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer', [BRAVO]: 'Trainer' });
    t.person({ [LUNA]: 'Owner', [BRAVO]: 'Owner' });
    t.person({ [BRAVO]: 'Guest' });
    const id = randomUUID();
    await t.put(trainer, id);
    expect((await t.put(trainer, id, { seq: 2, horses: [{ idHorse: LUNA }, { idHorse: BRAVO }] })).body.notified).toBe(1);
  });

  it('expires in FCM; the other notices do not change', () => {
    const notice: PushNotice = { title: 'a', body: 'b', data: {}, threadId: 't', imageUrl: null };
    const live = fcmMessage([FID(1)], { ...notice, ttlSeconds: 600 }, 'fids') as { android: { ttl: number }; apns: { headers: Record<string, string> } };
    expect(live.android.ttl).toBe(600_000);
    expect(Number(live.apns.headers['apns-expiration'])).toBeGreaterThan(Date.now() / 1000);
    const usual = fcmMessage([FID(1)], notice, 'fids') as { android: object; apns: { headers: object } };
    expect(usual.android).not.toHaveProperty('ttl');
    expect(usual.apns.headers).not.toHaveProperty('apns-expiration');
  });
});

describe('GET /live and GET /live/:id', () => {
  it('moves the clock on from the last snapshot only while running', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    const guest = t.person({ [LUNA]: 'Guest' });
    const id = randomUUID();
    await t.put(trainer, id, { phase: 'running', elapsedMs: 30000, laps: [12.4, 24.5] });
    t.clock.advance(3);
    const { live } = await t.service.watch(guest, id);
    expect(live).toMatchObject({ status: 'live', mine: false, createdByName: 'Iván Solís', elapsedMs: 33000, signalAgeMs: 3000 });
    expect(live.laps).toEqual([
      { lap: 1, timeMs: 12400, totalMs: 12400, speedMph: expect.any(Number) },
      { lap: 2, timeMs: 12100, totalMs: 24500, speedMph: expect.any(Number) },
    ]);
    await t.put(trainer, id, { seq: 2, phase: 'stopped', elapsedMs: 36000, laps: [12.4, 24.5, 36] });
    t.clock.advance(5);
    expect((await t.service.watch(guest, id)).live.elapsedMs).toBe(36000);
  });

  it('counts who is watching and forgets who left; the one timing does not count', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    const guest = t.person({ [LUNA]: 'Guest' });
    const id = randomUUID();
    await t.put(trainer, id);
    await t.service.watch(trainer, id);
    expect((await t.service.watch(guest, id)).viewers).toBe(1);
    expect((await t.put(trainer, id, { seq: 2 })).body.viewers).toBe(1);
    t.clock.advance(VIEWER_SECONDS);
    expect((await t.put(trainer, id, { seq: 3 })).body.viewers).toBe(0);
  });

  it('checks the access every time and hides the private comment and the horses of others', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer', [BRAVO]: 'Trainer' });
    const guest = t.person({ [LUNA]: 'Guest' });
    const id = randomUUID();
    const horses = [{ idHorse: LUNA }, { idHorse: BRAVO }];
    await t.put(trainer, id, { horses, comments: 'Cojea un poco', isVisibleComments: 0 });
    const seen = await t.service.watch(guest, id);
    expect(seen.live).toMatchObject({ comments: '', horses: [{ name: 'Luna Tormenta' }] });
    expect(JSON.stringify(seen)).not.toContain('Bravo');
    expect((await t.service.watch(trainer, id)).live).toMatchObject({ mine: true, comments: 'Cojea un poco' });
    await t.put(trainer, id, { seq: 2, horses, comments: 'Va suelta', isVisibleComments: 1 });
    expect((await t.service.watch(guest, id)).live.comments).toBe('Va suelta');
    t.store.access.get(LUNA)!.set(guest, 'Blocked');
    expect(await code(t.service.watch(guest, id))).toBe('LIVE_NOT_FOUND');
    expect((await t.service.list(guest)).data).toEqual([]);
    expect(await code(t.service.watch(t.person(), id))).toBe('LIVE_NOT_FOUND');
    expect(await code(t.service.watch(guest, randomUUID()))).toBe('LIVE_NOT_FOUND');
  });

  it('closes by itself after 10 minutes without signal, and comes back if the phone does', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    const guest = t.person({ [LUNA]: 'Guest' });
    const id = randomUUID();
    await t.put(trainer, id, { phase: 'running', elapsedMs: 30000 });
    expect((await t.service.list(guest)).data.map((live) => live.id)).toEqual([id]);
    t.clock.advance(LIVE_TIMEOUT_SECONDS);
    expect((await t.service.list(guest)).data).toEqual([]);
    expect((await t.service.watch(guest, id)).live).toMatchObject({ status: 'ended', endReason: 'timeout', elapsedMs: 30000 });
    await t.put(trainer, id, { seq: 2, phase: 'running', elapsedMs: 630000 });
    expect((await t.service.watch(guest, id)).live.status).toBe('live');
  });

  it('at the end gives the workout, and says when it is already in the cloud', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    const guest = t.person({ [LUNA]: 'Guest' });
    const id = randomUUID();
    await t.put(trainer, id);
    // Dejó de transmitir y después guardó.
    expect(await t.service.end(trainer, id, { reason: 'stopped', workouts: [] })).toEqual({ ended: true });
    expect(await t.service.end(trainer, id, { reason: 'saved', workouts: [{ idHorse: LUNA, idWorkout: WORKOUT }] })).toEqual({ ended: true });
    expect(await t.service.end(trainer, id, { reason: 'discarded', workouts: [] })).toEqual({ ended: false });
    expect((await t.service.watch(guest, id)).live).toMatchObject({ status: 'ended', endReason: 'saved', horses: [{ idWorkout: WORKOUT, saved: false }] });
    t.store.saved.add(WORKOUT);
    expect((await t.service.watch(guest, id)).live.horses[0]!.saved).toBe(true);
  });
});

describe('live files', () => {
  it('a photo and a voice note reach who watches; the video does not go live', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    const guest = t.person({ [LUNA]: 'Guest' });
    const id = randomUUID();
    await t.put(trainer, id);
    const photo = await t.upload(trainer, id);
    expect(photo.permit.key).toMatch(/^app\/[0-9a-f]{24}\/live\/[0-9a-f-]{36}\.jpg$/);
    expect((await t.service.watch(guest, id)).files).toEqual([]);
    await photo.complete();
    await photo.complete();
    await (await t.upload(trainer, id, 'audio/mp4')).complete();
    const { files } = await t.service.watch(guest, id);
    expect(files.map((file) => file.type)).toEqual(['image/jpeg', 'audio/mp4']);
    expect(files[0]!.filename).toBe(`https://bucket.example.invalid/${photo.permit.key}`);
    expect(await code(t.upload(trainer, id, 'video/mp4'))).toBe('VALIDATION_FAILED');
    expect(await code(t.upload(guest, id))).toBe('LIVE_NOT_FOUND');
  });

  it('passes to the workout without uploading again, and repeating it does not duplicate', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    t.person({ [LUNA]: 'Guest' });
    const id = randomUUID();
    await t.put(trainer, id);
    const note = await t.upload(trainer, id, 'audio/mp4');
    // Termina de subir después de guardar: todavía sirve.
    await t.service.end(trainer, id, { reason: 'saved', workouts: [{ idHorse: LUNA, idWorkout: WORKOUT }] });
    await note.complete();
    expect(await code(t.upload(trainer, id))).toBe('LIVE_ENDED');

    const input = fileFromLiveSchema.parse({ idLive: id, key: note.permit.key, audience: 'team', moment: 'during' });
    await t.files.attachFromLive(trainer, WORKOUT, input);
    await t.files.attachFromLive(trainer, WORKOUT, input);
    const [item, ...rest] = mediaItems(t.workout.media);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ type: 'audio/mp4', visibility: 'team', audience: 'team', moment: 'during', uploadedBy: trainer });
    expect(item!.key).toMatch(/^app\/[0-9a-f]{24}\/workout\/[0-9a-f]{32}\.m4a$/);
    expect(t.bucket.copied).toEqual([[note.permit.key, item!.key]]);
    expect(t.bucket.objects.get(String(item!.key))!.public).toBe(true);
  });

  it('what did not go up live, or is already gone, is FILE_NOT_FOUND: the phone uploads it as usual', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    const guest = t.person({ [LUNA]: 'Guest' });
    const id = randomUUID();
    await t.put(trainer, id);
    const photo = await t.upload(trainer, id);
    const attach = (idUser: string) => t.files.attachFromLive(idUser, WORKOUT, { idLive: id, key: photo.permit.key });
    expect(await code(attach(trainer))).toBe('FILE_NOT_FOUND');
    await photo.complete();
    expect(await code(attach(guest))).toBe('FORBIDDEN');
    t.bucket.objects.delete(photo.permit.key);
    expect(await code(attach(trainer))).toBe('FILE_NOT_FOUND');
    expect(t.workout.media).toBeNull();
  });

  it('discarding deletes its files, and a late one does not stay', async () => {
    const t = build();
    const trainer = t.person({ [LUNA]: 'Trainer' });
    t.person({ [LUNA]: 'Guest' });
    const id = randomUUID();
    await t.put(trainer, id);
    const first = await t.upload(trainer, id);
    await first.complete();
    const late = await t.upload(trainer, id);
    await t.service.end(trainer, id, { reason: 'discarded', workouts: [] });
    expect(t.bucket.deleted).toEqual([first.permit.key]);
    expect(await code(late.complete())).toBe('LIVE_ENDED');
    expect(await t.store.files(id)).toEqual([]);
  });
});
