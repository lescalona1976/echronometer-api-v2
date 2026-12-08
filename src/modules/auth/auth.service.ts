import { randomBytes, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { AppError } from '../../core/errors.js';
import type { AttemptLimiter } from '../../shared/attemptLimiter.js';
import { CODE_TTL_MINUTES, RESEND_DAILY_MAX, type EmailCodes } from '../../shared/emailCodes.js';
import type { MailLanguage, Mailer } from '../../shared/mail.js';
import { MESSAGES } from '../../shared/messages.js';
import { hashPassword, verifyPassword } from '../../shared/passwords.js';
import type { PushTokens } from '../../shared/pushTokens.js';
import type { RefreshTokens } from '../../shared/refreshTokens.js';
import type { SessionInput, Sessions } from '../../shared/sessions.js';
import type { Tokens } from '../../shared/tokens.js';
import type { VersionChecker } from '../../middleware/requireSupportedVersion.js';
import type { AuthRepository, PublicUser, UserRecord } from './auth.repository.js';
import type {
  ChangeEmailInput,
  ForgotPasswordInput,
  LoginInput,
  LogoutInput,
  RefreshInput,
  RegisterInput,
  ReleaseDeviceInput,
  ResendCodeInput,
  VerifyEmailInput,
} from './auth.schema.js';

const TEMPORARY_PASSWORD_TTL_HOURS = 24;

export type RequestContext = { ip: string; userAgent: string | null };

export type LoginResult = {
  token: string;
  refreshToken: string;
  expiresIn: number;
  user: PublicUser;
  deviceId: string;
  // Para después de responder: la bienvenida sale al verificar una cuenta nueva (01-ACCESO, 3.3 paso 5).
  welcome?: { recipient: PublicUser; language: MailLanguage };
};

export type CodeSent = { email: string; resendAfterSeconds: number };

export type AuthLimiters = {
  login: AttemptLimiter;
  register: AttemptLimiter;
  resetIp: AttemptLimiter;
  resetEmail: AttemptLimiter;
  emailCodeIp: AttemptLimiter;
};

type DeviceInput = Pick<
  LoginInput,
  'deviceId' | 'platform' | 'deviceBrand' | 'deviceModel' | 'appVersion' | 'osVersion'
>;

function mailLanguage(requested: MailLanguage | undefined, stored: string | null): MailLanguage {
  if (requested) return requested;
  return stored === 'es' ? 'es' : 'en';
}

// El orden de cada endpoint es el de 01-ACCESO, sección 3, que sigue a eAuction 2.0 más la verificación del correo.
export class AuthService {
  constructor(
    private readonly repository: AuthRepository,
    private readonly versionPolicy: VersionChecker,
    private readonly sessions: Sessions,
    private readonly tokens: Tokens,
    private readonly refreshTokens: RefreshTokens,
    private readonly emailCodes: EmailCodes,
    private readonly limiters: AuthLimiters,
    private readonly mailer: Mailer,
    private readonly pushTokens: PushTokens,
    private readonly logger: Logger,
    // Solo fuera de producción (Luis, 7-Dic): el código viaja en la respuesta como `devCode`, para probar desde Postman
    // sin buzón. En producción el campo no existe nunca.
    private readonly exposeDevCode = false,
  ) {}

  private devCode(code: string | undefined): { devCode?: string } {
    return this.exposeDevCode && code ? { devCode: code } : {};
  }

  async login(input: LoginInput, context: RequestContext): Promise<LoginResult> {
    if (this.limiters.login.isBlocked(context.ip)) {
      throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_ATTEMPTS);
    }

    // Va antes de las credenciales: es una puerta de versión y no debe revelar si la clave era buena.
    await this.requireSupportedVersion(input.appVersion, input.platform);

    const user = await this.repository.findUserByEmail(input.email);
    const credential = user ? await this.checkCredentials(user, input.password) : 'none';
    if (!user || credential === 'none') {
      this.limiters.login.register(context.ip);
      throw new AppError('INVALID_CREDENTIALS', MESSAGES.INVALID_CREDENTIALS);
    }

    // Solo quien ya demostró conocer la clave sabe que la cuenta está desactivada.
    if (user.status !== 1) {
      throw new AppError('ACCOUNT_DISABLED', MESSAGES.ACCOUNT_DISABLED);
    }

    this.limiters.login.clear(context.ip);

    // Si alguno de los dos ajustes falla, el usuario entra igual.
    if (credential === 'temporary') {
      try {
        await this.repository.promoteTemporaryPassword(user.id, await hashPassword(input.password));
      } catch (error) {
        this.logger.warn({ err: error }, 'Temporary password promotion failed');
      }
      // La temporal prueba que el buzón es suyo.
      user.emailVerified = 1;
    } else if (user.passwordType !== 'bcrypt') {
      try {
        await this.repository.upgradePassword(user.id, await hashPassword(input.password));
      } catch (error) {
        this.logger.warn({ err: error }, 'Password upgrade to bcrypt failed');
      }
    }

    if (user.emailVerified !== 1) {
      const { resendAfterSeconds, code } = await this.sendCodeOnLogin(user, input.language);
      throw new AppError('EMAIL_NOT_VERIFIED', MESSAGES.EMAIL_NOT_VERIFIED, {
        email: user.email,
        resendAfterSeconds,
        ...this.devCode(code),
      });
    }

    return this.openSession(user, input, context);
  }

  // No abre sesión: primero el código (Luis, 7-Dic). La bienvenida sale al verificar.
  async register(
    input: RegisterInput,
    context: RequestContext,
  ): Promise<{ verificationRequired: true; devCode?: string } & CodeSent> {
    if (this.limiters.register.isBlocked(context.ip)) {
      throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_REGISTRATIONS);
    }
    this.limiters.register.register(context.ip);

    await this.requireSupportedVersion(input.appVersion, input.platform);

    const id = randomUUID();
    const language = input.language ?? 'en';
    const created = await this.repository.createUser({
      id,
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email,
      passwordHash: await hashPassword(input.password),
      phoneNumber: input.phoneNumber ?? '',
      language,
    });
    if (!created) throw new AppError('EMAIL_ALREADY_USED', MESSAGES.EMAIL_ALREADY_USED);

    // Si el correo falla, el alta no se deshace: «Reenviar código» lo resuelve.
    const issued = await this.emailCodes.issue(id);
    if (issued.issued) {
      await this.mailer.sendVerificationCode(input, issued.code, CODE_TTL_MINUTES, language);
    }

    return {
      verificationRequired: true,
      email: input.email,
      resendAfterSeconds: issued.issued ? issued.resendAfterSeconds : 0,
      ...this.devCode(issued.issued ? issued.code : undefined),
    };
  }

  // Verifica y entra en un solo paso.
  async verifyEmail(input: VerifyEmailInput, context: RequestContext): Promise<LoginResult> {
    if (this.limiters.login.isBlocked(context.ip)) {
      throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_ATTEMPTS);
    }

    await this.requireSupportedVersion(input.appVersion, input.platform);

    const user = await this.repository.findUserByEmail(input.email);
    if (!user) throw new AppError('EMAIL_NOT_FOUND', MESSAGES.EMAIL_NOT_FOUND);
    if (user.status !== 1) throw new AppError('ACCOUNT_DISABLED', MESSAGES.ACCOUNT_DISABLED);
    if (user.emailVerified === 1) throw new AppError('EMAIL_ALREADY_VERIFIED', MESSAGES.EMAIL_ALREADY_VERIFIED);

    const result = await this.emailCodes.check(user.id, input.code);
    if (!result.valid) {
      if (result.reason === 'EXPIRED') throw new AppError('CODE_EXPIRED', MESSAGES.CODE_EXPIRED);
      this.limiters.login.register(context.ip);
      if (result.reason === 'EXHAUSTED') throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_CODE_ATTEMPTS);
      throw new AppError('INVALID_CODE', MESSAGES.INVALID_CODE, { attemptsLeft: result.attemptsLeft });
    }

    this.limiters.login.clear(context.ip);
    await this.repository.markEmailVerified(user.id);
    user.emailVerified = 1;

    const session = await this.openSession(user, input, context);
    if (user.createdByV2 === 1) {
      session.welcome = { recipient: session.user, language: mailLanguage(input.language, user.language) };
    }
    return session;
  }

  // Reenviar el código. Los límites por usuario viven en la base; el de la IP, en memoria como los demás frenos.
  async resendCode(
    input: ResendCodeInput,
    context: RequestContext,
  ): Promise<{ sent: true; resendAfterSeconds: number; devCode?: string }> {
    if (this.limiters.emailCodeIp.isBlocked(context.ip)) {
      throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_CODE_REQUESTS);
    }
    this.limiters.emailCodeIp.register(context.ip);

    // Distinguir los casos sigue el precedente de eAuction (Luis, 23-Sep): el alta ya revela si un correo existe.
    const user = await this.repository.findUserByEmail(input.email);
    if (!user) throw new AppError('EMAIL_NOT_FOUND', MESSAGES.EMAIL_NOT_FOUND);
    if (user.status !== 1) throw new AppError('ACCOUNT_DISABLED', MESSAGES.ACCOUNT_DISABLED);
    if (user.emailVerified === 1) throw new AppError('EMAIL_ALREADY_VERIFIED', MESSAGES.EMAIL_ALREADY_VERIFIED);

    const issued = await this.emailCodes.issue(user.id);
    if (!issued.issued) {
      if (issued.reason === 'TOO_SOON') {
        throw new AppError('RESEND_TOO_SOON', MESSAGES.RESEND_TOO_SOON, { retryAfterSeconds: issued.retryAfterSeconds });
      }
      throw new AppError('RESEND_DAILY_LIMIT', MESSAGES.RESEND_DAILY_LIMIT);
    }

    const sent = await this.mailer.sendVerificationCode(user, issued.code, CODE_TTL_MINUTES, mailLanguage(input.language, user.language));
    if (!sent) throw new AppError('MAIL_UNAVAILABLE', MESSAGES.MAIL_UNAVAILABLE);

    return { sent: true, resendAfterSeconds: issued.resendAfterSeconds, ...this.devCode(issued.code) };
  }

  // «¿Correo equivocado? Cámbialo»: con la clave y no con el token, porque aún no hay sesión. Comparte el freno del login.
  async changeEmail(input: ChangeEmailInput, context: RequestContext): Promise<CodeSent & { devCode?: string }> {
    if (this.limiters.login.isBlocked(context.ip)) {
      throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_ATTEMPTS);
    }

    const user = await this.repository.findUserByEmail(input.email);
    if (!user || !(await verifyPassword(input.password, user.password, user.passwordType))) {
      this.limiters.login.register(context.ip);
      throw new AppError('INVALID_CREDENTIALS', MESSAGES.INVALID_CREDENTIALS);
    }
    this.limiters.login.clear(context.ip);

    if (user.status !== 1) throw new AppError('ACCOUNT_DISABLED', MESSAGES.ACCOUNT_DISABLED);
    if (user.emailVerified === 1) throw new AppError('EMAIL_ALREADY_VERIFIED', MESSAGES.EMAIL_ALREADY_VERIFIED);
    if (input.newEmail === user.email) throw new AppError('SAME_EMAIL', MESSAGES.SAME_EMAIL);

    // Se mira antes de cambiar nada: sin códigos para hoy, el correo nuevo quedaría sin forma de verificarse.
    if ((await this.emailCodes.sentToday(user.id)) >= RESEND_DAILY_MAX) {
      throw new AppError('RESEND_DAILY_LIMIT', MESSAGES.RESEND_DAILY_LIMIT);
    }

    if (!(await this.repository.changeEmail(user.id, input.newEmail))) {
      throw new AppError('EMAIL_ALREADY_USED', MESSAGES.EMAIL_ALREADY_USED);
    }

    const issued = await this.emailCodes.issue(user.id, { ignoreInterval: true });
    if (!issued.issued) throw new AppError('RESEND_DAILY_LIMIT', MESSAGES.RESEND_DAILY_LIMIT);

    // Si el correo falla, el cambio ya está hecho: «Reenviar código» lo resuelve, como en el alta.
    await this.mailer.sendVerificationCode(
      { ...user, email: input.newEmail },
      issued.code,
      CODE_TTL_MINUTES,
      mailLanguage(input.language, user.language),
    );

    return { email: input.newEmail, resendAfterSeconds: issued.resendAfterSeconds, ...this.devCode(issued.code) };
  }

  // Igual que eAuction: los mensajes distinguen correo inexistente y cuenta desactivada a propósito (Luis, 23-Sep).
  async forgotPassword(input: ForgotPasswordInput, context: RequestContext): Promise<{ sent: boolean }> {
    if (this.limiters.resetIp.isBlocked(context.ip) || this.limiters.resetEmail.isBlocked(input.email)) {
      throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_RESETS);
    }
    this.limiters.resetIp.register(context.ip);
    this.limiters.resetEmail.register(input.email);

    const user = await this.repository.findUserByEmail(input.email);
    if (!user) throw new AppError('EMAIL_NOT_FOUND', MESSAGES.EMAIL_NOT_FOUND);
    if (user.status !== 1) throw new AppError('ACCOUNT_DISABLED', MESSAGES.ACCOUNT_DISABLED);

    const temporaryPassword = randomBytes(8).toString('hex');
    await this.repository.saveTemporaryPassword(user.id, temporaryPassword, TEMPORARY_PASSWORD_TTL_HOURS);

    const sent = await this.mailer.sendPasswordReset(
      user,
      temporaryPassword,
      TEMPORARY_PASSWORD_TTL_HOURS,
      mailLanguage(input.language, user.language),
    );
    if (!sent) throw new AppError('MAIL_UNAVAILABLE', MESSAGES.MAIL_UNAVAILABLE);

    return { sent: true };
  }

  // Repite las reglas del login: sin esto, una app vieja o una cuenta desactivada seguirían dentro indefinidamente.
  async refresh(input: RefreshInput, context: RequestContext): Promise<LoginResult> {
    await this.requireSupportedVersion(input.appVersion, input.platform);

    const rotated = await this.refreshTokens.rotate(input.refreshToken);

    const user = await this.repository.findUserById(rotated.idUser);
    if (!user || user.status !== 1) {
      await this.refreshTokens.revokeDevice(rotated);
      throw new AppError('ACCOUNT_DISABLED', MESSAGES.ACCOUNT_DISABLED);
    }

    // La ranura pudo liberarse desde otro aparato: esta sesión ya no existe.
    if (!(await this.sessions.exists(rotated.idUser, rotated.deviceId))) {
      await this.refreshTokens.revokeDevice(rotated);
      throw new AppError('SESSION_KICKED', MESSAGES.SESSION_KICKED);
    }

    await this.sessions.touch(rotated.idUser, rotated.deviceId, input.appVersion, context.ip);
    return this.buildResult(user, rotated.deviceId, rotated.refreshToken);
  }

  // Con credenciales: quien llega aquí viene del aviso de límite y aún no tiene sesión. Comparte freno con el login.
  // El teléfono liberado no pierde su cola: la sube cuando ese usuario vuelve a entrar en él (doc 06, sección 6).
  async releaseDevice(input: ReleaseDeviceInput, context: RequestContext): Promise<{ released: boolean }> {
    if (this.limiters.login.isBlocked(context.ip)) {
      throw new AppError('TOO_MANY_ATTEMPTS', MESSAGES.TOO_MANY_ATTEMPTS);
    }

    const user = await this.repository.findUserByEmail(input.email);
    if (!user || user.status !== 1 || !(await verifyPassword(input.password, user.password, user.passwordType))) {
      this.limiters.login.register(context.ip);
      throw new AppError('INVALID_CREDENTIALS', MESSAGES.INVALID_CREDENTIALS);
    }
    this.limiters.login.clear(context.ip);

    // Sin revocar, el aparato liberado podría seguir renovando su sesión.
    const owner = { idUser: user.id, deviceId: input.releaseDeviceId };
    await this.refreshTokens.revokeDevice(owner);
    await this.pushTokens.clearDevice(owner);
    return { released: await this.sessions.release(user.id, input.releaseDeviceId) };
  }

  // Siempre responde: el cierre en el teléfono no puede quedarse a medias, y repetirlo no es un error.
  async logout(input: LogoutInput): Promise<{ released: boolean }> {
    const owner = await this.refreshTokens.findOwner(input.refreshToken);
    if (!owner) return { released: false };

    await this.refreshTokens.revokeDevice(owner);
    await this.pushTokens.clearDevice(owner);
    return { released: await this.sessions.release(owner.idUser, owner.deviceId) };
  }

  private async requireSupportedVersion(appVersion: string, platform: string): Promise<void> {
    const version = await this.versionPolicy.evaluate(appVersion, platform);
    if (version.blocked) {
      throw new AppError('UPDATE_REQUIRED', MESSAGES.UPDATE_REQUIRED, {
        minBuild: version.minBuild,
        currentBuild: version.build,
      });
    }
  }

  // La clave real según `password_type`, o la temporal vigente.
  private async checkCredentials(user: UserRecord, password: string): Promise<'real' | 'temporary' | 'none'> {
    if (await verifyPassword(password, user.password, user.passwordType)) return 'real';
    return (await this.repository.hasValidTemporaryPassword(user.id, password)) ? 'temporary' : 'none';
  }

  // Manda un código salvo que haya uno enviado hace menos de 2 minutos. Nunca frena la respuesta 403: si no sale, la
  // pantalla «Verifica tu correo» tiene su «Reenviar».
  private async sendCodeOnLogin(
    user: UserRecord,
    language: MailLanguage | undefined,
  ): Promise<{ resendAfterSeconds: number; code?: string }> {
    try {
      const issued = await this.emailCodes.issue(user.id);
      if (issued.issued) {
        await this.mailer.sendVerificationCode(user, issued.code, CODE_TTL_MINUTES, mailLanguage(language, user.language));
        return { resendAfterSeconds: issued.resendAfterSeconds, code: issued.code };
      }
      return { resendAfterSeconds: issued.reason === 'TOO_SOON' ? issued.retryAfterSeconds : 0 };
    } catch (error) {
      this.logger.warn({ err: error }, 'Verification code on login failed');
      return { resendAfterSeconds: 0 };
    }
  }

  // Del paso 7 del login en adelante: ranura, sesión y renovación. Lo comparten el login y la verificación.
  private async openSession(user: UserRecord, device: DeviceInput, context: RequestContext): Promise<LoginResult> {
    const session: SessionInput = {
      idUser: user.id,
      deviceId: device.deviceId,
      platform: device.platform,
      deviceBrand: device.deviceBrand,
      deviceModel: device.deviceModel,
      appVersion: device.appVersion,
      osVersion: device.osVersion ?? null,
      userAgent: context.userAgent?.slice(0, 255) ?? null,
      ip: context.ip,
    };

    await this.checkDeviceSlot(session);

    // Se escribe y se espera antes de responder: la app llama enseguida con el token, y si la fila aún no existe la
    // sesión parece expulsada (eAuction, iPhone, 22-Sep). Si falla, no frena.
    try {
      await this.sessions.register(session);
    } catch (error) {
      this.logger.warn({ err: error }, 'Session register failed');
    }

    const refreshToken = await this.refreshTokens.issue({ idUser: user.id, deviceId: device.deviceId });
    return this.buildResult(user, device.deviceId, refreshToken);
  }

  private buildResult(user: UserRecord, deviceId: string, refreshToken: string): LoginResult {
    const { password: _password, passwordType: _type, language: _language, createdByV2: _created, ...publicUser } = user;
    return {
      token: this.tokens.sign({ idUser: user.id, deviceId }),
      refreshToken,
      expiresIn: this.tokens.expiresInSeconds,
      user: publicUser,
      deviceId,
    };
  }

  private async checkDeviceSlot(session: SessionInput): Promise<void> {
    const verdict = await this.sessions.evaluateSlots(session.idUser, session.deviceId);
    if (verdict.allow) return;

    await this.sessions.logBlock(session, verdict);

    // En `report` se anota y se deja entrar: mide a quién afectaría antes de afectarlo.
    if (verdict.mode !== 'enforce') return;

    throw new AppError('DEVICE_LIMIT', MESSAGES.DEVICE_LIMIT, {
      maxDevices: verdict.maxAllowed,
      activeDevices: verdict.activeSlots,
      devices: await this.sessions.listDevices(session.idUser),
    });
  }
}
