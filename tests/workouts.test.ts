import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core/errors.js';
import {
  ZERO_HORSE,
  canEditWorkout,
  clock,
  isOldNews,
  lapInserts,
  lapSpeedMph,
  mediaView,
  noticeContent,
  normalizeLaps,
  publicShareView,
  parseClock,
  sameFields,
  sameLaps,
  workoutView,
  type CommentRecord,
  type Cursor,
  type LapRow,
  type ReceivedRow,
  type ShareLinkRow,
  type WorkoutChangeRow,
  type WorkoutContext,
  type WorkoutRecord,
  type WorkoutsStore,
  type WorkoutWrite,
} from '../src/modules/workouts/workouts.model.js';
import { horseChangeQuerySchema, putWorkoutSchema } from '../src/modules/workouts/workouts.schema.js';
import { WorkoutsService } from '../src/modules/workouts/workouts.service.js';
import { mergeSorted } from '../src/shared/syncSources.js';
import { fcmMessage, isFid } from '../src/shared/push.js';
import type { AuthRepository } from '../src/modules/auth/auth.repository.js';
import type { MediaUpdate } from '../src/modules/horses/horses.model.js';

// 04-TRABAJOS, sección 10: las reglas puras y el servicio. Las consultas reales (la ventana, el reparto, las bajas y la
// transacción) las certifica scripts/certify-workouts.mjs contra echronometer_test.

const lap = (n: string, time: string, total: string): LapRow => ({ id: randomUUID(), lap: n, time, total });

describe('clock and speed (§ 7.4, trigger parity)', () => {
  it('formats and parses the 2.3.1 clock', () => {
    expect(clock(1300)).toBe('00:00:13.00');
    expect(clock(366_001)).toBe('01:01:00.01');
    expect(parseClock('00:00:13.00')).toBe(13_000);
    expect(parseClock('01:05.5')).toBe(65_500);
    expect(parseClock('00:00:00.-24')).toBeNull();
    expect(parseClock('')).toBeNull();
  });

  it('matches calculate_lap_speed_mph with its DECIMAL rounding, and gives null under 5 s (N8)', () => {
    expect(lapSpeedMph(13_000)).toBe(34.416);
    expect(lapSpeedMph(6_530)).toBe(68.509);
    expect(lapSpeedMph(4_990)).toBeNull();
  });
});

describe('laps (§ 7.4)', () => {
  it('reads both lap formats, drops exact copies, orders by total and renumbers', () => {
    const rows = [
      lap('Lap nº 02', '00:00:12.60', '00:00:25.60'),
      lap('01', '00:00:13.00', '00:00:13.00'),
      lap('01', '00:00:13.00', '00:00:13.00'),
      lap('', '00:00:12.50', '00:00:38.10'),
    ];
    expect(normalizeLaps(rows)).toEqual([
      { lap: 1, timeMs: 13_000, totalMs: 13_000, speedMph: 34.416 },
      { lap: 2, timeMs: 12_600, totalMs: 25_600, speedMph: lapSpeedMph(12_600) },
      { lap: 3, timeMs: 12_500, totalMs: 38_100, speedMph: lapSpeedMph(12_500) },
    ]);
  });

  it('recomputes a negative partial from the totals', () => {
    const rows = [lap('01', '00:00:03.83', '00:00:03.83'), lap('02', '00:00:00.-24', '00:00:04.07')];
    expect(normalizeLaps(rows).map((item) => item.timeMs)).toEqual([3_830, 240]);
  });

  it('writes the 2.3.1 rows from the phone totals, and recognizes a retry', () => {
    let n = 0;
    const { laps, workoutTime } = lapInserts([13, 25.6, 38.1], () => `id-${++n}`);
    expect(laps.map((item) => `${item.lap} ${item.time} ${item.total}`)).toEqual([
      '01 00:00:13.00 00:00:13.00',
      '02 00:00:12.60 00:00:25.60',
      '03 00:00:12.50 00:00:38.10',
    ]);
    expect(workoutTime).toBe('00:00:38.10');
    expect(sameLaps(laps, [13, 25.6, 38.1])).toBe(true);
    expect(sameLaps(laps, [13, 25.6])).toBe(false);
  });
});

function record(overrides: Partial<WorkoutRecord> = {}): WorkoutRecord {
  return {
    id: randomUUID(), idHorse: 'h1', date: '2026-12-08T06:42:10', utcOffset: null, trainer: '', jockey: '', racecourse: '', surface: 'Dirt',
    distance: '05 Furlongs', workoutType: 'Breezing', workoutTime: '', trackCondition: 'good', weatherData: null, media: null,
    customColor: '', isCalendar: 0, comments: '', isVisibleComments: 0, status: 1, sessionId: null, actualDistanceFurlongs: null,
    registerDate: null, createdBy: 'trainer', updatedBy: 'trainer', version: 1, updatedAt: '', ...overrides,
  };
}
const contextOf = (workout: WorkoutRecord, accessType: string | null, horseless = false): WorkoutContext => ({
  workout, laps: [], marks: null, accessType, horseless, visible: true,
});

describe('who sees what (§ 3)', () => {
  const media = [
    { filename: 'a.jpg', type: 'image/jpeg', visibility: 'public', uploadedAt: '2026-12-08T10:00:00.000Z', uploadedBy: 'trainer' },
    { filename: 'b.m4a', type: 'audio/mp4', visibility: 'team', uploadedAt: '2026-12-08T10:00:01.000Z', uploadedBy: 'trainer' },
    { filename: 'c.m4a', type: 'audio/mp4', visibility: 'additional', uploadedAt: '2026-12-08T10:00:03.000Z', uploadedBy: 'trainer' },
    { filename: 'd.m4a', type: 'audio/mp4', visibility: 'additional', uploadedAt: '2026-12-09T09:00:00.000Z', uploadedBy: 'trainer' },
    { filename: 'e.m4a', type: 'audio/mp4', visibility: 'additional', audience: 'private', uploadedAt: '2026-12-10T09:00:00.000Z', uploadedBy: 'trainer' },
  ];

  it('old files count as public; moment comes from visibility and the 5-second batch (§ 6.4)', () => {
    const items = mediaView(contextOf(record({ media }), 'Owner'), 'owner');
    expect(items.map((item) => `${item.filename} ${item.audience} ${item.moment}`)).toEqual([
      'a.jpg public null',
      'b.m4a public during',
      'c.m4a public during',
      'd.m4a public after',
      'e.m4a private after',
    ]);
  });

  it('a private file reaches its uploader and the Owner only', () => {
    const names = (accessType: string, idUser: string) => mediaView(contextOf(record({ media }), accessType), idUser).map((item) => item.filename);
    expect(names('Owner', 'owner')).toContain('e.m4a');
    expect(names('Trainer', 'trainer')).toContain('e.m4a');
    expect(names('Guest', 'guest')).not.toContain('e.m4a');
    expect(names('Trainer', 'other-trainer')).not.toContain('e.m4a');
  });

  it("the creator's private comment reaches only the creator; the horse is null when horseless", () => {
    const workout = record({ comments: 'solo mío', isVisibleComments: 0 });
    expect(workoutView(contextOf(workout, 'Owner'), 'owner').workout.comments).toBe('');
    expect(workoutView(contextOf(workout, 'Trainer'), 'trainer').workout.comments).toBe('solo mío');
    expect(workoutView(contextOf(record({ idHorse: ZERO_HORSE }), null, true), 'trainer').workout.idHorse).toBeNull();
  });

  it('edits: Owner all, Trainer his own, Guest none, horseless only the creator', () => {
    const workout = record();
    expect(canEditWorkout(contextOf(workout, 'Owner'), 'owner')).toBe(true);
    expect(canEditWorkout(contextOf(workout, 'Trainer'), 'trainer')).toBe(true);
    expect(canEditWorkout(contextOf(workout, 'Trainer'), 'other')).toBe(false);
    expect(canEditWorkout(contextOf(workout, 'Guest'), 'trainer')).toBe(false);
    expect(canEditWorkout(contextOf(record({ idHorse: '' }), null, true), 'trainer')).toBe(true);
    expect(canEditWorkout(contextOf(record({ idHorse: '' }), null, true), 'other')).toBe(false);
  });

  it('compares weather regardless of key order (MySQL reorders JSON keys)', () => {
    const workout = record({ weatherData: { humidity: 80, temperature: 22 } });
    expect(sameFields(workout, { weatherData: { temperature: 22, humidity: 80 } })).toBe(true);
    expect(sameFields(workout, { weatherData: { temperature: 23, humidity: 80 } })).toBe(false);
  });
});

describe('sync sources merge (4.1)', () => {
  it('merges sorted lists by (at, kind, id) without reordering either', () => {
    const row = (atKey: string, kind: string, id: string) => ({ atKey, kind, id, at: '' });
    const horses = [row('2026-12-08 10:00:00.000', 'horse', 'a'), row('2026-12-08 10:00:02.000', 'removed', '00000000000000000002')];
    const workouts = [row('2026-12-08 10:00:00.000', 'workout', 'b'), row('2026-12-08 10:00:01.000', 'comment', 'c')];
    expect(mergeSorted([horses, workouts]).map((item) => item.id)).toEqual(['a', 'b', 'c', '00000000000000000002']);
  });
});

// Un doble del almacén: los niveles por caballo y la visibilidad, puestos a mano.
class FakeStore implements WorkoutsStore {
  workouts = new Map<string, { record: WorkoutRecord; laps: LapRow[] }>();
  access = new Map<string, string>();
  horses = new Set<string>(['h1']);
  marks = new Map<string, { isFavorite: number; isNew: number }>();
  commentsByKey = new Map<string, CommentRecord>();
  hidden = new Set<string>();

  async context(idUser: string, idWorkout: string): Promise<WorkoutContext | null> {
    const found = this.workouts.get(idWorkout);
    if (!found) return null;
    const horseless = !this.horses.has(found.record.idHorse);
    const accessType = horseless ? null : (this.access.get(`${idUser}|${found.record.idHorse}`) ?? null);
    const visible = !this.hidden.has(`${idUser}|${idWorkout}`) && (horseless ? found.record.createdBy === idUser : accessType !== null);
    return { workout: { ...found.record }, laps: [...found.laps], marks: this.marks.get(`${idUser}|${idWorkout}`) ?? null, accessType, horseless, visible };
  }
  async horseAccess(idUser: string, idHorse: string) {
    return { exists: this.horses.has(idHorse), accessType: this.access.get(`${idUser}|${idHorse}`) ?? null };
  }
  async createWorkout(idUser: string, idWorkout: string, write: WorkoutWrite) {
    if (this.workouts.has(idWorkout)) return false;
    this.workouts.set(idWorkout, {
      record: record({ id: idWorkout, idHorse: write.idHorse ?? '', createdBy: idUser, updatedBy: idUser, workoutTime: write.workoutTime ?? '', ...(write.fields as Partial<WorkoutRecord>) }),
      laps: write.laps ?? [],
    });
    return true;
  }
  async updateWorkout(idUser: string, idWorkout: string, baseVersion: number, write: WorkoutWrite) {
    const found = this.workouts.get(idWorkout);
    if (!found || found.record.version !== baseVersion) return false;
    this.writes.push(write);
    Object.assign(found.record, write.fields, { updatedBy: idUser, version: baseVersion + 1 });
    // El comentario de quien agendó lo mueve la consulta real: lo certifica `certify-workouts.mjs`.
    if (write.takeover) found.record.createdBy = idUser;
    if (write.idHorse !== undefined) found.record.idHorse = write.idHorse;
    if (write.laps) found.laps = write.laps;
    return true;
  }
  // 4.2b: el falso ve con cualquier acceso; pierde quien está en el de antes y no en el nuevo (el Guest y el bloqueado los cuenta la
  // consulta real, con sus fechas: eso lo certifica `certify-workouts.mjs`).
  writes: WorkoutWrite[] = [];
  async losingViewers(_idWorkout: string, fromHorse: string, toHorse: string) {
    const users = [...this.access.keys()].filter((key) => key.endsWith(`|${fromHorse}`)).map((key) => key.split('|')[0]!);
    return users
      .filter((idUser) => !this.access.has(`${idUser}|${toHorse}`))
      .sort()
      .map((idUser) => ({ idUser, firstName: idUser, lastName: 'Cert' }));
  }
  async updateMedia(idUser: string, idWorkout: string, update: MediaUpdate) {
    const found = this.workouts.get(idWorkout);
    if (!found) return false;
    const next = update(found.record.media);
    if (next === null) return false;
    Object.assign(found.record, { media: next, updatedBy: idUser, version: found.record.version + 1 });
    return true;
  }
  async setMarks(idUser: string, idWorkout: string, marks: { isFavorite?: boolean; isNew?: boolean }) {
    const key = `${idUser}|${idWorkout}`;
    const current = this.marks.get(key) ?? { isFavorite: 0, isNew: 0 };
    if (marks.isFavorite !== undefined) current.isFavorite = marks.isFavorite ? 1 : 0;
    if (marks.isNew !== undefined) current.isNew = marks.isNew ? 1 : 0;
    this.marks.set(key, current);
  }
  async findComment(idWorkout: string, idUser: string) {
    return this.commentsByKey.get(`${idWorkout}|${idUser}`) ?? null;
  }
  async putComment(idWorkout: string, idUser: string, id: string, comments: string, isVisibleComments: number) {
    const existing = this.commentsByKey.get(`${idWorkout}|${idUser}`);
    this.commentsByKey.set(`${idWorkout}|${idUser}`, { id: existing?.id ?? id, idWorkout, idUser, comments, isVisibleComments, updatedAt: '' });
  }
  async deleteComment(idWorkout: string, idUser: string) {
    return this.commentsByKey.delete(`${idWorkout}|${idUser}`);
  }
  async deleteWorkout(idWorkout: string) {
    this.received = this.received.filter((row) => row.idWorkout !== idWorkout);
    return this.workouts.delete(idWorkout) ? { workout: 1 } : null;
  }
  async changes(_idUser: string, _after: Cursor | null, _limit: number): Promise<WorkoutChangeRow[]> {
    return [];
  }
  async contexts(idUser: string, ids: string[]) {
    return (await Promise.all(ids.map((id) => this.context(idUser, id)))).filter((item): item is WorkoutContext => item !== null);
  }
  async comments(ids: string[]) {
    return [...this.commentsByKey.values()].filter((item) => ids.includes(item.id));
  }
  // Los avisos y los enlaces: el aviso se anota; los enlaces, por su huella.
  links = new Map<string, ShareLinkRow>();
  disabled = new Set<string>();
  async noticeSubject() {
    return null;
  }
  async noticeRecipients() {
    return [];
  }
  async saveNotices() {}
  async pushTargets() {
    return [];
  }
  async findShareLink(tokenHash: string) {
    return this.links.get(tokenHash) ?? null;
  }
  async createShareLink(row: Omit<ShareLinkRow, 'registerDate'>) {
    if (!this.links.has(row.tokenHash)) this.links.set(row.tokenHash, { ...row, registerDate: '' });
  }
  async sharer(idUser: string) {
    return { firstName: idUser, lastName: 'Cert', status: this.disabled.has(idUser) ? 0 : 1 };
  }
  async publicHorse() {
    return { name: 'Cert horse' };
  }
  // 4.7b: lo recibido, por persona y enlace; solo cuentan los enlaces que existen.
  received: { idUser: string; idShare: string; idWorkout: string; isFavorite: number; createdAt: string }[] = [];
  async receivedRows(idUser: string, idWorkout?: string): Promise<ReceivedRow[]> {
    const links = new Map([...this.links.values()].map((link) => [link.id, link]));
    return this.received
      .filter((row) => row.idUser === idUser && (idWorkout === undefined || row.idWorkout === idWorkout) && links.has(row.idShare))
      .map((row) => ({ link: links.get(row.idShare)!, isFavorite: row.isFavorite, createdAt: row.createdAt }));
  }
  async addReceived(idUser: string, link: ShareLinkRow) {
    if (!this.received.some((row) => row.idUser === idUser && row.idShare === link.id)) {
      this.received.push({ idUser, idShare: link.id, idWorkout: link.idWorkout, isFavorite: 0, createdAt: String(this.received.length).padStart(4, '0') });
    }
  }
  async removeReceived(idUser: string, idWorkout: string) {
    const before = this.received.length;
    this.received = this.received.filter((row) => !(row.idUser === idUser && row.idWorkout === idWorkout));
    return before - this.received.length;
  }
  async setReceivedFavorite(idUser: string, idWorkout: string, isFavorite: boolean) {
    for (const row of this.received) if (row.idUser === idUser && row.idWorkout === idWorkout) row.isFavorite = isFavorite ? 1 : 0;
  }
}

const users = { findUserById: async (id: string) => ({ id, status: 1, firstName: 'x', lastName: 'y' }) } as unknown as AuthRepository;
function build() {
  const store = new FakeStore();
  store.access.set('owner|h1', 'Owner');
  store.access.set('trainer|h1', 'Trainer');
  store.access.set('trainer2|h1', 'Trainer');
  store.access.set('guest|h1', 'Guest');
  store.access.set('blocked|h1', 'Blocked');
  const notices: [string, string, string][] = [];
  const sink = { created: (idActor: string, idWorkout: string, kind: string) => void notices.push([idActor, idWorkout, kind]) };
  const service = new WorkoutsService(users, store, { notices: sink, shareSecret: 'k'.repeat(32), publicBaseUrl: 'https://api.example.invalid/v2' });
  return { store, service, notices };
}
const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof AppError ? error.code : String(error);
  }
};
const NEW = { baseVersion: 0, idHorse: 'h1', date: '2026-12-08T06:42:10', laps: [13, 25.6, 38.1], surface: 'Dirt' as const };

describe('PUT /workouts/:id (4.2)', () => {
  it('creates with laps; a retry answers 200 without writing; another baseVersion is a 409', async () => {
    const { service } = build();
    const id = randomUUID();
    const created = await service.putWorkout('trainer', id, NEW);
    expect(created.status).toBe(201);
    expect((created.body as { laps: unknown[] }).laps).toHaveLength(3);
    expect((await service.putWorkout('trainer', id, NEW)).status).toBe(200);
    expect(await code(service.putWorkout('trainer', id, { baseVersion: 5, trainer: 'x' }))).toBe('VERSION_CONFLICT');
  });

  it('keeps the place offset (§ 7.5): validated from −720 to 840, returned in the view, and a retry with it is still a retry', async () => {
    expect(putWorkoutSchema.safeParse({ ...NEW, idHorse: randomUUID(), utcOffset: -360 }).success).toBe(true);
    expect(putWorkoutSchema.safeParse({ ...NEW, idHorse: randomUUID(), utcOffset: null }).success).toBe(true);
    expect(putWorkoutSchema.safeParse({ ...NEW, idHorse: randomUUID(), utcOffset: -721 }).success).toBe(false);
    expect(putWorkoutSchema.safeParse({ ...NEW, idHorse: randomUUID(), utcOffset: 841 }).success).toBe(false);
    expect(putWorkoutSchema.safeParse({ ...NEW, idHorse: randomUUID(), utcOffset: 330.5 }).success).toBe(false);
    const { service } = build();
    const id = randomUUID();
    const created = await service.putWorkout('trainer', id, { ...NEW, utcOffset: -360 });
    expect((created.body as { workout: { utcOffset: number | null } }).workout.utcOffset).toBe(-360);
    expect((await service.putWorkout('trainer', id, { ...NEW, utcOffset: -360 })).status).toBe(200);
    const old = await service.putWorkout('trainer', randomUUID(), NEW);
    expect((old.body as { workout: { utcOffset: number | null } }).workout.utcOffset).toBeNull();
  });

  // Las nueve salidas del cronómetro (`TrackStart`, en la app). «02 Furlongs Plus», salir en la raya, faltaba: 29 trabajos de la
  // 2.3.1 nunca subieron (360_DATOS_231).
  it('takes every start of the chronometer, also the wire; an unknown distance is rejected', async () => {
    for (const distance of ['02 Furlongs Plus', 'Gate A', 'Gate B', '01 Furlongs', '02 Furlongs', '03 Furlongs', '04 Furlongs', '05 Furlongs', '06 Furlongs']) {
      expect(putWorkoutSchema.safeParse({ ...NEW, idHorse: randomUUID(), distance }).success, distance).toBe(true);
    }
    expect(putWorkoutSchema.safeParse({ ...NEW, idHorse: randomUUID(), distance: '03 Furlongs Plus' }).success).toBe(false);
    const { service } = build();
    const id = randomUUID();
    const wire = { ...NEW, distance: '02 Furlongs Plus' as const };
    const created = await service.putWorkout('trainer', id, wire);
    expect((created.body as { workout: { distance: string } }).workout.distance).toBe('02 Furlongs Plus');
    expect((await service.putWorkout('trainer', id, wire)).status).toBe(200);
  });

  it('only Owner and Trainer create in a horse; an unknown or foreign horse waits as PARENT_NOT_FOUND', async () => {
    const { service } = build();
    expect(await code(service.putWorkout('guest', randomUUID(), NEW))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('blocked', randomUUID(), NEW))).toBe('ACCESS_BLOCKED');
    expect(await code(service.putWorkout('stranger', randomUUID(), NEW))).toBe('PARENT_NOT_FOUND');
    expect(await code(service.putWorkout('owner', randomUUID(), { ...NEW, idHorse: 'not-yet' }))).toBe('PARENT_NOT_FOUND');
    expect(await code(service.putWorkout('owner', randomUUID(), { baseVersion: 0 }))).toBe('VALIDATION_FAILED');
  });

  it('Owner edits any; a Trainer only his own; a Guest none; the comment is the creator’s', async () => {
    const { service } = build();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    expect((await service.putWorkout('owner', id, { baseVersion: 1, trainer: 'Owner edits' })).status).toBe(200);
    expect(await code(service.putWorkout('trainer2', id, { baseVersion: 2, trainer: 'x' }))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('guest', id, { baseVersion: 2, trainer: 'x' }))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('owner', id, { baseVersion: 2, comments: 'x' }))).toBe('VALIDATION_FAILED');
  });

  it('laps are written once: the same laps are fine, others are LAPS_LOCKED; a scheduled one receives them', async () => {
    const { service } = build();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    expect(await code(service.putWorkout('trainer', id, { baseVersion: 1, laps: [12, 24] }))).toBe('LAPS_LOCKED');
    const scheduled = randomUUID();
    await service.putWorkout('trainer', scheduled, { baseVersion: 0, idHorse: 'h1', date: '2026-12-09T06:00:00', isCalendar: 1 });
    const executed = await service.putWorkout('trainer', scheduled, { baseVersion: 1, isCalendar: 0, laps: [13] });
    expect((executed.body as { laps: unknown[] }).laps).toHaveLength(1);
  });

  it('4.2c: whoever trains the horse times a scheduled one of somebody else, and it becomes theirs', async () => {
    const { service, store, notices } = build();
    const schedule = async (by: string) => {
      const id = randomUUID();
      await service.putWorkout(by, id, { baseVersion: 0, idHorse: 'h1', date: '2026-12-09T06:00:00', isCalendar: 1 });
      return id;
    };
    const run = { baseVersion: 1, isCalendar: 0 as const, laps: [13, 25.6], comments: 'mine', isVisibleComments: 1 as const };
    for (const [by, who] of [['owner', 'trainer'], ['trainer2', 'trainer'], ['trainer', 'owner']] as const) {
      const id = await schedule(by);
      expect((await service.putWorkout(who, id, run)).status).toBe(200);
      expect(store.workouts.get(id)!.record.createdBy).toBe(who);
      expect(store.writes.at(-1)!.takeover).toBe(true);
      expect(notices.at(-1)).toEqual([who, id, 'executed']);
      // Se perdió la respuesta y el teléfono reintenta: 200, sin escribir ni avisar otra vez.
      const before = [store.writes.length, notices.length];
      expect((await service.putWorkout(who, id, run)).status).toBe(200);
      expect([store.writes.length, notices.length]).toEqual(before);
    }
    // Solo ejecutar: ni editarlo, ni borrarlo, ni quitarle la marca sin lapsos. El Guest y el bloqueado, nada.
    const id = await schedule('owner');
    expect(await code(service.putWorkout('trainer', id, { baseVersion: 1, trainer: 'x' }))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('trainer', id, { baseVersion: 1, isCalendar: 0 }))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('trainer', id, { baseVersion: 1, laps: [13] }))).toBe('FORBIDDEN');
    expect(await code(service.deleteWorkout('trainer', id))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('guest', id, run))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('blocked', id, run))).toBe('ACCESS_BLOCKED');
    // La versión cambió mientras tanto: 409. Dos lo cronometran: el segundo recibe 409 con la copia, no FORBIDDEN.
    expect(await code(service.putWorkout('trainer', id, { ...run, baseVersion: 7 }))).toBe('VERSION_CONFLICT');
    await service.putWorkout('trainer', id, run);
    expect(await code(service.putWorkout('trainer2', id, { ...run, laps: [14] }))).toBe('VERSION_CONFLICT');
    expect(store.workouts.get(id)!.record.createdBy).toBe('trainer');
  });

  it('a horse is assigned to a horseless workout by its Owner or Trainer, and is never removed', async () => {
    const { service, store } = build();
    const id = randomUUID();
    await service.putWorkout('trainer', id, { ...NEW, idHorse: null });
    const assigned = await service.putWorkout('trainer', id, { baseVersion: 1, idHorse: 'h1' });
    expect((assigned.body as { workout: { idHorse: string } }).workout.idHorse).toBe('h1');
    // Asignar no es cambiar: no hay caballo de antes.
    expect(store.writes.at(-1)?.fromHorse).toBeUndefined();
    expect(await code(service.putWorkout('owner', id, { baseVersion: 2, idHorse: null }))).toBe('HORSE_LOCKED');
    const other = randomUUID();
    await service.putWorkout('blocked', other, { ...NEW, idHorse: null });
    expect(await code(service.putWorkout('blocked', other, { baseVersion: 1, idHorse: 'h1' }))).toBe('ACCESS_BLOCKED');
  });
});

describe('change the horse (4.2b, Luis 9-Dic)', () => {
  // h2: el Owner y el Trainer de h1 están también en h2 como Trainer; el Guest de h1 es Guest en h2; trainer2 no está en h2.
  function withSecondHorse() {
    const built = build();
    built.store.horses.add('h2');
    built.store.access.set('owner|h2', 'Trainer');
    built.store.access.set('trainer|h2', 'Owner');
    built.store.access.set('guest|h2', 'Guest');
    built.store.access.set('blocked|h2', 'Blocked');
    return built;
  }

  it('whoever edits it moves it to a horse where they are Owner or Trainer, with the horse of before for the tombstones', async () => {
    const { service, store } = withSecondHorse();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    const moved = await service.putWorkout('owner', id, { baseVersion: 1, idHorse: 'h2' });
    expect((moved.body as { workout: { idHorse: string } }).workout.idHorse).toBe('h2');
    expect(store.writes.at(-1)).toMatchObject({ idHorse: 'h2', fromHorse: 'h1' });
    // Y el Trainer que lo hizo lo devuelve.
    expect((await service.putWorkout('trainer', id, { baseVersion: 2, idHorse: 'h1' })).status).toBe(200);
    expect(store.writes.at(-1)).toMatchObject({ idHorse: 'h1', fromHorse: 'h2' });
  });

  it('nobody else: a Trainer with a workout not his, a Guest; and only to a horse where they create', async () => {
    const { service } = withSecondHorse();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    expect(await code(service.putWorkout('trainer2', id, { baseVersion: 1, idHorse: 'h2' }))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('guest', id, { baseVersion: 1, idHorse: 'h2' }))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('blocked', id, { baseVersion: 1, idHorse: 'h2' }))).toBe('ACCESS_BLOCKED');
    expect(await code(service.putWorkout('owner', id, { baseVersion: 1, idHorse: 'h-unknown' }))).toBe('HORSE_NOT_FOUND');
    // El Owner de h1 es Guest en h3: no puede pasarlo allí.
    const { service: other, store } = withSecondHorse();
    store.horses.add('h3');
    store.access.set('owner|h3', 'Guest');
    const mine = randomUUID();
    await other.putWorkout('trainer', mine, NEW);
    expect(await code(other.putWorkout('owner', mine, { baseVersion: 1, idHorse: 'h3' }))).toBe('FORBIDDEN');
  });

  it('after the move, who edits it is decided in the new horse; the same horse again is a no-op, another baseVersion a 409', async () => {
    const { service } = withSecondHorse();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    await service.putWorkout('owner', id, { baseVersion: 1, idHorse: 'h2' });
    // En h2 el Owner de h1 es Trainer de un trabajo que no hizo: ya no lo edita. El Trainer que lo hizo es Owner de h2.
    expect(await code(service.putWorkout('owner', id, { baseVersion: 2, trainer: 'x' }))).toBe('FORBIDDEN');
    expect(await code(service.putWorkout('trainer', id, { baseVersion: 1, idHorse: 'h2' }))).toBe('VERSION_CONFLICT');
    expect((await service.putWorkout('trainer', id, { baseVersion: 2, idHorse: 'h2' })).status).toBe(200);
  });

  it('before confirming: who stops seeing it, with names only for the Owner of the horse of today', async () => {
    const { service, store } = withSecondHorse();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    const forOwner = await service.horseChange('owner', id, 'h2');
    expect(forOwner).toEqual({ losing: { count: 1, users: [{ idUser: 'trainer2', firstName: 'trainer2', lastName: 'Cert' }] } });
    const forTrainer = await service.horseChange('trainer', id, 'h2');
    expect(forTrainer).toEqual({ losing: { count: 1, users: null } });
    expect(await service.horseChange('owner', id, 'h1')).toEqual({ losing: { count: 0, users: [] } });
    expect(await code(service.horseChange('trainer2', id, 'h2'))).toBe('FORBIDDEN');
    expect(await code(service.horseChange('owner', id, 'h-unknown'))).toBe('HORSE_NOT_FOUND');
    expect(await code(service.horseChange('owner', randomUUID(), 'h2'))).toBe('WORKOUT_NOT_FOUND');
    // No escribe nada.
    expect(store.writes).toHaveLength(0);
  });

  it('validates the horse in the query, strictly', () => {
    expect(horseChangeQuerySchema.safeParse({ idHorse: randomUUID() }).success).toBe(true);
    expect(horseChangeQuerySchema.safeParse({ idHorse: randomUUID(), extra: '1' }).success).toBe(false);
    expect(horseChangeQuerySchema.safeParse({}).success).toBe(false);
  });
});

describe('marks, comments and delete (4.3 to 4.5)', () => {
  it('marks for whoever sees it, never the blocked; comments for non-creators, private by default', async () => {
    const { service, store } = build();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    expect((await service.setMarks('guest', id, { isFavorite: true })).me.isFavorite).toBe(true);
    expect(await code(service.setMarks('blocked', id, { isFavorite: true }))).toBe('ACCESS_BLOCKED');
    const comment = await service.putComment('guest', id, { id: randomUUID(), comments: 'buen trabajo', isVisibleComments: 0 });
    expect(comment).toMatchObject({ comments: 'buen trabajo', isVisibleComments: 0 });
    expect(await code(service.putComment('trainer', id, { id: randomUUID(), comments: 'x', isVisibleComments: 1 }))).toBe('VALIDATION_FAILED');
    expect((await service.deleteComment('guest', id)).removed).toBe(true);
    store.hidden.add(`guest|${id}`);
    expect(await code(service.setMarks('guest', id, { isFavorite: false }))).toBe('WORKOUT_NOT_FOUND');
  });

  it('delete: Owner any, Trainer his own, Guest never; a retry is safe', async () => {
    const { service } = build();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    expect(await code(service.deleteWorkout('guest', id))).toBe('FORBIDDEN');
    expect(await code(service.deleteWorkout('trainer2', id))).toBe('FORBIDDEN');
    expect(await service.deleteWorkout('owner', id)).toEqual({ removed: true });
    expect(await service.deleteWorkout('owner', id)).toEqual({ removed: false });
  });
});

describe('the notice on create (4.2, API 1 fcm.service)', () => {
  it('scheduled on create, executed with laps, and once more only when a scheduled one receives its laps', async () => {
    const { service, notices } = build();
    const done = randomUUID();
    await service.putWorkout('trainer', done, NEW);
    await service.putWorkout('trainer', done, NEW);
    await service.putWorkout('trainer', done, { baseVersion: 1, trainer: 'edit' });
    const later = randomUUID();
    await service.putWorkout('trainer', later, { baseVersion: 0, idHorse: 'h1', date: '2026-12-09T06:00:00', isCalendar: 1 });
    await service.putWorkout('trainer', later, { baseVersion: 1, isCalendar: 0, laps: [13] });
    await service.putWorkout('trainer', randomUUID(), { ...NEW, laps: undefined });
    expect(notices).toEqual([
      ['trainer', done, 'executed'],
      ['trainer', later, 'scheduled'],
      ['trainer', later, 'executed'],
    ]);
  });

  it('stays quiet about old news: done over 24 hours ago, or scheduled for a time already past', () => {
    const at = (iso: string) => Date.parse(iso);
    // Costa Rica: las 6:42 del lugar son las 12:42 UTC.
    const place = { date: '2026-12-08T06:42:00', utcOffset: -360 };
    expect(isOldNews('executed', place, at('2026-12-08T12:43:00Z'))).toBe(false);
    expect(isOldNews('executed', place, at('2026-12-09T12:42:00Z'))).toBe(false);
    expect(isOldNews('executed', place, at('2026-12-09T12:42:01Z'))).toBe(true);
    expect(isOldNews('scheduled', place, at('2026-12-08T12:41:59Z'))).toBe(false);
    expect(isOldNews('scheduled', place, at('2026-12-08T12:42:00Z'))).toBe(true);
    // Sin desfase (los de la 2.3.1), la zona de la base: −300. Un desfase 0 es un desfase.
    expect(isOldNews('scheduled', { ...place, utcOffset: null }, at('2026-12-08T11:41:59Z'))).toBe(false);
    expect(isOldNews('scheduled', { ...place, utcOffset: null }, at('2026-12-08T11:42:00Z'))).toBe(true);
    expect(isOldNews('scheduled', { ...place, utcOffset: 0 }, at('2026-12-08T06:42:00Z'))).toBe(true);
    // Un reloj adelantado no calla el aviso, ni una fecha que no se lee.
    expect(isOldNews('executed', place, at('2026-12-01T00:00:00Z'))).toBe(false);
    expect(isOldNews('executed', { date: '', utcOffset: null }, at('2026-12-08T12:00:00Z'))).toBe(false);
  });

  it('keeps the API 1 words, and its image is the first public photo', () => {
    const subject = {
      idWorkout: 'w1', date: '2026-02-11T15:10:35', utcOffset: null, idHorse: 'h1', horseName: 'Cachimaguire', actorName: 'Ana Cert',
      media: [
        { filename: 'https://x.invalid/private.jpg', type: 'image/jpeg', audience: 'private' },
        { filename: 'x.invalid/v.mp4', type: 'video/mp4' },
        { filename: 'x.invalid/public.jpg', type: 'image/jpeg' },
      ],
    };
    const executed = noticeContent('executed', subject, 'u1');
    expect(executed.title).toBe('Workout Completed');
    expect(executed.body).toBe('Ana Cert completed a workout for Cachimaguire on 2/11/2026');
    expect(executed.payload).toMatchObject({ typeElement: 'new_workout', workoutId: 'w1', idHorse: 'h1', horseName: 'Cachimaguire', executedBy: 'u1', imageUrl: 'https://x.invalid/public.jpg' });
    const scheduled = noticeContent('scheduled', { ...subject, horseName: null, media: null }, 'u1');
    expect(scheduled.body).toBe('Ana Cert scheduled a workout for 2/11/2026');
    expect(scheduled.payload).toMatchObject({ typeElement: 'schedule_workout', horseName: 'Unassigned' });
    expect(scheduled.imageUrl).toBeNull();
  });

  it('builds the API 1 FCM message: sound, channel, thread and image', () => {
    const message = fcmMessage(['t1'], { title: 'T', body: 'B', data: { typeElement: 'new_workout' }, threadId: 'workout-h1', imageUrl: 'https://x.invalid/a.jpg' });
    expect(message).toMatchObject({
      apns: { payload: { aps: { sound: 'first_call.caf', 'thread-id': 'workout-h1' } } },
      android: { notification: { sound: 'first_call', channelId: 'equitime_chronometer_id', imageUrl: 'https://x.invalid/a.jpg' } },
      data: { typeElement: 'new_workout' },
    });
    // El FID de la 2.5 va en `fids`; el token de la 2.3.1, en `tokens` (decisión 46 de eAuction).
    expect(isFid('cAbCdEfGhIjKlMnOpQrStU')).toBe(true);
    expect(isFid('dXyZ:APA91bH-largo')).toBe(false);
    expect(fcmMessage(['cAbCdEfGhIjKlMnOpQrStU'], { title: 'T', body: 'B', data: {}, threadId: 'x', imageUrl: null }, 'fids')).toHaveProperty('fids');
    // El canal: el nuevo de la 2.5 para el FID; el de siempre para el token de la 2.3.1 (360_PUSH_20261211, hallazgo 2).
    const notice = { title: 'T', body: 'B', data: {}, threadId: 'x', imageUrl: null };
    // El número del ícono: los sin leer, solo para la 2.5; la 2.3.1 sigue con el 1 del API 1.
    const badge = (message: Record<string, unknown>) => (message.apns as { payload: { aps: { badge: number } } }).payload.aps.badge;
    expect(badge(fcmMessage(['cAbCdEfGhIjKlMnOpQrStU'], { ...notice, badge: 3 }, 'fids'))).toBe(3);
    expect(badge(fcmMessage(['dXyZ:APA91bH-largo'], { ...notice, badge: 3 }, 'tokens'))).toBe(1);
    const channel = (message: Record<string, unknown>) =>
      ((message.android as Record<string, unknown>).notification as Record<string, unknown>).channelId;
    expect(channel(fcmMessage(['cAbCdEfGhIjKlMnOpQrStU'], notice, 'fids'))).toBe('equitime_avisos');
    expect(channel(fcmMessage(['dXyZ:APA91bH-largo'], notice, 'tokens'))).toBe('equitime_chronometer_id');
  });
});

describe('share links (4.7)', () => {
  const ALL = { photos: true, videos: false, audios: false, details: true };
  it('Owner and the Trainer who made it share; the same combination gives the same link (N7)', async () => {
    const { service, store } = build();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    const first = await service.createShareLink('trainer', id, ALL);
    expect(first.status).toBe(201);
    const again = await service.createShareLink('trainer', id, ALL);
    expect(again.status).toBe(200);
    expect((again.body as { url: string }).url).toBe((first.body as { url: string }).url);
    expect((first.body as { url: string }).url).toMatch(/^https:\/\/api\.example\.invalid\/v2\/w\/[A-Za-z0-9_-]{22}$/);
    expect((await service.createShareLink('trainer', id, { ...ALL, videos: true })).status).toBe(201);
    expect((await service.createShareLink('owner', id, ALL)).status).toBe(201);
    expect(store.links.size).toBe(3);
    expect(await code(service.createShareLink('trainer2', id, ALL))).toBe('FORBIDDEN');
    expect(await code(service.createShareLink('guest', id, ALL))).toBe('FORBIDDEN');
    expect(await code(service.createShareLink('blocked', id, ALL))).toBe('ACCESS_BLOCKED');
    expect(await code(service.createShareLink('stranger', id, ALL))).toBe('WORKOUT_NOT_FOUND');
  });

  it('opens without a session; dies when the sharer can no longer share; a scheduled one is not shown', async () => {
    const { service, store } = build();
    const id = randomUUID();
    await service.putWorkout('trainer', id, NEW);
    const url = (await service.createShareLink('trainer', id, ALL)).body as { url: string };
    const shareCode = url.url.split('/w/')[1]!;
    const view = (await service.publicShare(shareCode)) as { laps: unknown[]; workout: Record<string, unknown>; sharedBy: { firstName: string } };
    expect(view.laps).toHaveLength(3);
    expect(view.workout.trainer).toBeDefined();
    expect(view.sharedBy.firstName).toBe('trainer');
    expect(await code(service.publicShare('A'.repeat(22)))).toBe('SHARE_LINK_NOT_FOUND');
    store.disabled.add('trainer');
    expect(await code(service.publicShare(shareCode))).toBe('SHARE_LINK_NOT_FOUND');
    store.disabled.delete('trainer');
    store.access.set('trainer|h1', 'Guest');
    expect(await code(service.publicShare(shareCode))).toBe('SHARE_LINK_NOT_FOUND');
    store.access.set('trainer|h1', 'Trainer');
    store.workouts.get(id)!.record.isCalendar = 1;
    expect(await code(service.publicShare(shareCode))).toBe('SHARE_LINK_NOT_FOUND');
  });

  it('shows the basics always, details only if asked, and only public files of the chosen kinds', () => {
    const workout = record({
      trainer: 'T', media: [
        { filename: 'https://x.invalid/p.jpg', type: 'image/jpeg' },
        { filename: 'https://x.invalid/s.jpg', type: 'image/jpeg', audience: 'private' },
        { filename: 'https://x.invalid/t.jpg', type: 'image/jpeg', audience: 'team' },
        { filename: 'https://x.invalid/v.mp4', type: 'video/mp4' },
        { filename: 'https://x.invalid/a.m4a', type: 'audio/mp4' },
      ],
    });
    const basic = publicShareView(contextOf(workout, 'Trainer'), { photos: true, videos: false, audios: false, details: false }, null, { firstName: 'A', lastName: 'B' }, 'https://x.invalid');
    expect(basic.media.map((item) => item.url)).toEqual(['https://x.invalid/p.jpg']);
    expect('trainer' in basic.workout).toBe(false);
    expect('comments' in basic.workout).toBe(false);
    const full = publicShareView(contextOf(workout, 'Trainer'), { photos: true, videos: true, audios: true, details: true }, null, { firstName: 'A', lastName: 'B' }, 'https://x.invalid');
    expect(full.media).toHaveLength(3);
    expect(full.workout.trainer).toBe('T');
  });
});

// 4.7b: recibir un trabajo en la app (360_ENLACE_TRABAJO_20261214 y su maqueta; reglas del 8-Dic y decisiones del 14-Dic).
describe('receive a workout in the app (4.7b)', () => {
  const BASIC = { photos: false, videos: false, audios: false, details: false };
  const MEDIA = [
    { filename: 'p.jpg', type: 'image/jpeg' },
    { filename: 'v.mp4', type: 'video/mp4' },
    { filename: 't.jpg', type: 'image/jpeg', audience: 'team' },
  ];
  async function shared(options = BASIC) {
    const built = build();
    const id = randomUUID();
    await built.service.putWorkout('trainer', id, { ...NEW, trainer: 'T', comments: 'mine', isVisibleComments: 1 });
    built.store.workouts.get(id)!.record.media = MEDIA;
    const link = async (opts: typeof BASIC, by = 'trainer') => ((await built.service.createShareLink(by, id, opts)).body as { url: string }).url.split('/w/')[1]!;
    return { ...built, id, link, first: await link(options) };
  }
  type Item = { workout: Record<string, unknown>; me: { isFavorite: boolean }; sharedBy: { firstName: string }; options: typeof BASIC };
  const list = async (service: WorkoutsService, who: string) => (await service.receivedList(who)).received as unknown as Item[];

  it('tells what would happen, and changes nothing: open, new, before, blocked', async () => {
    const { service, store, id, first } = await shared();
    const outcome = async (who: string) => ((await service.receivePreview(who, first)) as { outcome: string }).outcome;
    expect(await outcome('trainer')).toBe('open');
    expect(await outcome('owner')).toBe('open');
    expect(await outcome('guest')).toBe('open');
    expect(await outcome('stranger')).toBe('new');
    expect(await outcome('blocked')).toBe('blocked');
    store.hidden.add(`guest|${id}`);
    expect(await outcome('guest')).toBe('before');
    const preview = (await service.receivePreview('stranger', first)) as Record<string, unknown>;
    expect(preview).toMatchObject({ idWorkout: id, horse: { name: 'Cert horse' }, sharedBy: { firstName: 'trainer' }, options: BASIC });
    expect(store.received).toHaveLength(0);
    expect(await code(service.receivePreview('stranger', 'A'.repeat(22)))).toBe('SHARE_LINK_NOT_FOUND');
  });

  it('adds it read-only with only what was chosen; the blocked cannot; who already sees it stores nothing', async () => {
    const { service, store, first } = await shared();
    expect(await code(service.receiveAccept('blocked', first))).toBe('ACCESS_BLOCKED');
    expect(await service.receiveAccept('owner', first)).toEqual({ outcome: 'open' });
    expect(store.received).toHaveLength(0);
    const added = (await service.receiveAccept('stranger', first)) as { outcome: string; received: Item };
    expect(added.outcome).toBe('added');
    expect(added.received.workout).toMatchObject({ trainer: '', comments: '', isVisibleComments: 0, weatherData: null, media: [] });
    expect(added.received.sharedBy.firstName).toBe('trainer');
    // El nombre del caballo, para quien no lo tiene en el teléfono.
    expect((added.received as unknown as { horse: { name: string } }).horse.name).toBe('Cert horse');
    // Repetir es seguro, y ahora es «open».
    await service.receiveAccept('stranger', first);
    expect(store.received).toHaveLength(1);
    expect(((await service.receivePreview('stranger', first)) as { outcome: string }).outcome).toBe('open');
    expect(await list(service, 'stranger')).toHaveLength(1);
  });

  it('sums the options of several links (decision 4), keeps only public files of those kinds and the details if chosen', async () => {
    const { service, link, first } = await shared();
    await service.receiveAccept('stranger', first);
    await service.receiveAccept('stranger', await link({ ...BASIC, photos: true, details: true }));
    const [item] = await list(service, 'stranger');
    expect(item!.options).toEqual({ ...BASIC, photos: true, details: true });
    expect((item!.workout.media as { filename: string }[]).map((file) => file.filename)).toEqual(['p.jpg']);
    expect(item!.workout.trainer).toBe('T');
    expect(item!.workout.comments).toBe('');
  });

  it('the Guest adds one from before joining (decision 1), and it leaves the list once seen the normal way', async () => {
    const { service, store, id, first } = await shared();
    store.hidden.add(`guest|${id}`);
    expect(((await service.receiveAccept('guest', first)) as { outcome: string }).outcome).toBe('added');
    expect(await list(service, 'guest')).toHaveLength(1);
    store.hidden.delete(`guest|${id}`);
    expect(await list(service, 'guest')).toHaveLength(0);
  });

  it('keeps its own favorite, outside userhorseworkout; removing is safe to repeat', async () => {
    const { service, store, id, first } = await shared();
    await service.receiveAccept('stranger', first);
    const marked = (await service.setMarks('stranger', id, { isFavorite: true })) as unknown as Item;
    expect(marked.me.isFavorite).toBe(true);
    expect(store.marks.has(`stranger|${id}`)).toBe(false);
    expect((await list(service, 'stranger'))[0]!.me.isFavorite).toBe(true);
    expect(await service.removeReceived('stranger', id)).toEqual({ removed: true });
    expect(await service.removeReceived('stranger', id)).toEqual({ removed: false });
    expect(await list(service, 'stranger')).toHaveLength(0);
    expect(await code(service.setMarks('stranger', id, { isFavorite: true }))).toBe('WORKOUT_NOT_FOUND');
  });

  it('disappears when the sharer loses the permission, is disabled, is blocked, or the workout is deleted (rule 3)', async () => {
    const { service, store, id, first } = await shared();
    await service.receiveAccept('stranger', first);
    store.access.set('trainer|h1', 'Guest');
    expect(await list(service, 'stranger')).toHaveLength(0);
    store.access.set('trainer|h1', 'Trainer');
    store.disabled.add('trainer');
    expect(await list(service, 'stranger')).toHaveLength(0);
    store.disabled.delete('trainer');
    expect(await list(service, 'stranger')).toHaveLength(1);
    store.access.set('stranger|h1', 'Blocked');
    expect(await list(service, 'stranger')).toHaveLength(0);
    store.access.delete('stranger|h1');
    await service.deleteWorkout('trainer', id);
    expect(await list(service, 'stranger')).toHaveLength(0);
    expect(store.received).toHaveLength(0);
  });

  it('works for a workout without a horse, shared by its creator', async () => {
    const { service } = build();
    const id = randomUUID();
    await service.putWorkout('owner', id, { ...NEW, idHorse: null });
    const shareCode = ((await service.createShareLink('owner', id, BASIC)).body as { url: string }).url.split('/w/')[1]!;
    const preview = (await service.receivePreview('stranger', shareCode)) as { outcome: string; horse: unknown };
    expect(preview).toMatchObject({ outcome: 'new', horse: null });
    expect(((await service.receiveAccept('stranger', shareCode)) as { outcome: string }).outcome).toBe('added');
  });
});
