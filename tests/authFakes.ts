import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { pino } from 'pino';
import { errorHandler } from '../src/middleware/errorHandler.js';
import type { AuthRepository, NewUser, UserRecord } from '../src/modules/auth/auth.repository.js';
import { authRoutes } from '../src/modules/auth/auth.routes.js';
import { AuthService } from '../src/modules/auth/auth.service.js';
import type { AccessLog } from '../src/shared/accessLog.js';
import {
  AttemptLimiter,
  EMAIL_CODE_IP_RULES,
  LOGIN_RULES,
  REGISTER_RULES,
  RESET_EMAIL_RULES,
  RESET_IP_RULES,
} from '../src/shared/attemptLimiter.js';
import {
  CODE_MAX_ATTEMPTS,
  CODE_TTL_MINUTES,
  RESEND_DAILY_MAX,
  RESEND_INTERVAL_SECONDS,
  type CheckResult,
  type EmailCodes,
  type IssueResult,
} from '../src/shared/emailCodes.js';
import type { Mailer, MailRecipient } from '../src/shared/mail.js';
import { md5Hash } from '../src/shared/passwords.js';
import type { PushTokens } from '../src/shared/pushTokens.js';
import type { RefreshOwner, RefreshTokens, RotatedToken } from '../src/shared/refreshTokens.js';
import type { SessionInput, Sessions, SlotVerdict } from '../src/shared/sessions.js';
import { Tokens } from '../src/shared/tokens.js';
import type { VersionVerdict } from '../src/shared/versionPolicy.js';
import { AppError } from '../src/core/errors.js';

// Dobles en memoria con las mismas reglas que las clases reales. Lo que depende de SQL (tiempos de MySQL, bloqueos,
// cascadas) lo certifica scripts/certify-access.mjs contra echronometer_test.

// Un reloj que la prueba adelanta a mano.
export class Clock {
  now = Date.UTC(2026, 11, 7, 15, 0, 0);
  advance(seconds: number): void {
    this.now += seconds * 1000;
  }
  day(): string {
    return new Date(this.now).toISOString().slice(0, 10);
  }
}

export type StoredUser = UserRecord;

export function makeUser(overrides: Partial<StoredUser> & { plainPassword?: string } = {}): StoredUser {
  const { plainPassword = 'secret123', ...rest } = overrides;
  return {
    id: randomUUID(),
    firstName: 'Ana',
    lastName: 'Test',
    email: 'ana@example.invalid',
    phoneNumber: '',
    profileMedia: null,
    emailVerified: 1,
    status: 1,
    registerDate: '2026-01-01 00:00:00',
    lastAccessDate: null,
    password: md5Hash(plainPassword),
    passwordType: 'md5',
    language: 'en',
    createdByV2: 0,
    ...rest,
  };
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class FakeRepository {
  users = new Map<string, StoredUser>();
  temporary = new Map<string, { hash: string; expiresAt: number }>();
  lastAccess = new Set<string>();

  constructor(private readonly clock: Clock) {}

  add(user: StoredUser): StoredUser {
    this.users.set(user.id, user);
    return user;
  }

  async findUserByEmail(email: string) {
    const user = [...this.users.values()].find((candidate) => candidate.email === email);
    return user ? { ...user } : null;
  }

  async findUserById(id: string) {
    const user = this.users.get(id);
    return user ? { ...user } : null;
  }

  async createUser(user: NewUser) {
    if ([...this.users.values()].some((candidate) => candidate.email === user.email)) return false;
    this.add(
      makeUser({
        id: user.id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        password: user.passwordHash,
        passwordType: 'bcrypt',
        emailVerified: 0,
        language: user.language,
        createdByV2: 1,
      }),
    );
    return true;
  }

  async upgradePassword(idUser: string, passwordHash: string) {
    const user = this.users.get(idUser)!;
    user.password = passwordHash;
    user.passwordType = 'bcrypt';
  }

  async saveTemporaryPassword(idUser: string, password: string, ttlHours: number) {
    this.temporary.set(idUser, { hash: sha(password), expiresAt: this.clock.now + ttlHours * 3600 * 1000 });
  }

  async hasValidTemporaryPassword(idUser: string, password: string) {
    const entry = this.temporary.get(idUser);
    return !!entry && entry.hash === sha(password) && entry.expiresAt > this.clock.now;
  }

  async promoteTemporaryPassword(idUser: string, passwordHash: string) {
    const user = this.users.get(idUser)!;
    user.password = passwordHash;
    user.passwordType = 'bcrypt';
    user.emailVerified = 1;
    this.temporary.delete(idUser);
  }

  async markEmailVerified(idUser: string) {
    this.users.get(idUser)!.emailVerified = 1;
  }

  async changeEmail(idUser: string, newEmail: string) {
    if ([...this.users.values()].some((candidate) => candidate.email === newEmail)) return false;
    const user = this.users.get(idUser)!;
    if (user.emailVerified !== 0) return false;
    user.email = newEmail;
    return true;
  }

  async touchLastAccess(idUser: string) {
    this.lastAccess.add(idUser);
  }
}

type CodeRow = { code: string; expiresAt: number; attempts: number; sentCount: number; sentDay: string; lastSentAt: number };

export class FakeEmailCodes {
  rows = new Map<string, CodeRow>();
  private next = 0;

  constructor(private readonly clock: Clock) {}

  async sentToday(idUser: string) {
    const row = this.rows.get(idUser);
    return row && row.sentDay === this.clock.day() ? row.sentCount : 0;
  }

  async issue(idUser: string, { ignoreInterval = false } = {}): Promise<IssueResult> {
    const row = this.rows.get(idUser);
    const ago = row ? Math.floor((this.clock.now - row.lastSentAt) / 1000) : Infinity;
    if (row && !ignoreInterval && ago < RESEND_INTERVAL_SECONDS) {
      return { issued: false, reason: 'TOO_SOON', retryAfterSeconds: RESEND_INTERVAL_SECONDS - ago };
    }
    const sentToday = await this.sentToday(idUser);
    if (sentToday >= RESEND_DAILY_MAX) return { issued: false, reason: 'DAILY_LIMIT' };

    this.next += 1;
    const code = String(100000 + this.next);
    this.rows.set(idUser, {
      code,
      expiresAt: this.clock.now + CODE_TTL_MINUTES * 60 * 1000,
      attempts: 0,
      sentCount: sentToday + 1,
      sentDay: this.clock.day(),
      lastSentAt: this.clock.now,
    });
    return { issued: true, code, resendAfterSeconds: RESEND_INTERVAL_SECONDS };
  }

  async check(idUser: string, code: string): Promise<CheckResult> {
    const row = this.rows.get(idUser);
    if (!row || row.expiresAt <= this.clock.now) return { valid: false, reason: 'EXPIRED' };
    if (row.code === code) return { valid: true };
    row.attempts += 1;
    if (row.attempts >= CODE_MAX_ATTEMPTS) {
      row.expiresAt = this.clock.now;
      return { valid: false, reason: 'EXHAUSTED' };
    }
    return { valid: false, reason: 'WRONG', attemptsLeft: CODE_MAX_ATTEMPTS - row.attempts };
  }

  codeOf(idUser: string): string | undefined {
    return this.rows.get(idUser)?.code;
  }
}

export class FakeSessions {
  // Las cuentas borradas, que en la base quedan en `sync_tombstone`.
  deleted = new Set<string>();
  async accountDeleted(idUser: string): Promise<boolean> {
    return this.deleted.has(idUser);
  }

  rows = new Map<string, SessionInput>();
  limits = new Map<string, number>();
  blocks: SlotVerdict[] = [];
  mode: 'off' | 'report' | 'enforce' = 'enforce';
  defaultMax = 1;

  private key(idUser: string, deviceId: string): string {
    return `${idUser}|${deviceId}`;
  }

  async evaluateSlots(idUser: string, deviceId: string): Promise<SlotVerdict> {
    const maxAllowed = this.limits.get(idUser) ?? this.defaultMax;
    if (this.mode === 'off') return { allow: true, mode: 'off', activeSlots: 0, maxAllowed };
    if (this.rows.has(this.key(idUser, deviceId))) return { allow: true, mode: this.mode, activeSlots: 0, maxAllowed };
    const activeSlots = [...this.rows.values()].filter((row) => row.idUser === idUser).length;
    return { allow: activeSlots < maxAllowed, mode: this.mode, activeSlots, maxAllowed };
  }

  async listDevices(idUser: string) {
    return [...this.rows.values()]
      .filter((row) => row.idUser === idUser)
      .map((row) => ({ deviceId: row.deviceId, deviceBrand: row.deviceBrand, deviceModel: row.deviceModel }));
  }

  async exists(idUser: string, deviceId: string) {
    return this.rows.has(this.key(idUser, deviceId));
  }

  async touch() {}

  async release(idUser: string, deviceId: string) {
    return this.rows.delete(this.key(idUser, deviceId));
  }

  async logBlock(_input: SessionInput, verdict: SlotVerdict) {
    this.blocks.push(verdict);
  }

  async register(input: SessionInput) {
    this.rows.set(this.key(input.idUser, input.deviceId), input);
  }
}

export class FakeRefreshTokens {
  rows = new Map<string, RefreshOwner & { revoked: boolean; used: boolean }>();

  async issue(owner: RefreshOwner) {
    const token = `rt-${randomUUID()}`;
    this.rows.set(token, { ...owner, revoked: false, used: false });
    return token;
  }

  async rotate(token: string): Promise<RotatedToken> {
    const row = this.rows.get(token);
    if (!row || row.revoked || row.used) throw new AppError('INVALID_REFRESH_TOKEN', 'invalid');
    row.used = true;
    const owner = { idUser: row.idUser, deviceId: row.deviceId };
    return { ...owner, refreshToken: await this.issue(owner) };
  }

  async findOwner(token: string) {
    const row = this.rows.get(token);
    return row ? { idUser: row.idUser, deviceId: row.deviceId } : null;
  }

  async revokeDevice({ idUser, deviceId }: RefreshOwner) {
    for (const row of this.rows.values()) {
      if (row.idUser === idUser && row.deviceId === deviceId) row.revoked = true;
    }
  }

  async revokeOtherDevices(idUser: string, deviceId: string) {
    for (const row of this.rows.values()) {
      if (row.idUser === idUser && row.deviceId !== deviceId) row.revoked = true;
    }
  }
}

export type SentMail = { kind: string; to: string; secret?: string; language?: string; message?: string };

export class FakeMailer {
  sent: SentMail[] = [];
  fail = false;

  async sendVerificationCode(recipient: MailRecipient, code: string, _minutes: number, language?: string) {
    this.sent.push({ kind: 'verificationCode', to: recipient.email, secret: code, language });
    return !this.fail;
  }

  async sendWelcome(recipient: MailRecipient, language?: string) {
    this.sent.push({ kind: 'welcome', to: recipient.email, language });
  }

  async sendPasswordReset(recipient: MailRecipient, password: string, _ttl: number, language?: string) {
    this.sent.push({ kind: 'passwordReset', to: recipient.email, secret: password, language });
    return !this.fail;
  }

  async sendSupport(recipient: MailRecipient, message: string, _number: number, language?: string) {
    this.sent.push({ kind: 'support', to: recipient.email, message, language });
    return !this.fail;
  }
}

export class FakeVersionPolicy {
  minBuild = 250;
  async evaluate(appVersion: string): Promise<VersionVerdict> {
    const match = /\+(\d+)$/.exec(appVersion);
    const build = match ? Number(match[1]) : null;
    return { blocked: build === null || build < this.minBuild, build, minBuild: this.minBuild };
  }
}

export const TEST_SECRET = 'test-secret-that-is-at-least-32-characters';

export function buildAuth({ exposeDevCode = false } = {}) {
  const clock = new Clock();
  const repository = new FakeRepository(clock);
  const codes = new FakeEmailCodes(clock);
  const sessions = new FakeSessions();
  const refreshTokens = new FakeRefreshTokens();
  const mailer = new FakeMailer();
  const version = new FakeVersionPolicy();
  const pushCleared: RefreshOwner[] = [];
  const pushTokens = { clearDevice: async (owner: RefreshOwner) => void pushCleared.push(owner) };
  const accessRecords: string[] = [];
  const accessLog = { record: async (idUser: string) => void accessRecords.push(idUser) };
  const tokens = new Tokens(TEST_SECRET, 3600);
  const logger = pino({ level: 'silent' });
  const now = () => clock.now;

  const service = new AuthService(
    repository as unknown as AuthRepository,
    version,
    sessions as unknown as Sessions,
    tokens,
    refreshTokens as unknown as RefreshTokens,
    codes as unknown as EmailCodes,
    {
      login: new AttemptLimiter(LOGIN_RULES, now),
      register: new AttemptLimiter(REGISTER_RULES, now),
      resetIp: new AttemptLimiter(RESET_IP_RULES, now),
      resetEmail: new AttemptLimiter(RESET_EMAIL_RULES, now),
      emailCodeIp: new AttemptLimiter(EMAIL_CODE_IP_RULES, now),
    },
    mailer as unknown as Mailer,
    pushTokens as unknown as PushTokens,
    logger,
    exposeDevCode,
  );

  const app = express();
  app.use(express.json());
  app.use(
    '/auth',
    authRoutes({
      service,
      repository: repository as unknown as AuthRepository,
      accessLog: accessLog as unknown as AccessLog,
      mailer: mailer as unknown as Mailer,
      logger,
    }),
  );
  app.use(errorHandler(logger));

  return { app, clock, repository, codes, sessions, refreshTokens, mailer, version, pushCleared, accessRecords, tokens };
}

export const DEVICE = {
  deviceId: 'device-a',
  platform: 'android',
  deviceBrand: 'Samsung',
  deviceModel: 'S24',
  appVersion: '2.5.0+250',
  osVersion: '15',
};
