import express from 'express';
import { pino } from 'pino';
import { AppError } from '../src/core/errors.js';
import { authenticate } from '../src/middleware/authenticate.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import type { AuthRepository } from '../src/modules/auth/auth.repository.js';
import { fileRoutes } from '../src/modules/files/files.routes.js';
import { FilesService } from '../src/modules/files/files.service.js';
import { planFiles, type AccountFiles } from '../src/modules/me/accountFiles.js';
import { readChronometer, type ChronometerPreferences } from '../src/modules/me/me.preferences.js';
import type { DeletedRows, MeRepository, ProfileFields, SavedPreferences, StoredPreferences } from '../src/modules/me/me.repository.js';
import { meRoutes } from '../src/modules/me/me.routes.js';
import { MeService } from '../src/modules/me/me.service.js';
import type { AccessLog, AccessRecord } from '../src/shared/accessLog.js';
import { AttemptLimiter, PASSWORD_CHECK_RULES, SUPPORT_RULES } from '../src/shared/attemptLimiter.js';
import type { FileStore, StoredObject } from '../src/shared/fileStorage.js';
import type { HorsesStore } from '../src/modules/horses/horses.model.js';
import type { LiveStore } from '../src/modules/live/live.model.js';
import type { WorkoutsStore } from '../src/modules/workouts/workouts.model.js';
import type { Mailer } from '../src/shared/mail.js';
import type { RefreshTokens } from '../src/shared/refreshTokens.js';
import type { Sessions } from '../src/shared/sessions.js';
import { Tokens } from '../src/shared/tokens.js';
import { Clock, FakeMailer, FakeRefreshTokens, FakeRepository, FakeSessions, makeUser, TEST_SECRET, type StoredUser } from './authFakes.js';

// Dobles de «Más» (02-MAS). El borrado real de la cuenta, con sus tablas y llaves, lo certifica
// scripts/certify-more.mjs contra echronometer_test; aquí solo se ve que el servicio lo pide.
export class FakeMeRepository {
  preferences = new Map<string, { chronometer: unknown; updatedAt: string | null }>();
  deletedAccounts: string[] = [];

  constructor(private readonly users: FakeRepository) {}

  async updateProfile(idUser: string, fields: ProfileFields) {
    const user = this.users.users.get(idUser)!;
    for (const [column, value] of Object.entries(fields)) {
      if (value !== undefined) (user as Record<string, unknown>)[column] = value;
    }
  }

  async updatePassword(idUser: string, passwordHash: string) {
    const user = this.users.users.get(idUser)!;
    user.password = passwordHash;
    user.passwordType = 'bcrypt';
    this.users.temporary.delete(idUser);
  }

  async setProfileMedia(idUser: string, media: unknown) {
    this.users.users.get(idUser)!.profileMedia = media;
  }

  async readPreferences(idUser: string): Promise<StoredPreferences> {
    const stored = this.preferences.get(idUser);
    return { chronometer: readChronometer(stored?.chronometer), updatedAt: stored?.updatedAt ?? null };
  }

  async savePreferences(idUser: string, chronometer: ChronometerPreferences, updatedAt: string): Promise<SavedPreferences> {
    const stored = await this.readPreferences(idUser);
    if (stored.updatedAt && Date.parse(stored.updatedAt) > Date.parse(updatedAt)) return { ...stored, applied: false };
    this.preferences.set(idUser, { chronometer, updatedAt });
    return { chronometer, updatedAt, applied: true };
  }

  // Lo que el repositorio de verdad encuentra en la base.
  accountFiles: AccountFiles = planFiles([], new Set());

  async deleteAccount(idUser: string, _email: string, _origin: string, dropFiles: (files: AccountFiles) => Promise<void>): Promise<DeletedRows> {
    await dropFiles(this.accountFiles);
    this.users.users.delete(idUser);
    this.deletedAccounts.push(idUser);
    return { user: 1 };
  }
}

// El bucket en memoria: lo que «sube» la prueba con `put`.
export class FakeFileStore implements FileStore {
  uploadsEnabled = true;
  accountDeleteEnabled = false;
  failing = false;
  objects = new Map<string, StoredObject & { public: boolean }>();
  deleted: string[] = [];
  copied: [string, string][] = [];

  publicUrl(key: string) {
    return `https://bucket.example.invalid/${key}`;
  }

  async presignPut(key: string) {
    return `https://bucket.example.invalid/${key}?signature=fake`;
  }

  async head(key: string) {
    const object = this.objects.get(key);
    return object ? { size: object.size, contentType: object.contentType } : null;
  }

  async makePublic(key: string) {
    this.objects.get(key)!.public = true;
  }

  async copyPublic(from: string, to: string) {
    this.objects.set(to, { ...this.objects.get(from)!, public: true });
    this.copied.push([from, to]);
  }

  async deleteKeys(keys: string[]) {
    for (const key of keys) {
      this.objects.delete(key);
      this.deleted.push(key);
    }
  }

  async listKeys(prefix: string) {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix));
  }

  async deleteAccountKeys(keys: string[]) {
    if (this.failing) throw new AppError('STORAGE_UNAVAILABLE', 'x');
    if (this.accountDeleteEnabled) await this.deleteKeys(keys);
  }

  put(key: string, size: number, contentType: string) {
    this.objects.set(key, { size, contentType, public: false });
  }
}

export const DEVICE_A = 'device-a';
export const DEVICE_B = 'device-b';

export function buildMe() {
  const clock = new Clock();
  const users = new FakeRepository(clock);
  const repository = new FakeMeRepository(users);
  const sessions = new FakeSessions();
  const refreshTokens = new FakeRefreshTokens();
  const mailer = new FakeMailer();
  const store = new FakeFileStore();
  const logins: AccessRecord[] = [];
  const accessLog = { recent: async () => logins };
  const tokens = new Tokens(TEST_SECRET, 3600);
  const logger = pino({ level: 'silent' });
  const now = () => clock.now;

  const service = new MeService(
    users as unknown as AuthRepository,
    repository as unknown as MeRepository,
    refreshTokens as unknown as RefreshTokens,
    { password: new AttemptLimiter(PASSWORD_CHECK_RULES, now), support: new AttemptLimiter(SUPPORT_RULES, now) },
    mailer as unknown as Mailer,
    logger,
    { store, mediaOrigin: 'https://bucket.example.invalid', uploadPrefix: 'app/', secret: TEST_SECRET },
    now,
  );
  // El avatar no toca caballos ni trabajos: sus almacenes no hacen falta aquí (los prueba tests/files.test.ts).
  const files = new FilesService(
    store,
    users as unknown as AuthRepository,
    repository as unknown as MeRepository,
    {} as unknown as HorsesStore,
    {} as unknown as WorkoutsStore,
    {} as unknown as LiveStore,
    TEST_SECRET,
    'app/',
    now,
  );
  const requireAuth = authenticate(tokens, sessions as unknown as Sessions, logger);

  const app = express();
  app.use(express.json());
  app.use('/me', meRoutes({ requireAuth, service, sessions: sessions as unknown as Sessions, accessLog: accessLog as unknown as AccessLog }));
  app.use('/files', fileRoutes(requireAuth, files));
  app.use(errorHandler(logger));

  // Un usuario con sesión abierta en un teléfono; devuelve su token de acceso.
  async function signedIn(overrides: Partial<StoredUser> & { plainPassword?: string } = {}, deviceId = DEVICE_A) {
    const user = users.add(makeUser(overrides));
    await openSession(user.id, deviceId);
    return { user, token: tokens.sign({ idUser: user.id, deviceId }) };
  }

  async function openSession(idUser: string, deviceId: string) {
    await sessions.register({
      idUser,
      deviceId,
      platform: 'android',
      deviceBrand: 'Samsung',
      deviceModel: deviceId,
      appVersion: '2.5.0+250',
      osVersion: '15',
      userAgent: null,
      ip: '127.0.0.1',
    });
    return refreshTokens.issue({ idUser, deviceId });
  }

  return { app, clock, users, repository, sessions, refreshTokens, mailer, store, logins, tokens, signedIn, openSession };
}
