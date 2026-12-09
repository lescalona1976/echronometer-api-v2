import { Router, type RequestHandler } from 'express';
import { validate } from '../../middleware/validate.js';
import type { AccessLog } from '../../shared/accessLog.js';
import type { Sessions } from '../../shared/sessions.js';
import type { TokenClaims } from '../../shared/tokens.js';
import {
  changePasswordSchema,
  deleteAccountSchema,
  preferencesSchema,
  pushTokenSchema,
  supportSchema,
  updateProfileSchema,
  type ChangePasswordInput,
  type DeleteAccountInput,
  type PreferencesInput,
  type PushTokenInput,
  type SupportInput,
  type UpdateProfileInput,
} from './me.schema.js';
import type { MeService } from './me.service.js';

export type MeRouteDependencies = {
  requireAuth: RequestHandler;
  service: MeService;
  sessions: Sessions;
  accessLog: AccessLog;
};

// Tu cuenta (02-MAS, sección 3). nginx quita `/v2` y aquí se montan en `/me`. Todo con sesión.
export function meRoutes({ requireAuth, service, sessions, accessLog }: MeRouteDependencies): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/', async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    res.json(await service.getProfile(idUser));
  });

  router.patch('/', validate(updateProfileSchema), async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    res.json(await service.updateProfile(idUser, res.locals.body as UpdateProfileInput));
  });

  router.delete('/', validate(deleteAccountSchema), async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    res.json(await service.deleteAccount(idUser, res.locals.body as DeleteAccountInput));
  });

  router.post('/password', validate(changePasswordSchema), async (_req, res) => {
    res.json(await service.changePassword(res.locals.auth as TokenClaims, res.locals.body as ChangePasswordInput));
  });

  // Las ranuras, con la de este teléfono marcada (eAuction).
  router.get('/devices', async (_req, res) => {
    const { idUser, deviceId } = res.locals.auth as TokenClaims;
    await service.getProfile(idUser);
    const devices = await sessions.listDevices(idUser);
    res.json({ devices: devices.map((device) => ({ ...device, current: device.deviceId === deviceId })) });
  });

  router.get('/logins', async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    await service.getProfile(idUser);
    res.json({ logins: await accessLog.recent(idUser) });
  });

  router.get('/preferences', async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    res.json(await service.getPreferences(idUser));
  });

  router.put('/push-token', validate(pushTokenSchema), async (_req, res) => {
    const { fcmToken } = res.locals.body as PushTokenInput;
    res.json(await service.savePushToken(res.locals.auth as TokenClaims, fcmToken));
  });

  router.put('/preferences', validate(preferencesSchema), async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    res.json(await service.savePreferences(idUser, res.locals.body as PreferencesInput));
  });

  router.post('/support', validate(supportSchema), async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    res.json(await service.sendSupport(idUser, res.locals.body as SupportInput));
  });

  return router;
}
