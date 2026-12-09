// Levanta en local una copia del API 1 contra echronometer_test (precedente: api_eauction_v2/scripts/compare-v1/run-v1.mjs).
//   node scripts/compare-v1/run-v1.mjs <carpeta de la copia>
// - La base va siempre explícita: si falta DB_MYSQL, el API 1 usa `echronometer` (producción). Aquí nunca falta.
// - La base vieja (legacy) apunta a un puerto cerrado: nada sale de esta Mac hacia ella.
// - Sin Firebase (no hay cuenta de servicio en la copia): no sale ningún aviso. El correo es el simulador (nodemailer.stub.js).
// - El almacenamiento apunta a un puerto cerrado: nada se sube.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
process.loadEnvFile('.env');
const TEST_DB = 'echronometer_test';
if (process.env.DB_NAME !== TEST_DB) throw new Error(`Only ${TEST_DB} is allowed here`);
const dir = process.argv[2];
if (!dir || !existsSync(`${dir}/src/index.js`)) throw new Error('Usage: run-v1.mjs <copy folder>');
if (existsSync(`${dir}/.env`)) throw new Error('The copy must not have a .env');
// La llave del JWT de la copia: la comparación firma con ella los tokens del API 1 (su login rechaza @example.invalid).
const jwtKey = process.env.V1_JWT_KEY;
if (!jwtKey || jwtKey.length < 32) throw new Error('Set V1_JWT_KEY (32+ chars) for the local copy');
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'development', NJS_PORT: '4901',
  DB_HOST: process.env.DB_HOST, DB_PORT: process.env.DB_PORT, DB_USER: process.env.DB_USER, DB_PASSWORD: process.env.DB_PASSWORD,
  DB_MYSQL: TEST_DB, DB_CONNECTIONLIMIT: '10',
  DB_LEGACY_HOST: '127.0.0.1', DB_LEGACY_PORT: '9', DB_LEGACY_USER: 'none', DB_LEGACY_PASSWORD: 'none', DB_LEGACY_MYSQL: 'none',
  JWT_KEY: jwtKey,
  S3_ENDPOINT: 'http://127.0.0.1:9', SPACES_ENDPOINT: 'http://127.0.0.1:9', AWS_ACCESS_KEY_ID: 'local', AWS_SECRET_ACCESS_KEY: 'local',
  AWS_REGION: 'local', BUCKET_NAME: 'local', BUCKET: 'local', EMAIL_USER: 'local@example.invalid', EMAIL_PASS: 'local',
  API_PUBLIC_URL: 'http://127.0.0.1:4901',
};
const child = spawn('node_modules/.bin/babel-node', ['--presets=@babel/preset-env', 'src/index.js'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', (d) => { const s = String(d); if (/listen|running|puerto|port/i.test(s)) process.stdout.write(s.slice(0, 200)); });
child.stderr.on('data', (d) => process.stderr.write(String(d).slice(0, 300)));
child.on('exit', (code) => { console.log('v1 salió', code); process.exit(0); });
