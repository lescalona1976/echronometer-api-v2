// Un solo tipo de error conocido. La app decide por `code`, nunca por el texto.
// Cada tramo agrega sus códigos cuando llega, en inglés y en mayúsculas.
export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'INVALID_CREDENTIALS'
  | 'INVALID_REFRESH_TOKEN'
  | 'SESSION_KICKED'
  | 'UNAUTHORIZED'
  | 'TOKEN_EXPIRED'
  | 'ACCOUNT_DISABLED'
  | 'ACCOUNT_DELETED'
  | 'EMAIL_NOT_VERIFIED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'EMAIL_NOT_FOUND'
  | 'INVALID_CODE'
  | 'SAME_EMAIL'
  | 'DEVICE_LIMIT'
  | 'EMAIL_ALREADY_USED'
  | 'EMAIL_ALREADY_VERIFIED'
  | 'CODE_EXPIRED'
  | 'UPDATE_REQUIRED'
  | 'TOO_MANY_ATTEMPTS'
  | 'RESEND_TOO_SOON'
  | 'RESEND_DAILY_LIMIT'
  | 'INTERNAL_ERROR'
  | 'MAIL_UNAVAILABLE'
  | 'STORAGE_UNAVAILABLE'
  // Tramo 3, Caballos (03-CABALLOS, sección 4).
  | 'HORSE_NOT_FOUND'
  | 'ACCESS_BLOCKED'
  | 'VERSION_CONFLICT'
  | 'LAST_OWNER'
  | 'ACCESS_NOT_FOUND'
  | 'SHARE_LINK_NOT_FOUND'
  | 'SHARE_LINK_EXPIRED'
  // Tramo 4, Trabajos (04-TRABAJOS, sección 4).
  | 'WORKOUT_NOT_FOUND'
  | 'PARENT_NOT_FOUND'
  | 'LAPS_LOCKED'
  | 'HORSE_LOCKED'
  // Tramo de archivos (360 de archivos, 9-Dic).
  | 'FILE_NOT_FOUND'
  // El clima del cronómetro (07-CLIMA): sin llave o con OpenWeatherMap caído.
  | 'WEATHER_UNAVAILABLE'
  // La bandeja de avisos (08-AVISOS): no existe o es de otro usuario.
  | 'NOTIFICATION_NOT_FOUND'
  // La transmisión en vivo (09-EN_VIVO).
  | 'LIVE_NOT_FOUND'
  | 'LIVE_ENDED'
  | 'LIVE_NO_AUDIENCE';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  INVALID_CREDENTIALS: 401,
  INVALID_REFRESH_TOKEN: 401,
  SESSION_KICKED: 401,
  UNAUTHORIZED: 401,
  TOKEN_EXPIRED: 401,
  ACCOUNT_DISABLED: 403,
  // La cuenta se borró y quien llama lo prueba con su sesión: el teléfono quita su copia (privacidad, 13-Dic).
  ACCOUNT_DELETED: 401,
  // Clave correcta, correo sin verificar: la app abre «Verifica tu correo» (01-ACCESO, 3.1 paso 6).
  EMAIL_NOT_VERIFIED: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  EMAIL_NOT_FOUND: 404,
  // Código equivocado: `details.attemptsLeft` dice cuántos quedan.
  INVALID_CODE: 400,
  SAME_EMAIL: 400,
  DEVICE_LIMIT: 409,
  EMAIL_ALREADY_USED: 409,
  EMAIL_ALREADY_VERIFIED: 409,
  // El código no existe o pasó de 15 minutos: hay que pedir otro.
  CODE_EXPIRED: 410,
  // La app es más vieja que el mínimo de la política de versión.
  UPDATE_REQUIRED: 426,
  TOO_MANY_ATTEMPTS: 429,
  // Reenvío antes de 2 minutos: `details.retryAfterSeconds`.
  RESEND_TOO_SOON: 429,
  RESEND_DAILY_LIMIT: 429,
  INTERNAL_ERROR: 500,
  MAIL_UNAVAILABLE: 503,
  // Sin almacenamiento de archivos configurado (02-MAS, 3.7).
  STORAGE_UNAVAILABLE: 503,
  // El caballo no existe o no tengo acceso: no se distingue, para no revelar caballos ajenos.
  HORSE_NOT_FOUND: 404,
  NOTIFICATION_NOT_FOUND: 404,
  ACCESS_BLOCKED: 403,
  // Mi `baseVersion` no es la del servidor: `details` trae su copia (`horse` y `access`).
  VERSION_CONFLICT: 409,
  // El cambio dejaría el caballo sin Owner.
  LAST_OWNER: 409,
  ACCESS_NOT_FOUND: 404,
  SHARE_LINK_NOT_FOUND: 404,
  SHARE_LINK_EXPIRED: 410,
  // El trabajo no existe o no lo veo: no se distingue.
  WORKOUT_NOT_FOUND: 404,
  // El caballo del trabajo no está en el servidor (o no lo veo): el teléfono espera a que suba (doc 06, § 4.1).
  PARENT_NOT_FOUND: 404,
  // Los lapsos se escriben una sola vez.
  LAPS_LOCKED: 409,
  // El caballo solo se asigna a un trabajo que no tiene.
  HORSE_LOCKED: 409,
  // El archivo no está en la lista del trabajo.
  FILE_NOT_FOUND: 404,
  WEATHER_UNAVAILABLE: 503,
  // La transmisión no existe, no es mía o no veo ninguno de sus caballos: no se distingue.
  LIVE_NOT_FOUND: 404,
  // Ya se cerró: para volver a transmitir hace falta otra.
  LIVE_ENDED: 409,
  // Nadie más puede ver esos caballos.
  LIVE_NO_AUDIENCE: 409,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.details = details;
  }
}
