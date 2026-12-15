// Certificación del tramo 2 («Más») contra echronometer_test: 02-MAS.md, sección 10.
//
// Uso:  npm run build && node scripts/certify-more.mjs
//
// - Levanta el API compilado (dist/) en un puerto libre, contra la base del .env, y lo llama por HTTP.
// - Solo corre si la base es echronometer_test (por el nombre y por SELECT DATABASE()) y con el correo apagado.
// - Crea sus propias cuentas (`cert-…@example.invalid`), con caballos, trabajos y lo demás de prueba, y lo borra al final.
// - No sale ningún correo: el cartero se sustituye por uno que solo anota. Nada se sube: el almacenamiento va
//   apagado, aunque el .env tenga su llave, y responde 503.
// - Para `DELETE /me` toma una huella de cada tabla sin las filas de esta corrida, antes y después: lo de los demás
//   usuarios no puede cambiar.
import { createHash, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { pino } from 'pino';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';

const TEST_DB = 'echronometer_test';

process.loadEnvFile('.env');
const config = loadConfig();
config.spaces = { ...config.spaces, key: '', secret: '' };
if (config.db.name !== TEST_DB) throw new Error(`Refusing to certify against ${config.db.name}`);
if (config.mail.enabled) throw new Error('Refusing to certify with real mail enabled');

const logger = pino({ level: 'silent' });
const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);

// El cartero de la certificación: no envía nada.
const outbox = [];
const mailer = {
  async sendVerificationCode() {
    return true;
  },
  async sendWelcome() {},
  async sendPasswordReset() {
    return true;
  },
  async sendSupport(recipient, message, requestNumber, language) {
    outbox.push({ kind: 'support', to: recipient.email, message, requestNumber, language });
    return true;
  },
};

const app = createApp({ logger, db, config, mailer });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const results = [];
async function call(method, path, body, token) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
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
const one = async (sql, values = []) => (await db.query(sql, values))[0][0];
const total = async (sql, values = []) => Number(Object.values(await one(sql, values))[0]);

const run = randomUUID().slice(0, 8);
const PASSWORD = 'Cert-Passw0rd';
const NEW_PASSWORD = 'Cert-Passw0rd-2';
const email = (label) => `cert-${run}-${label}@example.invalid`;
const device = (deviceId) => ({
  deviceId: `cert-${run}-${deviceId}`,
  platform: 'android',
  deviceBrand: 'Certify',
  deviceModel: 'Script',
  appVersion: '2.5.0+250',
  osVersion: '15',
});
const md5 = (value) => createHash('md5').update(value).digest('hex');

// Lo que crea esta corrida, para la huella y la limpieza.
const mine = { users: [], horses: [], workouts: [], streams: [] };

async function insertUser(label, { type = 'md5', maxDevices = null } = {}) {
  const id = randomUUID();
  const password = type === 'md5' ? md5(PASSWORD) : await bcrypt.hash(PASSWORD, 12);
  await db.query(
    `INSERT INTO user (id, firstName, lastName, email, password, password_type, phoneNumber, language, emailVerified, status,
                       emailGraceUntil)
     VALUES (?, 'Cert', ?, ?, ?, ?, '555', 'es', 1, 1, NOW() + INTERVAL 7 DAY)`,
    [id, label, email(label), password, type],
  );
  if (maxDevices) await db.query('INSERT INTO user_device_limit (idUser, maxDevices, notes) VALUES (?, ?, ?)', [id, maxDevices, `cert ${run}`]);
  mine.users.push(id);
  return id;
}
async function login(label, deviceLabel, password = PASSWORD) {
  return call('POST', '/auth/login', { email: email(label), password, ...device(deviceLabel) });
}

// La huella de una tabla sin las filas de esta corrida: cuántas son y un XOR de su CRC. Cualquier cambio en una fila de
// otro usuario la mueve.
const columnsCache = new Map();
async function fingerprint(table, exclude) {
  if (!columnsCache.has(table)) {
    const [rows] = await db.query(
      'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [TEST_DB, table],
    );
    columnsCache.set(table, rows.map((row) => `\`${row.name}\``).join(', '));
  }
  const [column, ids] = exclude;
  const row = await one(
    `SELECT COUNT(*) AS n, BIT_XOR(CRC32(JSON_ARRAY(${columnsCache.get(table)}))) AS crc
       FROM \`${table}\` WHERE IFNULL(${column}, '') NOT IN (?)`,
    [ids.length > 0 ? ids : ['']],
  );
  return `${row.n}/${row.crc}`;
}
// Cada tabla que toca el borrado, con la columna que la ata a esta corrida.
function exclusions() {
  return {
    user: ['id', mine.users],
    horse: ['id', mine.horses],
    workout: ['id', mine.workouts],
    workouttime: ['idWorkout', mine.workouts],
    workoutstream: ['id', mine.streams],
    workouttimestream: ['idWorkout', mine.streams],
    userhorse: ['idUser', mine.users],
    userhorseworkout: ['idUser', mine.users],
    sharehorse: ['idUser', mine.users],
    shareworkout: ['idUser', mine.users],
    workout_received: ['idUser', mine.users],
    accesslog: ['idUser', mine.users],
    usertoken: ['idUser', mine.users],
    galleryrating: ['idUser', mine.users],
    notification: ['idUser', mine.users],
    user_session: ['idUser', mine.users],
    user_device_limit: ['idUser', mine.users],
    user_device_block_log: ['idUser', mine.users],
    user_password_reset: ['idUser', mine.users],
    user_refresh_token: ['idUser', mine.users],
    email_verification_code: ['idUser', mine.users],
    password_resets: ['email', [email('delete')]],
  };
}
async function fingerprints() {
  const all = {};
  for (const [table, exclude] of Object.entries(exclusions())) all[table] = await fingerprint(table, exclude);
  return all;
}

let othersBefore;
let othersAfter;
try {
  // ---------- Cuentas ----------
  const idMain = await insertUser('main', { maxDevices: 2 });
  const idOther = await insertUser('other', { type: 'bcrypt' });
  const mainLogin = await login('main', 'a1');
  const mainSecond = await login('main', 'a2');
  record('0 Cuentas', 'login de la cuenta principal en dos teléfonos', '200', mainLogin, mainSecond.status === 200);
  const token = mainLogin.body.token;
  const otherLogin = await login('other', 'b1');
  const otherToken = otherLogin.body.token;

  // ---------- 3.1 y 3.2: perfil ----------
  const profile = record('3.1 GET /me', 'perfil', '200', await call('GET', '/me', undefined, token));
  check('3.1 GET /me', 'sin password, passwordType ni language', 'true',
    ['password', 'passwordType', 'password_type', 'language'].every((key) => !(key in profile.body)) && profile.body.id === idMain);
  record('3.1 GET /me', 'sin token', '401 UNAUTHORIZED', await call('GET', '/me'));

  await db.query("UPDATE user SET profileMedia = CAST('[{\"filename\":\"cert.jpg\"}]' AS JSON) WHERE id = ?", [idMain]);
  const patched = record('3.2 PATCH /me', 'nombre, teléfono vacío y quitar la foto', '200',
    await call('PATCH', '/me', { firstName: ' Certi ', phoneNumber: '', profileMedia: null }, token));
  const patchedRow = await one('SELECT firstName, lastName, phoneNumber, profileMedia, email FROM user WHERE id = ?', [idMain]);
  check('3.2 PATCH /me', 'en la base', `Certi|main||null|${email('main')}`,
    `${patchedRow.firstName}|${patchedRow.lastName}|${patchedRow.phoneNumber}|${patchedRow.profileMedia}|${patchedRow.email}`);
  check('3.2 PATCH /me', 'la respuesta trae el perfil nuevo', 'Certi', patched.body.firstName);
  record('3.2 PATCH /me', 'con email (solo lectura)', '400 VALIDATION_FAILED', await call('PATCH', '/me', { email: email('x') }, token));
  record('3.2 PATCH /me', 'foto con valor', '400 VALIDATION_FAILED', await call('PATCH', '/me', { profileMedia: [{ filename: 'x' }] }, token));
  record('3.2 PATCH /me', 'vacío', '400 VALIDATION_FAILED', await call('PATCH', '/me', {}, token));

  // ---------- 3.4: aparatos y accesos ----------
  const devices = record('3.4 devices', 'dos ranuras', '200', await call('GET', '/me/devices', undefined, token));
  check('3.4 devices', 'ranuras / marcada la actual', `2/cert-${run}-a1`,
    `${devices.body.devices.length}/${devices.body.devices.filter((d) => d.current).map((d) => d.deviceId).join(',')}`);
  await db.query(
    `INSERT INTO accesslog (id, idUser, deviceId, city, country, registerDate) VALUES
       (?, ?, ?, 'Cert City', 'Costa Rica', NOW()), (?, ?, ?, 'Old City', 'Costa Rica', NOW() - INTERVAL 40 DAY)`,
    [randomUUID(), idMain, `cert-${run}-a1`, randomUUID(), idMain, `cert-${run}-a1`],
  );
  const logins = record('3.4 logins', 'accesos', '200', await call('GET', '/me/logins', undefined, token));
  check('3.4 logins', 'solo los de los últimos 30 días', 'Cert City', logins.body.logins.map((l) => l.city).join(','));

  // ---------- 3.5: preferencias ----------
  const defaults = record('3.5 preferencias', 'GET sin nada guardado', '200', await call('GET', '/me/preferences', undefined, token));
  check('3.5 preferencias', '12 claves por defecto y sin marca', '12/Dirt/4278190080/true/null',
    `${Object.keys(defaults.body.chronometer).length}/${defaults.body.chronometer.workoutSurface}/${defaults.body.chronometer.workoutColor}/${defaults.body.chronometer.useVolumeButtons}/${defaults.body.updatedAt}`);
  const chronometer = { ...defaults.body.chronometer, workoutSurface: 'Turf', lapFontColor: 4294198070, isSaveOnStop: true };
  const now = Date.now();
  const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
  await db.query("UPDATE user SET preferences = CAST('{\"other\": 1}' AS JSON) WHERE id = ?", [idMain]);
  const saved = record('3.5 preferencias', 'PUT', '200', await call('PUT', '/me/preferences', { chronometer, updatedAt: at(0) }, token));
  check('3.5 preferencias', 'aplicado', 'true', saved.body.applied);
  const stored = await one(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(preferences, '$.chronometer.workoutSurface')) AS surface,
            JSON_EXTRACT(preferences, '$.chronometer.lapFontColor') AS lap,
            JSON_UNQUOTE(JSON_EXTRACT(preferences, '$.chronometerUpdatedAt')) AS at, JSON_EXTRACT(preferences, '$.other') AS other
       FROM user WHERE id = ?`,
    [idMain],
  );
  check('3.5 preferencias', 'en la base, y la otra clave se conserva', `Turf/4294198070/${at(0)}/1`, `${stored.surface}/${stored.lap}/${stored.at}/${stored.other}`);
  const older = record('3.5 preferencias', 'PUT más viejo', '200',
    await call('PUT', '/me/preferences', { chronometer: defaults.body.chronometer, updatedAt: at(-10) }, token));
  check('3.5 preferencias', 'el más viejo no pisa: devuelve lo guardado', `false/Turf/${at(0)}`,
    `${older.body.applied}/${older.body.chronometer.workoutSurface}/${older.body.updatedAt}`);
  const fromOther = record('3.5 preferencias', 'GET desde el segundo teléfono', '200',
    await call('GET', '/me/preferences', undefined, mainSecond.body.token));
  check('3.5 preferencias', 'el segundo teléfono ve lo mismo', 'Turf', fromOther.body.chronometer.workoutSurface);
  record('3.5 preferencias', 'incompleto', '400 VALIDATION_FAILED',
    await call('PUT', '/me/preferences', { chronometer: { workoutSurface: 'Dirt' }, updatedAt: at(1) }, token));
  record('3.5 preferencias', 'marca de más de un día en el futuro', '400 VALIDATION_FAILED',
    await call('PUT', '/me/preferences', { chronometer, updatedAt: at(25 * 60) }, token));

  // ---------- 3.6: soporte ----------
  const support = record('3.6 soporte', 'mensaje', '200', await call('POST', '/me/support', { message: 'Certification support message' }, token));
  check('3.6 soporte', 'al usuario, en su idioma, con el número', `${email('main')}/es/${support.body.requestNumber}`,
    `${outbox[0]?.to}/${outbox[0]?.language}/${outbox[0]?.requestNumber}`);
  record('3.6 soporte', 'corto', '400 VALIDATION_FAILED', await call('POST', '/me/support', { message: 'short' }, token));
  record('3.6 soporte', 'con idUser de otro', '400 VALIDATION_FAILED',
    await call('POST', '/me/support', { message: 'Certification support message', idUser: idOther }, token));
  for (let count = 2; count <= 5; count += 1) await call('POST', '/me/support', { message: 'Certification support message' }, token);
  record('3.6 soporte', 'el sexto en la hora', '429 TOO_MANY_ATTEMPTS',
    await call('POST', '/me/support', { message: 'Certification support message' }, token));

  // ---------- 3.7: foto ----------
  record('3.7 foto', 'pedir subida sin almacenamiento', '503 STORAGE_UNAVAILABLE',
    await call('POST', '/files/uploads', { purpose: 'avatar', contentType: 'image/jpeg', size: 1000 }, token));
  record('3.7 foto', 'tipo no admitido', '400 VALIDATION_FAILED',
    await call('POST', '/files/uploads', { purpose: 'avatar', contentType: 'image/heic', size: 1000 }, token));
  record('3.7 foto', 'ticket falso', '400 VALIDATION_FAILED', await call('POST', '/files/uploads/complete', { ticket: 'x.y' }, token));

  // ---------- 3.3: clave ----------
  record('3.3 clave', 'actual mala', '401 INVALID_CREDENTIALS',
    await call('POST', '/me/password', { currentPassword: 'wrong-pass', newPassword: NEW_PASSWORD }, token));
  record('3.3 clave', 'nueva corta', '400 VALIDATION_FAILED', await call('POST', '/me/password', { currentPassword: PASSWORD, newPassword: '12345' }, token));
  await db.query('INSERT INTO user_password_reset (idUser, tempHash, expiresAt) VALUES (?, ?, NOW() + INTERVAL 1 DAY)', [idMain, 'cert']);
  record('3.3 clave', 'cambio con la md5', '200', await call('POST', '/me/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, token));
  const pass = await one('SELECT password, password_type AS type FROM user WHERE id = ?', [idMain]);
  check('3.3 clave', 'queda en bcrypt $2b$12$ y el API 1 la acepta', 'bcrypt/true/true',
    `${pass.type}/${pass.password.startsWith('$2b$12$')}/${await bcrypt.compare(NEW_PASSWORD, pass.password)}`);
  check('3.3 clave', 'la temporal se borró', '0', await total('SELECT COUNT(*) FROM user_password_reset WHERE idUser = ?', [idMain]));
  record('3.3 clave', 'renovar en el otro teléfono', '401 INVALID_REFRESH_TOKEN',
    await call('POST', '/auth/refresh', { refreshToken: mainSecond.body.refreshToken, platform: 'android', appVersion: '2.5.0+250' }));
  record('3.3 clave', 'renovar en este teléfono', '200', await call('POST', '/auth/refresh', { refreshToken: mainLogin.body.refreshToken, platform: 'android', appVersion: '2.5.0+250' }));
  record('3.3 clave', 'entrar con la nueva', '200', await login('main', 'a1', NEW_PASSWORD));
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await call('POST', '/me/password', { currentPassword: 'wrong-pass', newPassword: PASSWORD }, otherToken);
  }
  record('3.3 clave', 'quinta mala (bcrypt)', '401 INVALID_CREDENTIALS',
    await call('POST', '/me/password', { currentPassword: 'wrong-pass', newPassword: PASSWORD }, otherToken));
  record('3.3 clave', 'sexta, aunque sea buena', '429 TOO_MANY_ATTEMPTS',
    await call('POST', '/me/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, otherToken));
  record('3.8 borrar', 'el freno es compartido con borrar la cuenta', '429 TOO_MANY_ATTEMPTS',
    await call('DELETE', '/me', { currentPassword: PASSWORD }, otherToken));

  // ---------- 3.8: borrar la cuenta ----------
  const idDelete = await insertUser('delete');
  const idPartner = await insertUser('partner');
  const deleteLogin = await login('delete', 'd1');
  const deleteToken = deleteLogin.body.token;
  const horse = async (createdBy, updatedBy = createdBy) => {
    const id = randomUUID();
    await db.query("INSERT INTO horse (id, name, status, registerDate, createdBy, updatedBy) VALUES (?, ?, 1, NOW(), ?, ?)", [
      id, `Cert ${run}`, createdBy, updatedBy,
    ]);
    mine.horses.push(id);
    return id;
  };
  const workout = async (idHorse, createdBy, laps = 2, updatedBy = createdBy) => {
    const id = randomUUID();
    await db.query(
      "INSERT INTO workout (id, idHorse, date, status, registerDate, createdBy, updatedBy) VALUES (?, ?, NOW(), 1, NOW(), ?, ?)",
      [id, idHorse, createdBy, updatedBy],
    );
    for (let lap = 1; lap <= laps; lap += 1) {
      await db.query("INSERT INTO workouttime (id, idWorkout, lap, time, total) VALUES (?, ?, ?, '12.0', '12.0')", [randomUUID(), id, String(lap)]);
    }
    mine.workouts.push(id);
    return id;
  };
  const link = async (table, values) => {
    const columns = Object.keys(values);
    await db.query(`INSERT INTO ${table} (id, ${columns.join(', ')}, registerDate) VALUES (?, ${columns.map(() => '?').join(', ')}, NOW())`, [
      randomUUID(),
      ...Object.values(values),
    ]);
  };

  // Lo suyo: un caballo solo suyo con un trabajo solo suyo, compartidos con nadie más.
  const ownHorse = await horse(idDelete);
  const ownWorkout = await workout(ownHorse, idDelete, 3);
  await link('userhorse', { idUser: idDelete, idHorse: ownHorse, createdBy: idDelete });
  await link('userhorseworkout', { idUser: idDelete, idHorse: ownHorse, idWorkout: ownWorkout });
  await link('sharehorse', { idUser: idDelete, idHorse: ownHorse, idUserShared: idPartner });
  await link('shareworkout', { idUser: idDelete, idWorkout: ownWorkout, idUserShared: idPartner });
  // Un caballo que creó y que el compañero también tiene, con un trabajo suyo que el compañero ve.
  const sharedHorse = await horse(idDelete);
  const seenWorkout = await workout(sharedHorse, idDelete, 2);
  await link('userhorse', { idUser: idDelete, idHorse: sharedHorse, createdBy: idDelete });
  await link('userhorse', { idUser: idPartner, idHorse: sharedHorse, createdBy: idDelete });
  await link('userhorseworkout', { idUser: idDelete, idHorse: sharedHorse, idWorkout: seenWorkout });
  await link('userhorseworkout', { idUser: idPartner, idHorse: sharedHorse, idWorkout: seenWorkout });
  // Un caballo del compañero que él editó, con un trabajo del compañero que él también editó.
  const partnerHorse = await horse(idPartner, idDelete);
  const partnerWorkout = await workout(partnerHorse, idPartner, 1, idDelete);
  await link('userhorse', { idUser: idDelete, idHorse: partnerHorse, createdBy: idPartner });
  await link('userhorse', { idUser: idPartner, idHorse: partnerHorse, createdBy: idPartner });
  await link('userhorseworkout', { idUser: idPartner, idHorse: partnerHorse, idWorkout: partnerWorkout });
  // Las listas `idUserShared` del compañero que lo nombran (decisión 3, Luis 8-Dic): con otro id, solo él, y un id que solo
  // contiene el suyo como pedazo, que no se toca.
  const trap = `x${idDelete}`;
  await link('sharehorse', { idUser: idPartner, idHorse: partnerHorse, idUserShared: `${idPartner},${idDelete}` });
  await link('sharehorse', { idUser: idPartner, idHorse: partnerHorse, idUserShared: trap });
  await link('shareworkout', { idUser: idPartner, idWorkout: partnerWorkout, idUserShared: idDelete });
  // 4.7b: lo que recibió por enlace (el trabajo del compañero) y lo que el compañero recibió de él (su trabajo propio).
  const shareOf = async (idUser, idWorkout) => (await one('SELECT id FROM shareworkout WHERE idUser = ? AND idWorkout = ?', [idUser, idWorkout])).id;
  await db.query('INSERT INTO workout_received (idUser, idShare, idWorkout) VALUES (?, ?, ?), (?, ?, ?)', [
    idDelete, await shareOf(idPartner, partnerWorkout), partnerWorkout,
    idPartner, await shareOf(idDelete, ownWorkout), ownWorkout,
  ]);
  // Un cronómetro en vivo suyo.
  const stream = randomUUID();
  await db.query("INSERT INTO workoutstream (id, idHorse, createdBy, updatedBy, status, registerDate) VALUES (?, ?, ?, ?, 1, NOW())", [
    stream, ownHorse, idDelete, idDelete,
  ]);
  await db.query("INSERT INTO workouttimestream (id, idWorkout, lap, time, total) VALUES (?, ?, '1', '12.0', '12.0')", [randomUUID(), stream]);
  mine.streams.push(stream);
  // Lo de la cuenta.
  await db.query("INSERT INTO accesslog (id, idUser, deviceId, city, registerDate) VALUES (?, ?, ?, 'Cert', NOW())", [randomUUID(), idDelete, `cert-${run}-d1`]);
  await db.query("INSERT INTO usertoken (id, idUser, token, tokenType, lastAccessDate) VALUES (?, ?, 'cert-token', 'fcm', NOW())", [randomUUID(), idDelete]);
  await db.query("INSERT INTO galleryrating (photo, idUser, votes) VALUES ('cert', ?, 1)", [idDelete]);
  await db.query("INSERT INTO notification (idUser, title, body, registerDate, status) VALUES (?, 'Cert', 'Cert', NOW(), 1)", [idDelete]);
  await db.query("INSERT INTO user_device_limit (idUser, maxDevices, notes) VALUES (?, 1, 'cert')", [idDelete]);
  await db.query(
    "INSERT INTO user_device_block_log (idUser, deviceId, activeSlots, maxAllowed, mode) VALUES (?, 'cert-x', 1, 1, 'enforce')",
    [idDelete],
  );
  await db.query("INSERT INTO user_password_reset (idUser, tempHash, expiresAt) VALUES (?, 'cert', NOW() + INTERVAL 1 DAY)", [idDelete]);
  await db.query(
    `INSERT INTO email_verification_code (idUser, codeHash, expiresAt, attempts, sentCount, sentDay, lastSentAt)
     VALUES (?, REPEAT('0', 64), NOW() + INTERVAL 15 MINUTE, 0, 1, CURDATE(), NOW())`,
    [idDelete],
  );
  await db.query("INSERT INTO password_resets (email, token, expires_at) VALUES (?, 'cert', NOW() + INTERVAL 1 DAY)", [email('delete')]);

  // Lo que debe quedar en cero tras el borrado, y lo que debe sobrevivir.
  const gone = async () => ({
    user: await total('SELECT COUNT(*) FROM user WHERE id = ?', [idDelete]),
    ownHorse: await total('SELECT COUNT(*) FROM horse WHERE id = ?', [ownHorse]),
    ownWorkout: await total('SELECT COUNT(*) FROM workout WHERE id = ?', [ownWorkout]),
    ownLaps: await total('SELECT COUNT(*) FROM workouttime WHERE idWorkout = ?', [ownWorkout]),
    stream: await total('SELECT COUNT(*) FROM workoutstream WHERE createdBy = ?', [idDelete]),
    streamLaps: await total('SELECT COUNT(*) FROM workouttimestream WHERE idWorkout = ?', [stream]),
    ...Object.fromEntries(
      await Promise.all(
        [
          'userhorse', 'userhorseworkout', 'sharehorse', 'shareworkout', 'accesslog', 'usertoken', 'galleryrating', 'notification',
          'workout_received', 'user_session', 'user_device_limit', 'user_device_block_log', 'user_password_reset', 'user_refresh_token',
          'email_verification_code',
        ].map(async (table) => [table, await total(`SELECT COUNT(*) FROM ${table} WHERE idUser = ?`, [idDelete])]),
      ),
    ),
    password_resets: await total('SELECT COUNT(*) FROM password_resets WHERE email = ?', [email('delete')]),
    // Lo que el compañero recibió por un enlace suyo: el enlace se va con él.
    partnerReceived: await total('SELECT COUNT(*) FROM workout_received WHERE idUser = ? AND idWorkout = ?', [idPartner, ownWorkout]),
  });
  const beforeDelete = await gone();
  const ownRows = Object.values(beforeDelete).reduce((sum, count) => sum + count, 0);
  check('3.8 borrar', `preparado: hay filas suyas en las ${Object.keys(beforeDelete).length} comprobaciones (${ownRows} filas)`,
    Object.keys(beforeDelete).length, Object.values(beforeDelete).filter((count) => count > 0).length);

  othersBefore = await fingerprints();
  record('3.8 borrar', 'clave mala', '401 INVALID_CREDENTIALS', await call('DELETE', '/me', { currentPassword: 'wrong-pass' }, deleteToken));
  record('3.8 borrar', 'sin clave', '400 VALIDATION_FAILED', await call('DELETE', '/me', {}, deleteToken));
  check('3.8 borrar', 'con la clave mala no se borró nada', JSON.stringify(beforeDelete), JSON.stringify(await gone()));
  const deleted = record('3.8 borrar', 'clave buena', '200', await call('DELETE', '/me', { currentPassword: PASSWORD }, deleteToken));
  check('3.8 borrar', 'respuesta', '{"deleted":true}', JSON.stringify(deleted.body));
  const afterDelete = await gone();
  check('3.8 borrar', 'todo lo suyo quedó en cero', '0', Object.values(afterDelete).reduce((sum, count) => sum + count, 0));

  const survivor = await one('SELECT createdBy, updatedBy FROM horse WHERE id = ?', [sharedHorse]);
  check('3.8 borrar', 'el caballo compartido se queda y pasa al compañero', `${idPartner}/${idPartner}`, `${survivor?.createdBy}/${survivor?.updatedBy}`);
  const edited = await one('SELECT createdBy, updatedBy FROM horse WHERE id = ?', [partnerHorse]);
  check('3.8 borrar', 'el caballo del compañero que él editó: updatedBy al creador', `${idPartner}/${idPartner}`, `${edited?.createdBy}/${edited?.updatedBy}`);
  const seen = await one('SELECT createdBy, (SELECT COUNT(*) FROM workouttime WHERE idWorkout = ?) AS laps FROM workout WHERE id = ?', [seenWorkout, seenWorkout]);
  check('3.8 borrar', 'el trabajo que ve el compañero se queda, con sus tiempos', `${idDelete}/2`, `${seen?.createdBy}/${seen?.laps}`);
  check('3.8 borrar', 'el compañero conserva su lista y sus caballos', '2/2',
    `${await total('SELECT COUNT(*) FROM userhorseworkout WHERE idUser = ?', [idPartner])}/${await total('SELECT COUNT(*) FROM userhorse WHERE idUser = ?', [idPartner])}`);
  check('3.8 borrar', 'el trabajo del compañero se queda', '1', await total('SELECT COUNT(*) FROM workout WHERE id = ?', [partnerWorkout]));
  const horseLists = await db.query('SELECT idUserShared FROM sharehorse WHERE idUser = ? AND idHorse = ? ORDER BY idUserShared', [idPartner, partnerHorse]);
  check('3.8 borrar', 'idUserShared de caballos: sale su id y queda el otro; el pedazo no se toca', [idPartner, trap].sort().join(' | '),
    horseLists[0].map((row) => row.idUserShared).sort().join(' | '));
  const workoutList = await one('SELECT idUserShared FROM shareworkout WHERE idUser = ? AND idWorkout = ?', [idPartner, partnerWorkout]);
  check('3.8 borrar', 'idUserShared de trabajos: solo él, queda NULL', 'null', String(workoutList?.idUserShared ?? null));
  check('3.8 borrar', 'ninguna lista de la base lo nombra', '0',
    (await total('SELECT COUNT(*) FROM sharehorse WHERE FIND_IN_SET(?, idUserShared) > 0', [idDelete]))
    + (await total('SELECT COUNT(*) FROM shareworkout WHERE FIND_IN_SET(?, idUserShared) > 0', [idDelete])));
  record('3.8 borrar', 'el token del borrado ya no sirve, y dice por qué', '401 ACCOUNT_DELETED', await call('GET', '/me', undefined, deleteToken));
  const renew = (refreshToken) => call('POST', '/auth/refresh', { refreshToken, platform: 'android', appVersion: '2.5.0+250' });
  record('3.8 borrar', 'su sesión abierta: la cuenta se borró', '401 ACCOUNT_DELETED', await renew(deleteLogin.body.refreshToken));
  record('3.8 borrar', 'una sesión inventada no recibe esa respuesta', '401 INVALID_REFRESH_TOKEN', await renew('x'.repeat(43)));
  check('3.8 borrar', 'una marca por sesión abierta', '1', await total("SELECT COUNT(*) FROM sync_tombstone WHERE idUser = ? AND entity = 'account'", [idDelete]));
  record('3.8 borrar', 'entrar con la cuenta borrada', '401 INVALID_CREDENTIALS', await login('delete', 'd1'));

  othersAfter = await fingerprints();
  for (const table of Object.keys(othersBefore)) {
    check('3.8 otros usuarios', `${table}: filas/huella sin cambios`, othersBefore[table], othersAfter[table]);
  }

  // Ningún correo salió hacia una dirección real.
  check('General', 'correos «enviados» fuera de example.invalid', '0', outbox.filter((mail) => !mail.to.endsWith('@example.invalid')).length);
} finally {
  // Limpieza: lo de esta corrida. Primero lo que no cuelga de `user` en cascada, luego las cuentas.
  const ids = (list) => (list.length > 0 ? list : ['']);
  await db.query('DELETE FROM workouttimestream WHERE idWorkout IN (?)', [ids(mine.streams)]);
  await db.query('DELETE FROM workoutstream WHERE id IN (?)', [ids(mine.streams)]);
  await db.query('DELETE FROM workout_received WHERE idWorkout IN (?) OR idUser IN (?)', [ids(mine.workouts), ids(mine.users)]);
  await db.query('DELETE FROM shareworkout WHERE idWorkout IN (?)', [ids(mine.workouts)]);
  await db.query('DELETE FROM userhorseworkout WHERE idWorkout IN (?)', [ids(mine.workouts)]);
  await db.query('DELETE FROM workouttime WHERE idWorkout IN (?)', [ids(mine.workouts)]);
  await db.query('DELETE FROM workout WHERE id IN (?)', [ids(mine.workouts)]);
  await db.query('DELETE FROM sharehorse WHERE idHorse IN (?)', [ids(mine.horses)]);
  await db.query('DELETE FROM userhorse WHERE idHorse IN (?)', [ids(mine.horses)]);
  await db.query('DELETE FROM horse WHERE id IN (?)', [ids(mine.horses)]);
  await db.query('DELETE FROM password_resets WHERE email LIKE ?', [`cert-${run}-%@example.invalid`]);
  await db.query("DELETE FROM user WHERE email LIKE ? AND email LIKE '%@example.invalid'", [`cert-${run}-%`]);
  const left = await total("SELECT COUNT(*) FROM user WHERE email LIKE 'cert-%@example.invalid'");
  const leftHorses = await total('SELECT COUNT(*) FROM horse WHERE id IN (?)', [ids(mine.horses)]);
  console.log(`Limpieza: cuentas cert-* que quedan: ${left}; caballos de la corrida que quedan: ${leftHorses}.`);
  if (othersBefore) {
    const cleaned = await fingerprints();
    const changed = Object.keys(othersBefore).filter((table) => cleaned[table] !== othersBefore[table]);
    console.log(`Tras limpiar, tablas cuya huella de otros cambió: ${changed.length === 0 ? 'ninguna' : changed.join(', ')}.`);
  }
  server.close();
  await db.end();
}

const failed = results.filter((result) => !result.ok);
console.log('| Sección | Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|---|');
for (const result of results) {
  console.log(`| ${result.section} | ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
}
console.log(`\n${results.length - failed.length}/${results.length} casos correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
