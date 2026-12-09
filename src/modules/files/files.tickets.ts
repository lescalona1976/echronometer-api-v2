import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FilePurpose } from './files.purposes.js';

// Copia de eAuction 2.0 (`files.tickets.ts`). El permiso de subida viaja firmado de ida y vuelta, así no hace falta una
// tabla de subidas pendientes. La firma usa el secreto del JWT con un contexto propio: un ticket no sirve como token ni
// al revés.
export type FileTicket = {
  idUser: string;
  purpose: FilePurpose;
  key: string;
  contentType: string;
  size: number;
  // El caballo o el trabajo de destino; vacío para el avatar.
  target?: string;
  // Segundos desde 1970.
  exp: number;
};

const sign = (secret: string, payload: string) => createHmac('sha256', `${secret}:file-ticket`).update(payload).digest('base64url');

export function signTicket(secret: string, ticket: FileTicket): string {
  const payload = Buffer.from(JSON.stringify(ticket)).toString('base64url');
  return `${payload}.${sign(secret, payload)}`;
}

// Null si la firma no cuadra o ya venció.
export function readTicket(secret: string, value: string, now = Date.now()): FileTicket | null {
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const ticket = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as FileTicket;
    return ticket.exp * 1000 > now ? ticket : null;
  } catch {
    return null;
  }
}

// La carpeta de cada usuario: estable y sin revelar su id, que el API actual acepta en el cuerpo de varias rutas.
export function userFolder(secret: string, idUser: string): string {
  return createHmac('sha256', `${secret}:file-folder`).update(idUser).digest('hex').slice(0, 24);
}
