import { createHash, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';

// El mismo costo que el API actual (`bcrypt`, 12 rondas). bcryptjs escribe `$2b$`, que el `bcrypt` nativo del API
// actual lee igual: la 2.3.1 sigue entrando con una clave que la 2.5 reescribió.
export const BCRYPT_ROUNDS = 12;

export type PasswordType = 'md5' | 'bcrypt';

export function md5Hash(password: string): string {
  return createHash('md5').update(password, 'utf8').digest('hex');
}

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

// Igual que `verifyPassword` del API actual (user.controller.js:175): decide `password_type`, y sin dato es md5.
export async function verifyPassword(password: string, stored: string, type: PasswordType | null): Promise<boolean> {
  if (!stored) return false;

  if (type === 'bcrypt') {
    try {
      return await bcrypt.compare(password, stored);
    } catch {
      return false;
    }
  }

  const expected = Buffer.from(md5Hash(password), 'utf8');
  const actual = Buffer.from(stored.toLowerCase(), 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
