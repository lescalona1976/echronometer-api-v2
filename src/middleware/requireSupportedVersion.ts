import type { RequestHandler } from 'express';
import { AppError } from '../core/errors.js';
import { MESSAGES } from '../shared/messages.js';
import type { VersionVerdict } from '../shared/versionPolicy.js';

// Lo único que necesita del lado de la política: así las pruebas no tocan la base.
export type VersionChecker = { evaluate(appVersion: string, platform: string): Promise<VersionVerdict> };

// Como en eAuction 2.0, la versión se revisa donde la app se identifica (entrar, registrarse), con `appVersion`
// y `platform` del cuerpo ya validado. Va después de `validate(...)`; sin esos campos, cuenta como versión
// desconocida y decide `block_unknown_version`. No se monta en `/health`.
export function requireSupportedVersion(policy: VersionChecker): RequestHandler {
  return async (_req, res, next) => {
    const body = (res.locals.body ?? {}) as { appVersion?: unknown; platform?: unknown };
    const appVersion = typeof body.appVersion === 'string' ? body.appVersion : '';
    const platform = typeof body.platform === 'string' ? body.platform : '';

    try {
      const verdict = await policy.evaluate(appVersion, platform);
      if (verdict.blocked) {
        next(
          new AppError('UPDATE_REQUIRED', MESSAGES.UPDATE_REQUIRED, {
            minBuild: verdict.minBuild,
            currentBuild: verdict.build,
          }),
        );
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
