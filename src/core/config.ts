import { z } from 'zod';

// La base de producción. Fuera de producción, el API se niega a usarla.
const PRODUCTION_DB_NAME = 'echronometer';

// Cada tramo agrega sus variables cuando llega. El tramo 1 (acceso) trae JWT, código de correo, correo y accesos.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  // 4100 eAuction 1.0, 4200 api_echronometer, 4300 eAuction 2.0, 4400 este API.
  PORT: z.coerce.number().int().min(1).max(65535).default(4400),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DB_HOST: z.string().default('127.0.0.1'),
  DB_PORT: z.coerce.number().int().min(1).max(65535).default(3306),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  DB_NAME: z.string().min(1),
  DB_CONNECTION_LIMIT: z.coerce.number().int().min(1).max(100).default(10),
  // Distinta del JWT_KEY del API actual: los tokens de un API no sirven en el otro.
  JWT_SECRET: z.string().min(32),
  JWT_TTL_SECONDS: z.coerce.number().int().min(60).default(3600),
  REFRESH_TTL_DAYS: z.coerce.number().int().min(1).default(90),
  // La clave del HMAC del código de 6 cifras. Sin ella, quien copie la base adivina los códigos en segundos.
  EMAIL_CODE_SECRET: z.string().min(32),
  ACCESS_LOG_ENABLED: z.enum(['true', 'false']).default('false'),
  IPGEOLOCATION_KEY: z.string().min(1).optional(),
  GEO_TEST_IP: z.string().min(1).optional(),
  // El correo real solo se enciende en producción: la base de copia tiene correos de clientes reales.
  MAIL_ENABLED: z.enum(['true', 'false']).default('false'),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_USER: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  MAIL_FROM: z.string().default(''),
  // Copia oculta de cada bienvenida (decisión de Luis, 7-Dic, punto 2): la lista vive aquí, nunca en el código.
  ADMIN_SIGNUP_BCC: z.string().default(''),
  // Copia oculta de cada mensaje de soporte (02-MAS, 3.6). Igual que la de arriba: nunca en el código.
  SUPPORT_BCC: z.string().default(''),
  // La carpeta de la 2.5 dentro del bucket (decisión 1 del 8-Dic). Fuera de producción, las pruebas van a `app/qa-v2/`.
  UPLOAD_PREFIX: z.string().regex(/^([a-z0-9-]+\/)*$/).optional(),
  // El bucket de la 2.3.1 con la llave propia del API 2.0, limitada a él (Luis, 9-Dic; eAuction, 5-Nov). Sin llave, las subidas
  // responden 503. El borrado del bucket queda apagado mientras viva la 2.3.1 (04-TRABAJOS, 4.5).
  SPACES_KEY: z.string().default(''),
  SPACES_SECRET: z.string().default(''),
  SPACES_BUCKET: z.string().default('eworkoutspace'),
  SPACES_ENDPOINT: z.url({ protocol: /^https$/ }).default('https://sfo3.digitaloceanspaces.com'),
  SPACES_DELETE_ENABLED: z.enum(['true', 'false']).default('false'),
  // Aparte: solo al borrar la cuenta se borran sus archivos del bucket (Luis, 13-Dic; 02-MAS, 3.8).
  SPACES_ACCOUNT_DELETE_ENABLED: z.enum(['true', 'false']).default('false'),
  // Los avisos push (04-TRABAJOS, 4.2): como el correo, solo en producción. La cuenta de servicio de Firebase vive en el droplet;
  // aquí solo va su ruta, nunca su contenido.
  PUSH_ENABLED: z.enum(['true', 'false']).default('false'),
  FIREBASE_SERVICE_ACCOUNT_PATH: z.string().default(''),
  // La raíz pública de los enlaces para compartir caballos: `${PUBLIC_BASE_URL}/h/<código>` (03-CABALLOS, 4.10).
  PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }).default('https://api.echronometer.gelfensteinfarm.com/v2'),
  // Dónde están los videos de la ayuda (06-AYUDA): los sirve el API 1, como en la 2.3.1.
  HELP_VIDEOS_BASE_URL: z.url({ protocol: /^https?$/ }).default('https://api.echronometer.gelfensteinfarm.com/assets/help/videos'),
  // El clima del cronómetro (07-CLIMA): la llave de OpenWeatherMap, la misma de eAuction 2.0 (Luis, 9-Dic). Sin llave,
  // `/weather` responde 503 y el resto del API funciona.
  OPENWEATHER_API_KEY: z.string().default(''),
});

export type Config = {
  env: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: string;
  db: { host: string; port: number; user: string; password: string; name: string; connectionLimit: number };
  jwt: { secret: string; ttlSeconds: number; refreshTtlDays: number };
  emailCodeSecret: string;
  accessLogEnabled: boolean;
  geo: { apiKey: string | null; testIp: string | null };
  push: { enabled: boolean; serviceAccountPath: string };
  mail: {
    enabled: boolean;
    host: string;
    port: number;
    user: string;
    password: string;
    from: string;
    signupBcc: string;
    supportBcc: string;
    // Fuera de producción el código se anota en el log, para poder probar sin buzón.
    logCodes: boolean;
  };
  files: { uploadPrefix: string };
  spaces: {
    key: string;
    secret: string;
    bucket: string;
    endpoint: string;
    deleteEnabled: boolean;
    accountDeleteEnabled: boolean;
    // Lo único que se puede borrar del bucket; vacío, todo. La base de copia nombra archivos reales de los usuarios.
    deletablePrefix: string;
    publicOrigin: string;
  };
  publicBaseUrl: string;
  helpVideosBaseUrl: string;
  weather: { apiKey: string };
};

// Falla al arrancar si algo falta o está mal: un API mal configurado no debe levantar.
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Invalid environment variables: ${fields}`);
  }

  const env = parsed.data;

  // Seguro: en desarrollo y pruebas es imposible apuntar a la base de producción.
  if (env.NODE_ENV !== 'production' && env.DB_NAME === PRODUCTION_DB_NAME) {
    throw new Error('Refusing to use the production database outside production');
  }

  // Seguro: fuera de producción no sale ni un correo, como en eAuction 2.0.
  if (env.MAIL_ENABLED === 'true' && env.NODE_ENV !== 'production') {
    throw new Error('Refusing to send real mail outside production');
  }

  // Lo mismo con los avisos push: la base de copia tiene los tokens de teléfonos reales.
  if (env.PUSH_ENABLED === 'true' && env.NODE_ENV !== 'production') {
    throw new Error('Refusing to send real push notifications outside production');
  }
  if (env.PUSH_ENABLED === 'true' && !env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    throw new Error('Push is enabled but FIREBASE_SERVICE_ACCOUNT_PATH is missing');
  }

  if (env.MAIL_ENABLED === 'true' && (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASSWORD || !env.MAIL_FROM)) {
    throw new Error('Mail is enabled but SMTP_HOST, SMTP_USER, SMTP_PASSWORD or MAIL_FROM is missing');
  }

  return {
    env: env.NODE_ENV,
    host: env.HOST,
    port: env.PORT,
    logLevel: env.LOG_LEVEL,
    db: {
      host: env.DB_HOST,
      port: env.DB_PORT,
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      name: env.DB_NAME,
      connectionLimit: env.DB_CONNECTION_LIMIT,
    },
    jwt: { secret: env.JWT_SECRET, ttlSeconds: env.JWT_TTL_SECONDS, refreshTtlDays: env.REFRESH_TTL_DAYS },
    emailCodeSecret: env.EMAIL_CODE_SECRET,
    accessLogEnabled: env.ACCESS_LOG_ENABLED === 'true',
    geo: {
      apiKey: env.IPGEOLOCATION_KEY ?? null,
      testIp: env.NODE_ENV === 'production' ? null : (env.GEO_TEST_IP ?? null),
    },
    push: { enabled: env.PUSH_ENABLED === 'true', serviceAccountPath: env.FIREBASE_SERVICE_ACCOUNT_PATH },
    mail: {
      enabled: env.MAIL_ENABLED === 'true',
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      user: env.SMTP_USER,
      password: env.SMTP_PASSWORD,
      from: env.MAIL_FROM,
      signupBcc: env.ADMIN_SIGNUP_BCC,
      supportBcc: env.SUPPORT_BCC,
      logCodes: env.NODE_ENV !== 'production',
    },
    files: { uploadPrefix: env.UPLOAD_PREFIX ?? (env.NODE_ENV === 'production' ? 'app/' : 'app/qa-v2/') },
    spaces: {
      key: env.SPACES_KEY,
      secret: env.SPACES_SECRET,
      bucket: env.SPACES_BUCKET,
      endpoint: env.SPACES_ENDPOINT,
      deleteEnabled: env.SPACES_DELETE_ENABLED === 'true',
      accountDeleteEnabled: env.SPACES_ACCOUNT_DELETE_ENABLED === 'true',
      deletablePrefix: env.NODE_ENV === 'production' ? '' : 'app/qa-v2/',
      // La URL pública que lee la 2.3.1: `https://<bucket>.<región>.digitaloceanspaces.com/<clave>`.
      publicOrigin: `https://${env.SPACES_BUCKET}.${new URL(env.SPACES_ENDPOINT).host}`,
    },
    // Sin la barra final, para armar `${publicBaseUrl}/h/<código>`.
    publicBaseUrl: env.PUBLIC_BASE_URL.replace(/\/+$/, ''),
    // Sin la barra final, para armar `${helpVideosBaseUrl}/<archivo>`.
    helpVideosBaseUrl: env.HELP_VIDEOS_BASE_URL.replace(/\/+$/, ''),
    weather: { apiKey: env.OPENWEATHER_API_KEY },
  };
}
