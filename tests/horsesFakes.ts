import { randomUUID } from 'node:crypto';
import express from 'express';
import { pino } from 'pino';
import { authenticate } from '../src/middleware/authenticate.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import type { AuthRepository } from '../src/modules/auth/auth.repository.js';
import {
  type MediaUpdate,
  HORSE_FIELDS,
  compareUsers,
  shareOutcome,
  type AccessRecord,
  type AssignableAccess,
  type ChangeRow,
  type Cursor,
  type GrantableAccess,
  type HorseFields,
  type HorseRecord,
  type HorsesStore,
  type HorseUser,
  type RemoveResult,
  type SetAccessResult,
  type ShareLinkRecord,
  type ShareOutcome,
} from '../src/modules/horses/horses.model.js';
import { horseRoutes, shareLinkRoutes, syncRoutes } from '../src/modules/horses/horses.routes.js';
import { HorsesService } from '../src/modules/horses/horses.service.js';
import type { Sessions } from '../src/shared/sessions.js';
import { Tokens } from '../src/shared/tokens.js';
import { Clock, FakeRepository, FakeSessions, makeUser, TEST_SECRET, type StoredUser } from './authFakes.js';

type ShareRow = {
  id: string;
  idUser: string;
  idHorse: string;
  accessType: string;
  tokenHash: string | null;
  expiresAt: number | null;
  idUserShared: string | null;
};
type Tombstone = { seq: number; entity: string; entityId: string; idUser: string | null; idHorse: string; deletedAt: string };

// La hora de la base en el cursor: «AAAA-MM-DD HH:MM:SS.mmm», que se ordena igual que la hora.
const keyOf = (iso: string) => iso.replace('T', ' ').replace('Z', '');

// Dobles de Caballos (03-CABALLOS). Las consultas reales, sus transacciones y llaves las certifica
// scripts/certify-horses.mjs contra echronometer_test; aquí se ven las reglas del servicio.
export class FakeHorsesStore implements HorsesStore {
  horses = new Map<string, HorseRecord>();
  access = new Map<string, AccessRecord>();
  shares: ShareRow[] = [];
  tombstones: Tombstone[] = [];
  workouts: { id: string; idHorse: string; status: number }[] = [];
  userWorkouts: { idUser: string; idHorse: string; idWorkout: string }[] = [];
  private seq = 0;

  constructor(
    private readonly clock: Clock,
    private readonly users: FakeRepository,
  ) {}

  private iso(offsetMs = 0) {
    return new Date(this.clock.now + offsetMs).toISOString();
  }

  private accessOf(idUser: string, idHorse: string) {
    return [...this.access.values()].find((item) => item.idUser === idUser && item.idHorse === idHorse) ?? null;
  }

  private owners(idHorse: string) {
    return [...this.access.values()].filter((item) => item.idHorse === idHorse && item.accessType === 'Owner').length;
  }

  private touchAccess(item: AccessRecord) {
    item.version += 1;
    item.updatedAt = this.iso();
  }

  private tombstone(entity: string, entityId: string, idUser: string | null, idHorse: string) {
    this.tombstones.push({ seq: ++this.seq, entity, entityId, idUser, idHorse, deletedAt: this.iso() });
  }

  async findHorse(idHorse: string) {
    const horse = this.horses.get(idHorse);
    return horse ? { ...horse } : null;
  }

  async findAccess(idUser: string, idHorse: string) {
    const item = this.accessOf(idUser, idHorse);
    return item ? { ...item } : null;
  }

  async createHorse(idUser: string, idHorse: string, idAccess: string, fields: HorseFields) {
    if (this.horses.has(idHorse) || this.access.has(idAccess)) return false;
    const now = this.iso();
    this.horses.set(idHorse, {
      id: idHorse,
      name: '',
      registrationNumber: '',
      gender: 'unassigned',
      color: '',
      breed: 'Thoroughbred',
      sire: '',
      dame: '',
      dob: null,
      weight: null,
      height: null,
      media: null,
      status: 1,
      registerDate: now,
      createdBy: idUser,
      updatedBy: idUser,
      version: 1,
      updatedAt: now,
      ...fields,
    });
    this.addAccess(idUser, idHorse, 'Owner', { id: idAccess, isNew: 0, createdBy: idUser });
    return true;
  }

  async updateHorse(idUser: string, idHorse: string, baseVersion: number, fields: HorseFields) {
    const horse = this.horses.get(idHorse);
    if (!horse || horse.version !== baseVersion) return false;
    for (const field of HORSE_FIELDS) if (fields[field] !== undefined) (horse as Record<string, unknown>)[field] = fields[field];
    horse.updatedBy = idUser;
    horse.version += 1;
    horse.updatedAt = this.iso();
    return true;
  }

  async updateMedia(idUser: string, idHorse: string, update: MediaUpdate) {
    const horse = this.horses.get(idHorse);
    if (!horse) return false;
    const next = update(horse.media);
    if (next === null) return false;
    Object.assign(horse, { media: next, updatedBy: idUser, version: horse.version + 1 });
    return true;
  }

  async updateMarks(idUser: string, idHorse: string, marks: { isFavorite?: boolean; isNew?: boolean }) {
    const item = this.accessOf(idUser, idHorse)!;
    if (marks.isFavorite !== undefined) item.isFavorite = marks.isFavorite ? 1 : 0;
    if (marks.isNew !== undefined) item.isNew = marks.isNew ? 1 : 0;
    this.touchAccess(item);
  }

  async removeAccess(idUser: string, idHorse: string): Promise<RemoveResult> {
    const item = this.accessOf(idUser, idHorse);
    if (!item) return 'absent';
    if (item.accessType === 'Owner' && this.owners(idHorse) <= 1) return 'lastOwner';
    this.tombstone('userhorse', item.id, idUser, idHorse);
    this.userWorkouts = this.userWorkouts.filter((row) => !(row.idUser === idUser && row.idHorse === idHorse));
    this.access.delete(item.id);
    return 'removed';
  }

  async setAccessType(idUser: string, idHorse: string, accessType: AssignableAccess): Promise<SetAccessResult> {
    const item = this.accessOf(idUser, idHorse);
    if (!item) return 'absent';
    if (item.accessType === accessType) return 'same';
    if (item.accessType === 'Owner' && this.owners(idHorse) <= 1) return 'lastOwner';
    item.accessType = accessType;
    item.accessChangedAt = this.iso();
    this.touchAccess(item);
    return 'changed';
  }

  async impact(idHorse: string) {
    return {
      users: [...this.access.values()].filter((item) => item.idHorse === idHorse).length,
      workouts: this.workouts.filter((row) => row.idHorse === idHorse && row.status === 1).length,
    };
  }

  async deleteHorse(idHorse: string) {
    if (!this.horses.has(idHorse)) return null;
    const holders = [...this.access.values()].filter((item) => item.idHorse === idHorse);
    this.tombstone('horse', idHorse, null, idHorse);
    for (const item of holders) this.tombstone('horse', idHorse, item.idUser, idHorse);
    const workouts = this.workouts.filter((row) => row.idHorse === idHorse).length;
    this.workouts = this.workouts.filter((row) => row.idHorse !== idHorse);
    this.userWorkouts = this.userWorkouts.filter((row) => row.idHorse !== idHorse);
    this.shares = this.shares.filter((row) => row.idHorse !== idHorse);
    for (const item of holders) this.access.delete(item.id);
    this.horses.delete(idHorse);
    return { sync_tombstone: holders.length + 1, workout: workouts, userhorse: holders.length, horse: 1 };
  }

  async listUsers(idHorse: string): Promise<HorseUser[]> {
    return [...this.access.values()]
      .filter((item) => item.idHorse === idHorse)
      .flatMap((item) => {
        const user = this.users.users.get(item.idUser);
        if (!user || user.status !== 1) return [];
        return [
          {
            idUser: item.idUser,
            firstName: user.firstName,
            lastName: user.lastName,
            profileMedia: user.profileMedia ?? null,
            accessType: item.accessType,
            firstAccessAt: item.firstAccessAt,
            accessChangedAt: item.accessChangedAt,
          },
        ];
      })
      .sort(compareUsers);
  }

  async createShareLink(idUser: string, idHorse: string, accessType: GrantableAccess, tokenHash: string) {
    const expiresAt = this.clock.now + 72 * 3600 * 1000;
    this.shares.push({ id: randomUUID(), idUser, idHorse, accessType, tokenHash, expiresAt, idUserShared: '' });
    return { expiresAt: new Date(expiresAt).toISOString() };
  }

  private toLink(row: ShareRow): ShareLinkRecord {
    return {
      id: row.id,
      idUser: row.idUser,
      idHorse: row.idHorse,
      accessType: row.accessType,
      expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt).toISOString(),
      expired: row.expiresAt !== null && row.expiresAt <= this.clock.now,
    };
  }

  async findShareLink(tokenHash: string) {
    const row = this.shares.find((share) => share.tokenHash === tokenHash);
    return row ? this.toLink(row) : null;
  }

  async findLegacyShareLink(ref: string) {
    const row = this.shares.find((share) => share.id === ref && share.tokenHash === null);
    return row ? this.toLink(row) : null;
  }

  async acceptShare(link: ShareLinkRecord, idUser: string, accessType: GrantableAccess): Promise<ShareOutcome> {
    const current = this.accessOf(idUser, link.idHorse);
    const outcome = shareOutcome(current?.accessType ?? null, accessType);
    if (outcome === 'blocked') return outcome;
    if (outcome === 'new') this.addAccess(idUser, link.idHorse, accessType, { createdBy: link.idUser });
    if (outcome === 'upgrade' && current) {
      current.accessType = accessType;
      current.accessChangedAt = this.iso();
      this.touchAccess(current);
    }
    const row = this.shares.find((share) => share.id === link.id)!;
    const list = row.idUserShared ? row.idUserShared.split(',') : [];
    if (!list.includes(idUser)) row.idUserShared = [...list, idUser].join(',');
    return outcome;
  }

  async changes(idUser: string, after: Cursor | null, limit: number): Promise<ChangeRow[]> {
    const rows: ChangeRow[] = [];
    for (const item of this.access.values()) {
      if (item.idUser !== idUser) continue;
      const horse = this.horses.get(item.idHorse);
      if (!horse) continue;
      const at = item.updatedAt > horse.updatedAt ? item.updatedAt : horse.updatedAt;
      rows.push({ kind: 'horse', id: horse.id, at, atKey: keyOf(at), idHorse: horse.id, reason: null });
    }
    for (const row of this.tombstones) {
      if (row.idUser !== idUser) continue;
      rows.push({
        kind: 'removed',
        id: String(row.seq).padStart(20, '0'),
        at: row.deletedAt,
        atKey: keyOf(row.deletedAt),
        idHorse: row.idHorse,
        reason: row.entity === 'horse' ? 'horse' : 'access',
      });
    }
    const limitKey = keyOf(this.iso(-2000));
    const sortKey = (row: { atKey: string; kind: string; id: string }) => [row.atKey, row.kind, row.id] as const;
    const greater = (a: readonly string[], b: readonly string[]) => {
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
      return false;
    };
    return rows
      .filter((row) => row.atKey < limitKey)
      .filter((row) => !after || greater(sortKey(row), [after.at, after.kind, after.id]))
      .sort((a, b) => (greater(sortKey(a), sortKey(b)) ? 1 : -1))
      .slice(0, limit);
  }

  async horsesFor(idUser: string, idHorses: string[]) {
    return {
      horses: idHorses.flatMap((id) => (this.horses.has(id) ? [{ ...this.horses.get(id)! }] : [])),
      access: idHorses.flatMap((id) => {
        const item = this.accessOf(idUser, id);
        return item ? [{ ...item }] : [];
      }),
    };
  }

  // Para preparar los casos: un acceso como lo dejaría el API actual o la 2.5.
  addAccess(idUser: string, idHorse: string, accessType: string, overrides: Partial<AccessRecord> = {}) {
    const now = this.iso();
    const item: AccessRecord = {
      id: randomUUID(),
      idUser,
      idHorse,
      accessType,
      isNew: 1,
      isFavorite: 0,
      firstAccessAt: now,
      accessChangedAt: now,
      createdBy: idUser,
      version: 1,
      updatedAt: now,
      ...overrides,
    };
    this.access.set(item.id, item);
    return item;
  }

  // Un enlace de la 2.3.1: sin huella y sin vencimiento.
  addLegacyLink(idUser: string, idHorse: string, accessType: string) {
    const row: ShareRow = { id: randomUUID(), idUser, idHorse, accessType, tokenHash: null, expiresAt: null, idUserShared: '' };
    this.shares.push(row);
    return row;
  }
}

export const PUBLIC_BASE_URL = 'https://api.example.invalid/v2';

export function buildHorses() {
  const clock = new Clock();
  const users = new FakeRepository(clock);
  const store = new FakeHorsesStore(clock, users);
  const sessions = new FakeSessions();
  const tokens = new Tokens(TEST_SECRET, 3600);
  const logger = pino({ level: 'silent' });

  const service = new HorsesService(users as unknown as AuthRepository, store, PUBLIC_BASE_URL, () => clock.now);
  const requireAuth = authenticate(tokens, sessions as unknown as Sessions, logger);

  const app = express();
  app.use(express.json());
  app.use('/horses', horseRoutes({ requireAuth, service }));
  app.use('/share-links', shareLinkRoutes({ requireAuth, service }));
  app.use('/sync', syncRoutes({ requireAuth, service }));
  app.use(errorHandler(logger));

  // Un usuario con sesión abierta; devuelve su token.
  let count = 0;
  async function signedIn(overrides: Partial<StoredUser> = {}) {
    count += 1;
    const user = users.add(makeUser({ email: `user${count}@example.invalid`, firstName: `User${count}`, ...overrides }));
    await sessions.register({
      idUser: user.id,
      deviceId: `device-${count}`,
      platform: 'android',
      deviceBrand: 'Samsung',
      deviceModel: 'Test',
      appVersion: '2.5.0+250',
      osVersion: '15',
      userAgent: null,
      ip: '127.0.0.1',
    });
    return { user, token: tokens.sign({ idUser: user.id, deviceId: `device-${count}` }) };
  }

  return { app, clock, users, store, service, signedIn };
}
