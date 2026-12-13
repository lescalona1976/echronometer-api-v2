import type { Config } from '../src/core/config.js';

// Configuración de prueba: ninguna prueba unitaria se conecta a una base ni envía correos.
export const testConfig: Config = {
  env: 'test',
  host: '127.0.0.1',
  port: 4400,
  logLevel: 'silent',
  db: { host: '127.0.0.1', port: 3306, user: 'x', password: 'x', name: 'echronometer_test', connectionLimit: 1 },
  jwt: { secret: 'test-secret-that-is-at-least-32-characters', ttlSeconds: 3600, refreshTtlDays: 90 },
  emailCodeSecret: 'test-email-code-secret-at-least-32-chars',
  accessLogEnabled: false,
  geo: { apiKey: null, testIp: null },
  push: { enabled: false, serviceAccountPath: '' },
  mail: { enabled: false, host: '', port: 465, user: '', password: '', from: '', signupBcc: '', supportBcc: '', logCodes: true },
  files: { uploadPrefix: 'app/' },
  spaces: { key: '', secret: '', bucket: 'bucket', endpoint: 'https://region.example.invalid', deleteEnabled: false, accountDeleteEnabled: false, deletablePrefix: 'app/qa-v2/', publicOrigin: 'https://bucket.region.example.invalid' },
  publicBaseUrl: 'https://api.example.invalid/v2',
  helpVideosBaseUrl: 'https://api.example.invalid/assets/help/videos',
  weather: { apiKey: '' },
};
