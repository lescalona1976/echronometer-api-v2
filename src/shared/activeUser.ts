import { AppError } from '../core/errors.js';
import type { AuthRepository, UserRecord } from '../modules/auth/auth.repository.js';
import { MESSAGES } from './messages.js';

// Copia de eAuction 2.0 (`shared/activeUser.ts`). El token vale una hora: en ese tiempo la cuenta pudo borrarse o
// desactivarse, así que cada ruta con sesión vuelve a leer la fila.
export async function requireActiveUser(repository: AuthRepository, idUser: string): Promise<UserRecord> {
  const user = await repository.findUserById(idUser);
  if (!user) throw new AppError('UNAUTHORIZED', MESSAGES.UNAUTHORIZED);
  if (user.status !== 1) throw new AppError('ACCOUNT_DISABLED', MESSAGES.ACCOUNT_DISABLED);
  return user;
}
