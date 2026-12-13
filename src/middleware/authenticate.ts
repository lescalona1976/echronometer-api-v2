import jwt from 'jsonwebtoken';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import { AppError } from '../core/errors.js';
import { MESSAGES } from '../shared/messages.js';
import type { Sessions } from '../shared/sessions.js';
import type { TokenClaims, Tokens } from '../shared/tokens.js';

export function authenticate(tokens: Tokens, sessions: Sessions, logger: Logger): RequestHandler {
  return async (req, res, next) => {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';

    let claims: TokenClaims;
    try {
      claims = tokens.verify(token);
    } catch (error) {
      // La app distingue este caso: un token vencido se renueva sin molestar al usuario.
      const expired = error instanceof jwt.TokenExpiredError;
      next(new AppError(expired ? 'TOKEN_EXPIRED' : 'UNAUTHORIZED', expired ? MESSAGES.TOKEN_EXPIRED : MESSAGES.UNAUTHORIZED));
      return;
    }

    // Principio heredado: si no se puede comprobar, se deja pasar. Fallar cerrado aquí tumbaría toda la app.
    try {
      if (!(await sessions.exists(claims.idUser, claims.deviceId))) {
        // Si no se puede saber, la ranura se liberó: nunca se da por borrada una cuenta sin prueba.
        const deleted = await sessions.accountDeleted(claims.idUser).catch(() => false);
        next(deleted ? new AppError('ACCOUNT_DELETED', MESSAGES.ACCOUNT_DELETED) : new AppError('SESSION_KICKED', MESSAGES.SESSION_KICKED));
        return;
      }
    } catch (error) {
      logger.warn({ err: error }, 'Session check failed, allowing');
    }

    res.locals.auth = claims;
    next();
  };
}

// Sin cabecera entra como invitado. Con cabecera se exige un token válido: tratar un token vencido
// como invitado haría creer a la app que el usuario perdió sus permisos.
export function optionalAuth(requireAuth: RequestHandler): RequestHandler {
  return (req, res, next) => {
    if (req.get('authorization')) return requireAuth(req, res, next);
    next();
  };
}
