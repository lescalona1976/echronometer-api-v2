import { Router, type Request } from 'express';
import type { Logger } from 'pino';
import { validate } from '../../middleware/validate.js';
import type { AccessLog } from '../../shared/accessLog.js';
import type { Mailer } from '../../shared/mail.js';
import type { AuthRepository } from './auth.repository.js';
import {
  changeEmailSchema,
  forgotPasswordSchema,
  loginSchema,
  logoutSchema,
  refreshSchema,
  registerSchema,
  releaseDeviceSchema,
  resendCodeSchema,
  verifyEmailSchema,
  type ChangeEmailInput,
  type ForgotPasswordInput,
  type LoginInput,
  type LogoutInput,
  type RefreshInput,
  type RegisterInput,
  type ReleaseDeviceInput,
  type ResendCodeInput,
  type VerifyEmailInput,
} from './auth.schema.js';
import type { AuthService, LoginResult, RequestContext } from './auth.service.js';

export type AuthRouteDependencies = {
  service: AuthService;
  repository: AuthRepository;
  accessLog: AccessLog;
  mailer: Mailer;
  logger: Logger;
};

function contextOf(req: Request): RequestContext {
  return { ip: req.ip ?? '0.0.0.0', userAgent: req.get('user-agent') ?? null };
}

// Rutas públicas de acceso (01-ACCESO, sección 3). nginx quita `/v2` y aquí se montan en `/auth`.
export function authRoutes({ service, repository, accessLog, mailer, logger }: AuthRouteDependencies): Router {
  const router = Router();

  // Lo que va después de responder: el acceso con su ubicación, la última entrada y, si toca, la bienvenida.
  // Nada de esto frena ni cambia la respuesta.
  function afterSession(result: LoginResult, ip: string): void {
    void accessLog.record(result.user.id, result.deviceId, ip);
    repository.touchLastAccess(result.user.id).catch((error: unknown) => {
      logger.warn({ err: error }, 'Last access update failed');
    });
    if (result.welcome) void mailer.sendWelcome(result.welcome.recipient, result.welcome.language);
  }

  function sessionBody(result: LoginResult) {
    const { deviceId: _deviceId, welcome: _welcome, ...body } = result;
    return body;
  }

  router.post('/login', validate(loginSchema), async (req, res) => {
    const context = contextOf(req);
    const result = await service.login(res.locals.body as LoginInput, context);
    res.status(200).json(sessionBody(result));
    afterSession(result, context.ip);
  });

  router.post('/register', validate(registerSchema), async (req, res) => {
    res.status(201).json(await service.register(res.locals.body as RegisterInput, contextOf(req)));
  });

  router.post('/email/verify', validate(verifyEmailSchema), async (req, res) => {
    const context = contextOf(req);
    const result = await service.verifyEmail(res.locals.body as VerifyEmailInput, context);
    res.status(200).json(sessionBody(result));
    afterSession(result, context.ip);
  });

  router.post('/email/code', validate(resendCodeSchema), async (req, res) => {
    res.status(200).json(await service.resendCode(res.locals.body as ResendCodeInput, contextOf(req)));
  });

  router.post('/email/change', validate(changeEmailSchema), async (req, res) => {
    res.status(200).json(await service.changeEmail(res.locals.body as ChangeEmailInput, contextOf(req)));
  });

  router.post('/password/forgot', validate(forgotPasswordSchema), async (req, res) => {
    res.status(200).json(await service.forgotPassword(res.locals.body as ForgotPasswordInput, contextOf(req)));
  });

  router.post('/devices/release', validate(releaseDeviceSchema), async (req, res) => {
    res.status(200).json(await service.releaseDevice(res.locals.body as ReleaseDeviceInput, contextOf(req)));
  });

  router.post('/refresh', validate(refreshSchema), async (req, res) => {
    const context = contextOf(req);
    const result = await service.refresh(res.locals.body as RefreshInput, context);
    res.status(200).json(sessionBody(result));
    void accessLog.record(result.user.id, result.deviceId, context.ip);
  });

  router.post('/logout', validate(logoutSchema), async (_req, res) => {
    res.status(200).json(await service.logout(res.locals.body as LogoutInput));
  });

  return router;
}
