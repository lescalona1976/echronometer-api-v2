// Certificación del tramo 1 (acceso) contra echronometer_test: 01-ACCESO.md, sección 7.
//
// Uso:  npm run build && node scripts/certify-access.mjs
//
// - Levanta el API compilado (dist/) en un puerto libre, contra la base del .env, y lo llama por HTTP.
// - Solo corre si la base es echronometer_test (por el nombre y por SELECT DATABASE()).
// - Crea sus propias cuentas (`cert-…@example.invalid`: md5, bcrypt, sin verificar, desactivada) y las borra al final;
//   lo que cuelga de ellas se va en cascada.
// - No sale ningún correo: el cartero se sustituye por uno que solo guarda el código y la clave temporal.
// - Anota el código HTTP de cada caso y el conteo de filas antes, después y tras la limpieza.
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { createPool } from 'mysql2/promise';
import { pino } from 'pino';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';
import { authenticate } from '../dist/middleware/authenticate.js';
import { errorHandler } from '../dist/middleware/errorHandler.js';
import { Sessions } from '../dist/shared/sessions.js';
import { Tokens } from '../dist/shared/tokens.js';

const TEST_DB = 'echronometer_test';
const TABLES = [
  'user',
  'user_session',
  'user_refresh_token',
  'email_verification_code',
  'user_password_reset',
  'user_device_block_log',
  'user_device_limit',
  'accesslog',
];

process.loadEnvFile('.env');
const config = loadConfig();
if (config.db.name !== TEST_DB) throw new Error(`Refusing to certify against ${config.db.name}`);
if (config.mail.enabled) throw new Error('Refusing to certify with real mail enabled');

const logger = pino({ level: 'silent' });
const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);

// El cartero de la certificación: no envía nada, solo recuerda el último secreto por correo.
const outbox = [];
const mailer = {
  async sendVerificationCode(recipient, code) {
    outbox.push({ kind: 'verificationCode', to: recipient.email, secret: code });
    return true;
  },
  async sendWelcome(recipient) {
    outbox.push({ kind: 'welcome', to: recipient.email });
  },
  async sendPasswordReset(recipient, password) {
    outbox.push({ kind: 'passwordReset', to: recipient.email, secret: password });
    return true;
  },
};
const lastSecret = (kind, to) => outbox.filter((mail) => mail.kind === kind && mail.to === to).at(-1)?.secret;

const app = createApp({ logger, db, config, mailer });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const results = [];
async function call(path, body, headers = {}) {
  const response = await fetch(`${base}${path}`, {
    method: path.startsWith('GET ') ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
function record(section, name, expected, got, extraOk = true) {
  const code = got.body?.error?.code;
  const shown = code ? `${got.status} ${code}` : String(got.status);
  const ok = shown === expected && extraOk;
  results.push({ section, name, expected, got: shown, ok });
  return got;
}
function check(section, name, expected, actual) {
  const ok = String(actual) === String(expected);
  results.push({ section, name, expected: String(expected), got: String(actual), ok });
}

async function counts() {
  const all = {};
  for (const table of TABLES) {
    const [[row]] = await db.query(`SELECT COUNT(*) AS total FROM ${table}`);
    all[table] = Number(row.total);
  }
  const [[certRow]] = await db.query("SELECT COUNT(*) AS total FROM user WHERE email LIKE 'cert-%@example.invalid'");
  all['user (cert-*)'] = Number(certRow.total);
  return all;
}

const run = randomUUID().slice(0, 8);
const PASSWORD = 'Cert-Passw0rd';
const email = (label) => `cert-${run}-${label}@example.invalid`;
const device = (deviceId, appVersion = '2.5.0+250') => ({
  deviceId: `cert-${run}-${deviceId}`,
  platform: 'android',
  deviceBrand: 'Certify',
  deviceModel: 'Script',
  appVersion,
  osVersion: '15',
});
const md5 = (value) => createHash('md5').update(value).digest('hex');

async function insertUser(label, { type = 'md5', verified = 1, status = 1 } = {}) {
  const id = randomUUID();
  const password = type === 'md5' ? md5(PASSWORD) : await bcrypt.hash(PASSWORD, 12);
  await db.query(
    `INSERT INTO user (id, firstName, lastName, email, password, password_type, phoneNumber, emailVerified, status,
                       emailGraceUntil)
     VALUES (?, 'Cert', ?, ?, ?, ?, '', ?, ?, NOW() + INTERVAL 7 DAY)`,
    [id, label, email(label), password, type, verified, status],
  );
  return id;
}
async function userRow(id) {
  const [[row]] = await db.query(
    `SELECT email, password, password_type AS passwordType, emailVerified,
            emailGraceUntil <= NOW() AS legacyLockNow, emailGraceUntil = registerDate AS noGrace
       FROM user WHERE id = ?`,
    [id],
  );
  return row;
}
// Lo que hace `verifyPassword` del API actual (user.controller.js:175) con lo guardado.
async function currentApiAccepts(id, password) {
  const row = await userRow(id);
  return row.passwordType === 'bcrypt' ? bcrypt.compare(password, row.password) : md5(password) === row.password;
}

const before = await counts();
let after = null;
let cleaned = null;

try {
  // 7. Versión: el build menor que el mínimo responde 426 en login, alta, verificación y refresh.
  const old = '2.4.9+249';
  const idMd5 = await insertUser('md5');
  record('7 Versión', 'login build 249', '426 UPDATE_REQUIRED', await call('/auth/login', { email: email('md5'), password: PASSWORD, ...device('v', old) }));
  record('7 Versión', 'register build 249', '426 UPDATE_REQUIRED', await call('/auth/register', { firstName: 'C', lastName: 'V', email: email('v'), password: PASSWORD, ...device('v', old) }));
  record('7 Versión', 'email/verify build 249', '426 UPDATE_REQUIRED', await call('/auth/email/verify', { email: email('md5'), code: '000000', ...device('v', old) }));

  // 1. Login.
  const md5Login = record('1 Login', 'md5 correcta', '200', await call('/auth/login', { email: email('md5'), password: PASSWORD, ...device('m1') }));
  const md5After = await userRow(idMd5);
  check('1 Login', 'md5 → bcrypt ($2b$12$, password_type)', 'bcrypt $2b$12$', `${md5After.passwordType} ${md5After.password.slice(0, 7)}`);
  check('1 Login', 'verifyPassword del API actual acepta la clave ya en bcrypt', 'true', await currentApiAccepts(idMd5, PASSWORD));
  record('7 Versión', 'refresh build 249', '426 UPDATE_REQUIRED', await call('/auth/refresh', { refreshToken: md5Login.body.refreshToken, platform: 'android', appVersion: old }));

  const idBcrypt = await insertUser('bcrypt', { type: 'bcrypt' });
  record('1 Login', 'bcrypt correcta', '200', await call('/auth/login', { email: email('bcrypt'), password: PASSWORD, ...device('b1') }));
  record('1 Login', 'clave mala', '401 INVALID_CREDENTIALS', await call('/auth/login', { email: email('bcrypt'), password: 'wrong-pass', ...device('b1') }));
  await insertUser('off', { status: 0 });
  record('1 Login', 'desactivada', '403 ACCOUNT_DISABLED', await call('/auth/login', { email: email('off'), password: PASSWORD, ...device('o1') }));
  const idPending = await insertUser('pending', { verified: 0 });
  const pending = record('1 Login', 'sin verificar (manda código)', '403 EMAIL_NOT_VERIFIED', await call('/auth/login', { email: email('pending'), password: PASSWORD, ...device('p1') }));
  check('1 Login', 'sin verificar: resendAfterSeconds', '120', pending.body.error?.details?.resendAfterSeconds);
  const [[pendingCode]] = await db.query('SELECT COUNT(*) AS n FROM email_verification_code WHERE idUser = ?', [idPending]);
  check('1 Login', 'sin verificar: fila del código, sin sesión', '1 0', `${pendingCode.n} ${(await db.query('SELECT COUNT(*) AS n FROM user_session WHERE idUser = ?', [idPending]))[0][0].n}`);
  const [[codeStored]] = await db.query('SELECT codeHash FROM email_verification_code WHERE idUser = ?', [idPending]);
  const plainCode = lastSecret('verificationCode', email('pending'));
  check('1 Login', 'el código se guarda como HMAC, no en claro ni en sha256', 'true',
    codeStored.codeHash !== plainCode && codeStored.codeHash !== createHash('sha256').update(plainCode).digest('hex') && codeStored.codeHash.length === 64);
  const again = await call('/auth/login', { email: email('pending'), password: PASSWORD, ...device('p1') });
  check('1 Login', 'segundo login < 2 min: no reenvía', '1', outbox.filter((mail) => mail.to === email('pending')).length);
  check('1 Login', 'segundo login < 2 min: resendAfterSeconds ≤ 120', 'true', again.body.error.details.resendAfterSeconds <= 120);

  // 4. Clave olvidada (y el caso «temporal» del login).
  const idTemp = await insertUser('temp', { verified: 0 });
  const tempBefore = await userRow(idTemp);
  record('4 Clave olvidada', 'forgot', '200', await call('/auth/password/forgot', { email: email('temp') }));
  const temporary = lastSecret('passwordReset', email('temp'));
  check('4 Clave olvidada', 'la clave real no cambia', 'true', (await userRow(idTemp)).password === tempBefore.password);
  const [[tempRow]] = await db.query('SELECT tempHash FROM user_password_reset WHERE idUser = ?', [idTemp]);
  check('4 Clave olvidada', 'la temporal se guarda como huella', 'true', tempRow.tempHash !== temporary && tempRow.tempHash.length === 64);
  check('4 Clave olvidada', 'API actual: la real sigue y la temporal no sirve', 'true false', `${await currentApiAccepts(idTemp, PASSWORD)} ${await currentApiAccepts(idTemp, temporary)}`);
  const otherTemp = await call('/auth/password/forgot', { email: email('bcrypt') });
  record('4 Clave olvidada', 'forgot de otra cuenta', '200', otherTemp);
  await db.query('UPDATE user_password_reset SET expiresAt = NOW() - INTERVAL 1 SECOND WHERE idUser = ?', [idBcrypt]);
  record('4 Clave olvidada', 'temporal vencida (24 h)', '401 INVALID_CREDENTIALS', await call('/auth/login', { email: email('bcrypt'), password: lastSecret('passwordReset', email('bcrypt')), ...device('b1') }));
  record('1 Login', 'temporal vigente (sin verificar)', '200', await call('/auth/login', { email: email('temp'), password: temporary, ...device('t1') }));
  const tempAfter = await userRow(idTemp);
  check('1 Login', 'temporal: pasa a clave bcrypt y verifica el correo', 'bcrypt 1', `${tempAfter.passwordType} ${tempAfter.emailVerified}`);
  check('1 Login', 'temporal: API actual acepta la temporal como clave', 'true', await currentApiAccepts(idTemp, temporary));
  const [[tempLeft]] = await db.query('SELECT COUNT(*) AS n FROM user_password_reset WHERE idUser = ?', [idTemp]);
  check('1 Login', 'temporal: su fila se borra', '0', tempLeft.n);

  // 2. Alta.
  const registeredNew = record('2 Alta', 'correo nuevo', '201', await call('/auth/register', { firstName: 'Cert', lastName: 'New', email: email('new'), password: PASSWORD, ...device('n1'), language: 'es' }));
  check('2 Alta', 'devCode (fuera de producción) = código enviado', 'true', registeredNew.body.devCode === lastSecret('verificationCode', email('new')));
  const [[created]] = await db.query('SELECT id FROM user WHERE email = ?', [email('new')]);
  const createdRow = await userRow(created.id);
  check('2 Alta', 'bcrypt, sin verificar, sin gracia (bloqueo 2.3.1 inmediato)', 'bcrypt 0 1 1',
    `${createdRow.passwordType} ${createdRow.emailVerified} ${createdRow.noGrace} ${createdRow.legacyLockNow}`);
  const [[createdSessions]] = await db.query('SELECT COUNT(*) AS n FROM user_session WHERE idUser = ?', [created.id]);
  check('2 Alta', 'no abre sesión', '0', createdSessions.n);
  record('2 Alta', 'correo repetido', '409 EMAIL_ALREADY_USED', await call('/auth/register', { firstName: 'Cert', lastName: 'Dup', email: email('md5'), password: PASSWORD, ...device('n1') }));
  record('2 Alta', 'correo repetido con mayúsculas', '409 EMAIL_ALREADY_USED', await call('/auth/register', { firstName: 'Cert', lastName: 'Dup', email: email('md5').toUpperCase(), password: PASSWORD, ...device('n1') }));

  // 3. Código.
  const newEmail = email('new');
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await call('/auth/email/verify', { email: newEmail, code: '000000', ...device('n1') });
    record('3 Código', `incorrecto ${attempt}`, '400 INVALID_CODE', wrong, wrong.body.error?.details?.attemptsLeft === 5 - attempt);
  }
  record('3 Código', 'quinto fallo: el código muere', '429 TOO_MANY_ATTEMPTS', await call('/auth/email/verify', { email: newEmail, code: '000000', ...device('n1') }));
  record('3 Código', 'el correcto ya no sirve tras el quinto fallo', '410 CODE_EXPIRED', await call('/auth/email/verify', { email: newEmail, code: lastSecret('verificationCode', newEmail), ...device('n1') }));
  record('3 Código', 'reenvío antes de 2 min', '429 RESEND_TOO_SOON', await call('/auth/email/code', { email: newEmail }));
  // Se adelanta el reloj del código en la base, en vez de esperar 2 minutos entre envíos.
  const rewind = () => db.query('UPDATE email_verification_code SET lastSentAt = lastSentAt - INTERVAL 3 MINUTE WHERE idUser = ?', [created.id]);
  for (let sent = 2; sent <= 5; sent += 1) {
    await rewind();
    record('3 Código', `reenvío ${sent} del día`, '200', await call('/auth/email/code', { email: newEmail }));
  }
  await rewind();
  record('3 Código', 'sexto del día', '429 RESEND_DAILY_LIMIT', await call('/auth/email/code', { email: newEmail }));
  await db.query('UPDATE email_verification_code SET expiresAt = NOW() - INTERVAL 1 SECOND WHERE idUser = ?', [created.id]);
  record('3 Código', 'vencido (15 min)', '410 CODE_EXPIRED', await call('/auth/email/verify', { email: newEmail, code: lastSecret('verificationCode', newEmail), ...device('n1') }));
  // Día siguiente: el tope de 5 se reinicia. Se mueve `sentDay` a ayer en vez de esperar.
  await db.query('UPDATE email_verification_code SET sentDay = CURDATE() - INTERVAL 1 DAY, lastSentAt = lastSentAt - INTERVAL 3 MINUTE WHERE idUser = ?', [created.id]);
  record('3 Código', 'al día siguiente se puede reenviar', '200', await call('/auth/email/code', { email: newEmail }));
  record('3 Código', 'alta nueva: correcto, verifica y entra', '200', await call('/auth/email/verify', { email: newEmail, code: lastSecret('verificationCode', newEmail), ...device('n1') }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  check('3 Código', 'alta nueva verificada: sale la bienvenida', '1', outbox.filter((mail) => mail.kind === 'welcome' && mail.to === newEmail).length);

  // Cambio de correo, con la cuenta «pending» (su código es de hace segundos: no espera los 2 minutos).
  const changedEmail = email('changed');
  record('3 Código', 'cambio de correo: clave mala', '401 INVALID_CREDENTIALS', await call('/auth/email/change', { email: email('pending'), password: 'wrong-pass', newEmail: changedEmail }));
  record('3 Código', 'cambio de correo: mismo correo', '400 SAME_EMAIL', await call('/auth/email/change', { email: email('pending'), password: PASSWORD, newEmail: email('pending') }));
  record('3 Código', 'cambio de correo: tomado', '409 EMAIL_ALREADY_USED', await call('/auth/email/change', { email: email('pending'), password: PASSWORD, newEmail: email('md5') }));
  record('3 Código', 'cambio de correo: cuenta verificada', '409 EMAIL_ALREADY_VERIFIED', await call('/auth/email/change', { email: email('bcrypt'), password: PASSWORD, newEmail: changedEmail }));
  record('3 Código', 'cambio de correo', '200', await call('/auth/email/change', { email: email('pending'), password: PASSWORD, newEmail: changedEmail }));
  check('3 Código', 'cambio: correo nuevo en la base y código enviado allí', `${changedEmail} true`,
    `${(await userRow(idPending)).email} ${Boolean(lastSecret('verificationCode', changedEmail))}`);
  record('3 Código', 'el código viejo no sirve tras el cambio', '400 INVALID_CODE', await call('/auth/email/verify', { email: changedEmail, code: plainCode, ...device('p1') }));
  const verified = record('3 Código', 'correcto: verifica y entra', '200', await call('/auth/email/verify', { email: changedEmail, code: lastSecret('verificationCode', changedEmail), ...device('p1') }));
  const pendingAfter = await userRow(idPending);
  const [[pendingCodeLeft]] = await db.query('SELECT COUNT(*) AS n FROM email_verification_code WHERE idUser = ?', [idPending]);
  check('3 Código', 'correcto: emailVerified=1, fila del código borrada, LoginResult', '1 0 true',
    `${pendingAfter.emailVerified} ${pendingCodeLeft.n} ${typeof verified.body.token === 'string' && verified.body.user?.emailVerified === 1}`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  check('3 Código', 'cuenta de la 2.3.1 verificada: sin bienvenida', '0', outbox.filter((mail) => mail.kind === 'welcome' && mail.to === changedEmail).length);
  record('3 Código', 'ya verificada: reenviar', '409 EMAIL_ALREADY_VERIFIED', await call('/auth/email/code', { email: changedEmail }));

  // 5. Ranuras.
  const first = md5Login.body;
  const second = record('5 Ranuras', 'segundo aparato', '409 DEVICE_LIMIT', await call('/auth/login', { email: email('md5'), password: PASSWORD, ...device('m2') }));
  check('5 Ranuras', 'el 409 lista el aparato ocupado', `1 1 ${device('m1').deviceId}`,
    `${second.body.error.details.maxDevices} ${second.body.error.details.activeDevices} ${second.body.error.details.devices?.[0]?.deviceId}`);
  const [[blocks]] = await db.query("SELECT COUNT(*) AS n FROM user_device_block_log WHERE idUser = ? AND mode = 'enforce'", [idMd5]);
  check('5 Ranuras', 'el bloqueo queda en user_device_block_log', '1', blocks.n);
  record('5 Ranuras', 'el aparato conocido entra', '200', await call('/auth/login', { email: email('md5'), password: PASSWORD, ...device('m1') }));
  record('5 Ranuras', 'liberar con clave mala', '401 INVALID_CREDENTIALS', await call('/auth/devices/release', { email: email('md5'), password: 'wrong-pass', releaseDeviceId: device('m1').deviceId }));
  const released = record('5 Ranuras', 'liberar el primero', '200', await call('/auth/devices/release', { email: email('md5'), password: PASSWORD, releaseDeviceId: device('m1').deviceId }));
  check('5 Ranuras', 'released', 'true', released.body.released);
  const m2 = record('5 Ranuras', 'volver a entrar con el segundo', '200', await call('/auth/login', { email: email('md5'), password: PASSWORD, ...device('m2') }));
  record('5 Ranuras', 'refresh del liberado (token revocado)', '401 INVALID_REFRESH_TOKEN', await call('/auth/refresh', { refreshToken: first.refreshToken, platform: 'android', appVersion: '2.5.0+250' }));
  const rotated = record('5 Ranuras', 'refresh del activo rota', '200', await call('/auth/refresh', { refreshToken: m2.body.refreshToken, platform: 'android', appVersion: '2.5.0+250' }));
  record('5 Ranuras', 'reintento del token gastado < 30 s', '200', await call('/auth/refresh', { refreshToken: m2.body.refreshToken, platform: 'android', appVersion: '2.5.0+250' }));
  const [[stored]] = await db.query('SELECT COUNT(*) AS n FROM user_refresh_token WHERE tokenHash = ?', [rotated.body.refreshToken]);
  check('5 Ranuras', 'la renovación se guarda solo como huella', '0', stored.n);
  // Ranura borrada sin revocar (como la libera otro camino): el refresh responde SESSION_KICKED.
  await db.query('DELETE FROM user_session WHERE idUser = ? AND deviceId = ?', [idMd5, device('m2').deviceId]);
  record('5 Ranuras', 'refresh con la ranura borrada', '401 SESSION_KICKED', await call('/auth/refresh', { refreshToken: rotated.body.refreshToken, platform: 'android', appVersion: '2.5.0+250' }));
  await db.query("INSERT INTO user_device_limit (idUser, maxDevices, notes) VALUES (?, 3, 'certify-access')", [idBcrypt]);
  // La cuenta ya ocupa una ranura (b1): con la excepción de 3 entran dos más y el cuarto aparato no.
  for (const deviceId of ['x1', 'x2']) {
    record('5 Ranuras', `excepción de 3: aparato ${deviceId}`, '200', await call('/auth/login', { email: email('bcrypt'), password: PASSWORD, ...device(deviceId) }));
  }
  record('5 Ranuras', 'excepción de 3: cuarto aparato', '409 DEVICE_LIMIT', await call('/auth/login', { email: email('bcrypt'), password: PASSWORD, ...device('x3') }));
  const loggedOut = record('5 Ranuras', 'logout', '200', await call('/auth/logout', { refreshToken: verified.body.refreshToken }));
  check('5 Ranuras', 'logout libera la ranura; repetirlo responde igual', 'true 200 false', `${loggedOut.body.released} ${(await call('/auth/logout', { refreshToken: verified.body.refreshToken })).status} ${(await call('/auth/logout', { refreshToken: verified.body.refreshToken })).body.released}`);

  // 6. El candado, montado sobre una ruta de prueba con las piezas compiladas.
  const tokens = new Tokens(config.jwt.secret, config.jwt.ttlSeconds);
  const guarded = (sessions) => {
    const guardApp = express();
    guardApp.get('/private', authenticate(tokens, sessions, logger), (_req, res) => res.json({ ok: true }));
    guardApp.use(errorHandler(logger));
    return guardApp;
  };
  const probe = async (guardApp, token) => {
    const guardServer = guardApp.listen(0, '127.0.0.1');
    await new Promise((resolve) => guardServer.once('listening', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${guardServer.address().port}/private`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      return { status: response.status, body: await response.json() };
    } finally {
      guardServer.close();
    }
  };
  const liveGuard = guarded(new Sessions(db, logger));
  const [bcryptSession] = (await db.query('SELECT deviceId FROM user_session WHERE idUser = ? LIMIT 1', [idBcrypt]))[0];
  const validToken = tokens.sign({ idUser: idBcrypt, deviceId: bcryptSession.deviceId });
  record('6 Candado', 'token válido', '200', await probe(liveGuard, validToken));
  const expired = jwt.sign({ deviceId: bcryptSession.deviceId }, config.jwt.secret, { algorithm: 'HS256', issuer: 'echronometer-api-v2', subject: idBcrypt, expiresIn: -5 });
  record('6 Candado', 'token vencido', '401 TOKEN_EXPIRED', await probe(liveGuard, expired));
  record('6 Candado', 'sin token', '401 UNAUTHORIZED', await probe(liveGuard, null));
  record('6 Candado', 'token del aparato liberado', '401 SESSION_KICKED', await probe(liveGuard, md5Login.body.token));
  // Base caída: un pool hacia un puerto cerrado. El candado deja pasar.
  const deadPool = createPool({ host: '127.0.0.1', port: 9, user: 'x', password: 'x', database: 'x', connectTimeout: 1000 });
  record('6 Candado', 'base caída: deja pasar', '200', await probe(guarded(new Sessions(deadPool, logger)), validToken));
  await deadPool.end().catch(() => {});

  // Ningún correo salió hacia una dirección real: todos los del cartero son del dominio de prueba.
  check('General', 'correos «enviados» fuera de example.invalid', '0', outbox.filter((mail) => !mail.to.endsWith('@example.invalid')).length);

  after = await counts();
} finally {
  // Limpieza: las cuentas de esta corrida; sus filas se van en cascada.
  await db.query("DELETE FROM user WHERE email LIKE ? AND email LIKE '%@example.invalid'", [`cert-${run}-%`]);
  cleaned = await counts();
  server.close();
  await db.end();
}

const failed = results.filter((result) => !result.ok);
console.log('| Sección | Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|---|');
for (const result of results) {
  console.log(`| ${result.section} | ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
}
console.log('\n| Tabla | Antes | Después | Tras limpiar |');
console.log('|---|---:|---:|---:|');
for (const table of Object.keys(before)) {
  console.log(`| ${table} | ${before[table]} | ${after?.[table] ?? '-'} | ${cleaned?.[table] ?? '-'} |`);
}
console.log(`\n${results.length - failed.length}/${results.length} casos correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
