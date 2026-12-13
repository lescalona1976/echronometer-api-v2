import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core/errors.js';
import type { AuthRepository } from '../src/modules/auth/auth.repository.js';
import { FilesService, mediaItems } from '../src/modules/files/files.service.js';
import { readTicket } from '../src/modules/files/files.tickets.js';
import type { AccessRecord, HorseRecord, HorsesStore, MediaUpdate } from '../src/modules/horses/horses.model.js';
import type { LiveStore } from '../src/modules/live/live.model.js';
import type { MeRepository } from '../src/modules/me/me.repository.js';
import type { WorkoutContext, WorkoutRecord, WorkoutsStore } from '../src/modules/workouts/workouts.model.js';
import { Clock, FakeRepository, TEST_SECRET, makeUser } from './authFakes.js';
import { FakeFileStore } from './meFakes.js';

// 360 de archivos (9-Dic) y 04-TRABAJOS 4.6: la foto del caballo y los archivos del trabajo, sobre el mecanismo del avatar. Las
// consultas reales (la fila bloqueada y la versión) las certifica scripts/certify-files.mjs contra echronometer_test y Spaces.

const HORSE = randomUUID();
const WORKOUT = randomUUID();

function horseRecord(overrides: Partial<HorseRecord> = {}): HorseRecord {
  return {
    id: HORSE, name: 'Luna', registrationNumber: null, gender: 'Female', color: 'Bay', breed: null, sire: '', dame: '', dob: null,
    weight: null, height: null, media: null, status: 1, registerDate: null, createdBy: 'owner', updatedBy: 'owner', version: 1,
    updatedAt: '', ...overrides,
  };
}

function workoutRecord(overrides: Partial<WorkoutRecord> = {}): WorkoutRecord {
  return {
    id: WORKOUT, idHorse: HORSE, date: '2026-12-08T06:42:10', utcOffset: null, trainer: '', jockey: '', racecourse: '', surface: 'Dirt',
    distance: '05 Furlongs', workoutType: 'Breezing', workoutTime: '', trackCondition: 'good', weatherData: null, media: null,
    customColor: '', isCalendar: 0, comments: '', isVisibleComments: 0, status: 1, sessionId: null, actualDistanceFurlongs: null,
    registerDate: null, createdBy: 'trainer', updatedBy: 'trainer', version: 1, updatedAt: '', ...overrides,
  };
}

// Los dos almacenes, con lo que usa FilesService: el nivel de cada usuario, la fila y su lista de archivos.
class Targets {
  horse = horseRecord();
  workout = workoutRecord();
  levels = new Map<string, string>();

  horses = {
    findHorse: async () => ({ ...this.horse }),
    findAccess: async (idUser: string): Promise<AccessRecord | null> => {
      const accessType = this.levels.get(idUser);
      return accessType
        ? { id: `a-${idUser}`, idUser, idHorse: HORSE, accessType, isNew: 0, isFavorite: 0, firstAccessAt: null, accessChangedAt: null, createdBy: 'owner', version: 1, updatedAt: '' }
        : null;
    },
    updateMedia: async (idUser: string, _id: string, update: MediaUpdate) => {
      const next = update(this.horse.media);
      if (next === null) return false;
      Object.assign(this.horse, { media: next, updatedBy: idUser, version: this.horse.version + 1 });
      return true;
    },
  } as unknown as HorsesStore;

  workouts = {
    context: async (idUser: string): Promise<WorkoutContext | null> => {
      const accessType = this.levels.get(idUser) ?? null;
      return { workout: { ...this.workout }, laps: [], marks: null, accessType, horseless: false, visible: accessType !== null };
    },
    updateMedia: async (idUser: string, _id: string, update: MediaUpdate) => {
      const next = update(this.workout.media);
      if (next === null) return false;
      Object.assign(this.workout, { media: next, updatedBy: idUser, version: this.workout.version + 1 });
      return true;
    },
  } as unknown as WorkoutsStore;
}

function build() {
  const clock = new Clock();
  const users = new FakeRepository(clock);
  const store = new FakeFileStore();
  const targets = new Targets();
  const files = new FilesService(
    store,
    users as unknown as AuthRepository,
    {} as unknown as MeRepository,
    targets.horses,
    targets.workouts,
    {} as unknown as LiveStore,
    TEST_SECRET,
    'app/',
    () => clock.now,
  );
  const person = (accessType: string | null) => {
    const user = users.add(makeUser({ email: `${randomUUID()}@example.invalid` }));
    if (accessType) targets.levels.set(user.id, accessType);
    return user.id;
  };
  // Pide permiso, «sube» lo firmado y confirma.
  async function upload(idUser: string, body: Record<string, unknown>, complete: Record<string, unknown> = {}) {
    const permit = await files.requestUpload(idUser, { purpose: 'workout', contentType: 'image/jpeg', size: 1000, ...body } as never);
    const ticket = readTicket(TEST_SECRET, permit.ticket, clock.now)!;
    store.put(permit.key, ticket.size, ticket.contentType);
    return { permit, result: (await files.complete(idUser, { ticket: permit.ticket, ...complete })) as Record<string, unknown> };
  }
  return { clock, store, targets, files, person, upload };
}

const code = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'OK';
  } catch (error) {
    return (error as AppError).code;
  }
};

describe('horse photo (360 de archivos)', () => {
  it('lets the Owner and the Trainer set it in the 2.3.1 format, replacing the old one, and bumps the version', async () => {
    const t = build();
    const owner = t.person('Owner');
    t.targets.horse.media = [{ type: 'image/jpeg', filename: 'horse_old.jpg' }];

    const { permit, result } = await t.upload(owner, { purpose: 'horse', idHorse: HORSE });
    expect(permit.key).toMatch(/^app\/[0-9a-f]{24}\/horse\/[0-9a-f-]{36}\.jpg$/);
    expect(t.targets.horse.media).toEqual([
      {
        type: 'image/jpeg',
        filename: permit.key,
        uploadedAt: new Date(t.clock.now).toISOString(),
        uploadedBy: owner,
        visibility: 'public',
        description: 'Horse photo',
        syncStatus: 1,
      },
    ]);
    expect(t.targets.horse.version).toBe(2);
    expect((result.horse as { media: unknown }).media).toEqual(t.targets.horse.media);
    expect(t.store.objects.get(permit.key)!.public).toBe(true);

    // Confirmar dos veces no escribe otra vez.
    await t.files.complete(owner, { ticket: permit.ticket });
    expect(t.targets.horse.version).toBe(2);

    const trainer = t.person('Trainer');
    expect(await code(t.upload(trainer, { purpose: 'horse', idHorse: HORSE }))).toBe('OK');
  });

  it('refuses the Guest, the blocked user and a stranger', async () => {
    const t = build();
    expect(await code(t.upload(t.person('Guest'), { purpose: 'horse', idHorse: HORSE }))).toBe('FORBIDDEN');
    expect(await code(t.upload(t.person('Blocked'), { purpose: 'horse', idHorse: HORSE }))).toBe('ACCESS_BLOCKED');
    expect(await code(t.upload(t.person(null), { purpose: 'horse', idHorse: HORSE }))).toBe('HORSE_NOT_FOUND');
  });

  it('checks the access again on complete: a Trainer lowered to Guest while uploading cannot finish', async () => {
    const t = build();
    const trainer = t.person('Trainer');
    const permit = await t.files.requestUpload(trainer, { purpose: 'horse', idHorse: HORSE, contentType: 'image/jpeg', size: 10 });
    t.store.put(permit.key, 10, 'image/jpeg');
    t.targets.levels.set(trainer, 'Guest');
    expect(await code(t.files.complete(trainer, { ticket: permit.ticket }))).toBe('FORBIDDEN');
    expect(t.targets.horse.media).toBeNull();
  });

  it('removes the photo; doing it twice does not write again', async () => {
    const t = build();
    const owner = t.person('Owner');
    t.targets.horse.media = [{ type: 'image/jpeg', filename: 'app/x/horse/a.jpg' }];
    await t.files.removeHorsePhoto(owner, HORSE);
    expect(t.targets.horse.media).toEqual([]);
    expect(t.targets.horse.version).toBe(2);
    await t.files.removeHorsePhoto(owner, HORSE);
    expect(t.targets.horse.version).toBe(2);
    // Lo que subió la 2.5 se manda a borrar (el almacén real lo ignora mientras el borrado esté apagado).
    expect(t.store.deleted).toEqual(['app/x/horse/a.jpg']);
  });
});

describe('workout files (04-TRABAJOS 4.6)', () => {
  it('appends a photo with the full URL in filename, its key, public visibility and team audience', async () => {
    const t = build();
    const owner = t.person('Owner');
    t.targets.workout.media = JSON.stringify([{ type: 'video/mp4', filename: 'https://old/x.mp4' }]);

    const { permit, result } = await t.upload(owner, { idWorkout: WORKOUT });
    expect(permit.key).toMatch(/^app\/[0-9a-f]{24}\/workout\/[0-9a-f-]{36}\.jpg$/);
    const list = mediaItems(t.targets.workout.media);
    expect(list).toHaveLength(2);
    expect(list[1]).toEqual({
      type: 'image/jpeg',
      filename: `https://bucket.example.invalid/${permit.key}`,
      key: permit.key,
      uploadedAt: new Date(t.clock.now).toISOString(),
      uploadedBy: owner,
      visibility: 'public',
      audience: 'team',
      description: '',
    });
    expect(t.targets.workout.version).toBe(2);
    expect((result.workout as { media: unknown[] }).media).toHaveLength(2);

    await t.files.complete(owner, { ticket: permit.ticket });
    expect(mediaItems(t.targets.workout.media)).toHaveLength(2);
  });

  it('writes a voice note with the 2.3.1 visibility for its moment', async () => {
    const t = build();
    const owner = t.person('Owner');
    await t.upload(owner, { idWorkout: WORKOUT, contentType: 'audio/mp4' }, { moment: 'during' });
    await t.upload(owner, { idWorkout: WORKOUT, contentType: 'audio/mp4' }, { audience: 'public' });
    const [during, after] = mediaItems(t.targets.workout.media);
    expect(during).toMatchObject({ type: 'audio/mp4', visibility: 'team', moment: 'during', audience: 'team' });
    expect(during!.key).toMatch(/\.m4a$/);
    expect(after).toMatchObject({ visibility: 'additional', moment: 'after', audience: 'public' });
  });

  it('lets the Owner and the Trainer who made it add files; not another Trainer nor the Guest', async () => {
    const t = build();
    t.targets.workout.createdBy = t.person('Trainer');
    expect(await code(t.upload(t.targets.workout.createdBy, { idWorkout: WORKOUT }))).toBe('OK');
    expect(await code(t.upload(t.person('Trainer'), { idWorkout: WORKOUT }))).toBe('FORBIDDEN');
    expect(await code(t.upload(t.person('Guest'), { idWorkout: WORKOUT }))).toBe('FORBIDDEN');
    expect(await code(t.upload(t.person('Blocked'), { idWorkout: WORKOUT }))).toBe('ACCESS_BLOCKED');
    expect(await code(t.upload(t.person(null), { idWorkout: WORKOUT }))).toBe('WORKOUT_NOT_FOUND');
  });

  it('refuses HEIC, oversized files and more than the list can hold', async () => {
    const t = build();
    const owner = t.person('Owner');
    expect(await code(t.upload(owner, { idWorkout: WORKOUT, contentType: 'image/heic' }))).toBe('VALIDATION_FAILED');
    expect(await code(t.upload(owner, { idWorkout: WORKOUT, contentType: 'video/quicktime', size: 500 * 1024 * 1024 + 1 }))).toBe('VALIDATION_FAILED');
    expect(await code(t.upload(owner, { idWorkout: WORKOUT, contentType: 'video/quicktime', size: 400 * 1024 * 1024 }))).toBe('OK');
    t.targets.workout.media = Array.from({ length: 60 }, (_, index) => ({ type: 'image/jpeg', filename: `f${index}.jpg` }));
    expect(await code(t.upload(owner, { idWorkout: WORKOUT }))).toBe('VALIDATION_FAILED');
  });

  it('changes the audience and removes a file: who uploaded it or the Owner, by key or by URL', async () => {
    const t = build();
    const trainer = t.person('Trainer');
    t.targets.workout.createdBy = trainer;
    const { permit } = await t.upload(trainer, { idWorkout: WORKOUT });
    const url = `https://bucket.example.invalid/${permit.key}`;

    await t.files.setAudience(trainer, WORKOUT, permit.key, 'private');
    expect(mediaItems(t.targets.workout.media)[0]!.audience).toBe('private');
    const version = t.targets.workout.version;
    await t.files.setAudience(trainer, WORKOUT, url, 'private');
    expect(t.targets.workout.version).toBe(version);

    const guest = t.person('Guest');
    expect(await code(t.files.setAudience(guest, WORKOUT, permit.key, 'public'))).toBe('FORBIDDEN');
    expect(await code(t.files.setAudience(trainer, WORKOUT, 'nope', 'public'))).toBe('FILE_NOT_FOUND');

    const owner = t.person('Owner');
    expect(((await t.files.removeWorkoutFile(owner, WORKOUT, url)) as { removed: boolean }).removed).toBe(true);
    expect(mediaItems(t.targets.workout.media)).toEqual([]);
    expect(((await t.files.removeWorkoutFile(owner, WORKOUT, url)) as { removed: boolean }).removed).toBe(false);
    expect(t.store.deleted).toEqual([permit.key]);
  });

  it('never asks to delete files the 2.3.1 uploaded', async () => {
    const t = build();
    const owner = t.person('Owner');
    t.targets.workout.media = [{ type: 'image/jpeg', filename: 'https://eworkoutspace.example/abc_1.jpg', uploadedBy: 'x' }];
    await t.files.removeWorkoutFile(owner, WORKOUT, 'https://eworkoutspace.example/abc_1.jpg');
    expect(t.store.deleted).toEqual([]);
  });

  // Los grupos viejos de nombres separados por comas (13-Dic).
  it('removes one name of a comma-joined group and keeps the rest', async () => {
    const t = build();
    const owner = t.person('Owner');
    t.targets.workout.media = [{ type: 'image/jpeg', filename: 'a.jpg, b.jpg,c.jpg', uploadedBy: 'x', visibility: 'public' }];
    const remove = async (ref: string) => ((await t.files.removeWorkoutFile(owner, WORKOUT, ref)) as { removed: boolean }).removed;
    const names = () => mediaItems(t.targets.workout.media).map((item) => item.filename);

    expect(await code(t.files.removeWorkoutFile(t.person('Guest'), WORKOUT, 'b.jpg'))).toBe('FORBIDDEN');
    expect(await remove('b.jp')).toBe(false);
    expect(await remove('b.jpg')).toBe(true);
    expect(mediaItems(t.targets.workout.media)).toEqual([{ type: 'image/jpeg', filename: 'a.jpg,c.jpg', uploadedBy: 'x', visibility: 'public' }]);
    expect(await remove('b.jpg')).toBe(false);
    await remove('a.jpg');
    expect(names()).toEqual(['c.jpg']);
    await remove('c.jpg');
    expect(names()).toEqual([]);
    expect(t.store.deleted).toEqual([]);
  });
});
