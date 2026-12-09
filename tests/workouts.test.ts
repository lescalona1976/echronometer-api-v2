import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core/errors.js';
import {
  ZERO_HORSE,
  canEditWorkout,
  clock,
  lapInserts,
  lapSpeedMph,
  mediaView,
  normalizeLaps,
  parseClock,
  sameFields,
  sameLaps,
  workoutView,
  type CommentRecord,
  type Cursor,
  type LapRow,
  type WorkoutChangeRow,
  type WorkoutContext,
  type WorkoutRecord,
  type WorkoutsStore,
  type WorkoutWrite,
} from '../src/modules/workouts/workouts.model.js';
import { WorkoutsService } from '../src/modules/workouts/workouts.service.js';
import { mergeSorted } from '../src/shared/syncSources.js';
import type { AuthRepository } from '../src/modules/auth/auth.repository.js';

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
    id: randomUUID(), idHorse: 'h1', date: '2026-12-08T06:42:10', trainer: '', jockey: '', racecourse: '', surface: 'Dirt',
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
    Object.assign(found.record, write.fields, { updatedBy: idUser, version: baseVersion + 1 });
    if (write.idHorse !== undefined) found.record.idHorse = write.idHorse;
    if (write.laps) found.laps = write.laps;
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
}

const users = { findUserById: async (id: string) => ({ id, status: 1, firstName: 'x', lastName: 'y' }) } as unknown as AuthRepository;
function build() {
  const store = new FakeStore();
  store.access.set('owner|h1', 'Owner');
  store.access.set('trainer|h1', 'Trainer');
  store.access.set('trainer2|h1', 'Trainer');
  store.access.set('guest|h1', 'Guest');
  store.access.set('blocked|h1', 'Blocked');
  return { store, service: new WorkoutsService(users, store) };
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

  it('a horse is assigned only to a horseless workout, and only by its Owner or Trainer', async () => {
    const { service } = build();
    const id = randomUUID();
    await service.putWorkout('trainer', id, { ...NEW, idHorse: null });
    const assigned = await service.putWorkout('trainer', id, { baseVersion: 1, idHorse: 'h1' });
    expect((assigned.body as { workout: { idHorse: string } }).workout.idHorse).toBe('h1');
    expect(await code(service.putWorkout('owner', id, { baseVersion: 2, idHorse: null }))).toBe('HORSE_LOCKED');
    const other = randomUUID();
    await service.putWorkout('blocked', other, { ...NEW, idHorse: null });
    expect(await code(service.putWorkout('blocked', other, { baseVersion: 1, idHorse: 'h1' }))).toBe('ACCESS_BLOCKED');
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
