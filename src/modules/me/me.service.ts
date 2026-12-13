import type { Logger } from 'pino';
import { AppError } from '../../core/errors.js';
import { requireActiveUser } from '../../shared/activeUser.js';
import type { FileStore } from '../../shared/fileStorage.js';
import type { PushTokens } from '../../shared/pushTokens.js';
import type { AttemptLimiter } from '../../shared/attemptLimiter.js';
import { MAIL_LANGUAGES, type Mailer, type MailLanguage } from '../../shared/mail.js';
import { MESSAGES } from '../../shared/messages.js';
import { hashPassword, verifyPassword } from '../../shared/passwords.js';
import type { RefreshTokens } from '../../shared/refreshTokens.js';
import type { TokenClaims } from '../../shared/tokens.js';
import type { AuthRepository, PublicUser, UserRecord } from '../auth/auth.repository.js';
import { userFolder } from '../files/files.tickets.js';
import type { MeRepository, SavedPreferences, StoredPreferences } from './me.repository.js';
import type {
  ChangePasswordInput,
  DeleteAccountInput,
  PreferencesInput,
  SupportInput,
  UpdateProfileInput,
} from './me.schema.js';

// Una marca del teléfono más allá de un día en el futuro bloquearía todos los cambios posteriores (02-MAS, 3.5).
const FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;

// Dónde viven los archivos de la cuenta: la carpeta de la 2.5 sale del id con la misma llave que las subidas (`FilesService`).
export type AccountStorage = {
  store: Pick<FileStore, 'accountDeleteEnabled' | 'listKeys' | 'deleteAccountKeys'>;
  mediaOrigin: string;
  uploadPrefix: string;
  secret: string;
};

export type MeLimiters = { password: AttemptLimiter; support: AttemptLimiter };

export function toPublicUser(user: UserRecord): PublicUser {
  const { password: _password, passwordType: _type, language: _language, createdByV2: _created, ...publicUser } = user;
  return publicUser;
}

function mailLanguage(language: string | null): MailLanguage {
  return MAIL_LANGUAGES.includes(language as MailLanguage) ? (language as MailLanguage) : 'en';
}

// Tu cuenta (02-MAS), con el método de `MeService` de eAuction 2.0. La identidad sale siempre del token.
export class MeService {
  constructor(
    private readonly users: AuthRepository,
    private readonly repository: MeRepository,
    private readonly refreshTokens: RefreshTokens,
    private readonly limiters: MeLimiters,
    private readonly mailer: Mailer,
    private readonly logger: Logger,
    private readonly storage: AccountStorage,
    private readonly now: () => number = Date.now,
    // El token de FCM del aparato (como eAuction 2.0, PUT /me/push-token): sin él, el aviso de Trabajos (04, 4.2) no llega.
    private readonly pushTokens: Pick<PushTokens, 'save'> | null = null,
  ) {}

  async savePushToken(claims: TokenClaims, fcmToken: string): Promise<{ saved: boolean }> {
    await this.activeUser(claims.idUser);
    if (!this.pushTokens) throw new Error('Push tokens are not configured');
    await this.pushTokens.save(claims, fcmToken);
    return { saved: true };
  }

  async getProfile(idUser: string): Promise<PublicUser> {
    return toPublicUser(await this.activeUser(idUser));
  }

  async updateProfile(idUser: string, input: UpdateProfileInput): Promise<PublicUser> {
    await this.activeUser(idUser);
    await this.repository.updateProfile(idUser, input);
    return this.getProfile(idUser);
  }

  // Los demás teléfonos pierden su renovación; este sigue (eAuction `changePassword`).
  async changePassword(claims: TokenClaims, input: ChangePasswordInput): Promise<{ changed: boolean }> {
    const user = await this.activeUser(claims.idUser);
    await this.requireCurrentPassword(user, input.currentPassword);
    await this.repository.updatePassword(user.id, await hashPassword(input.newPassword));
    await this.refreshTokens.revokeOtherDevices(user.id, claims.deviceId);
    return { changed: true };
  }

  async getPreferences(idUser: string): Promise<StoredPreferences> {
    await this.activeUser(idUser);
    return this.repository.readPreferences(idUser);
  }

  async savePreferences(idUser: string, input: PreferencesInput): Promise<SavedPreferences> {
    await this.activeUser(idUser);
    const updatedAt = new Date(input.updatedAt);
    if (updatedAt.getTime() - this.now() > FUTURE_TOLERANCE_MS) {
      const message = 'updatedAt cannot be more than one day in the future';
      throw new AppError('VALIDATION_FAILED', message, [{ path: 'updatedAt', message }]);
    }
    return this.repository.savePreferences(idUser, input.chronometer, updatedAt.toISOString());
  }

  // Requiere red (Luis, 8-Dic): si el correo no sale, el usuario lo sabe.
  async sendSupport(idUser: string, input: SupportInput): Promise<{ sent: boolean; requestNumber: number }> {
    const user = await this.activeUser(idUser);
    if (this.limiters.support.isBlocked(user.id)) {
      throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_SUPPORT_MESSAGES);
    }
    this.limiters.support.register(user.id);

    // El número de solicitud del API actual: los segundos desde 1970.
    const requestNumber = Math.round(this.now() / 1000);
    const sent = await this.mailer.sendSupport(user, input.message, requestNumber, mailLanguage(user.language));
    if (!sent) throw new AppError('MAIL_UNAVAILABLE', MESSAGES.MAIL_UNAVAILABLE);
    return { sent: true, requestNumber };
  }

  async deleteAccount(idUser: string, input: DeleteAccountInput): Promise<{ deleted: boolean }> {
    const user = await this.activeUser(idUser);
    await this.requireCurrentPassword(user, input.currentPassword);

    // Sus archivos, si está encendido (`SPACES_ACCOUNT_DELETE_ENABLED`); apagado, solo se anota cuántos serían.
    const { store, mediaOrigin, uploadPrefix, secret } = this.storage;
    let files = {};
    const deleted = await this.repository.deleteAccount(user.id, user.email, mediaOrigin, async (found) => {
      const keys = new Set(found.keys);
      if (store.accountDeleteEnabled) {
        // Lo que subió la 2.5 y ya no nombra ninguna fila: las fotos que cambió o quitó.
        const folder = await store.listKeys(`${uploadPrefix}${userFolder(secret, user.id)}/`);
        for (const key of folder) if (!found.isNamed(key)) keys.add(key);
      }
      files = { files: keys.size, shared: found.shared.length, unknown: found.unknown.length, filesDeleted: store.accountDeleteEnabled };
      await store.deleteAccountKeys([...keys]);
    });
    this.logger.info({ idUser: user.id, deleted, ...files }, 'Account deleted');
    return { deleted: true };
  }

  // El freno es por usuario y lo comparten cambiar la clave y borrar la cuenta (eAuction `requireCurrentPassword`).
  private async requireCurrentPassword(user: UserRecord, password: string): Promise<void> {
    if (this.limiters.password.isBlocked(user.id)) {
      throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_ATTEMPTS);
    }
    if (!(await verifyPassword(password, user.password, user.passwordType))) {
      this.limiters.password.register(user.id);
      throw new AppError('INVALID_CREDENTIALS', MESSAGES.INVALID_CREDENTIALS);
    }
    this.limiters.password.clear(user.id);
  }

  private activeUser(idUser: string): Promise<UserRecord> {
    return requireActiveUser(this.users, idUser);
  }
}
