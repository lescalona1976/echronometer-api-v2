// Certificación del tramo de archivos (360 de archivos, 9-Dic; 04-TRABAJOS 4.6) contra echronometer_test y el bucket real.
//
// Uso:  npm run build && node scripts/certify-files.mjs
//
// - Escribe en Spaces: solo con el sí de Luis, y solo bajo `app/qa-v2/` (se niega con otro prefijo). Cada objeto que sube lo
//   anota y lo borra al final con un cliente propio, que también se niega a tocar algo fuera de `app/qa-v2/`.
// - Levanta el API compilado (dist/) en un puerto libre, contra la base del .env, y lo llama por HTTP, como certify-workouts.mjs.
//   Crea sus cuentas (`cert-…@example.invalid`), un caballo y un trabajo, y lo borra todo al final.
// - Prueba lo que las pruebas unitarias no pueden: el enlace firmado de verdad, el HEAD, la publicación, la URL que lee la 2.3.1,
//   la fila bloqueada y la versión en la base, y que lo de los demás no cambia.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { pino } from 'pino';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';

const TEST_DB = 'echronometer_test';
const QA_PREFIX = 'app/qa-v2/';
process.loadEnvFile('.env');
const config = loadConfig();
if (config.db.name !== TEST_DB) throw new Error(`Refusing to certify against ${config.db.name}`);
if (config.mail.enabled || config.push.enabled) throw new Error('Refusing to certify with real mail or push enabled');
if (!config.files.uploadPrefix.startsWith(QA_PREFIX)) throw new Error(`Refusing to upload outside ${QA_PREFIX}`);
if (!config.spaces.key || !config.spaces.secret) throw new Error('No Spaces key in .env');
if (config.spaces.deleteEnabled) throw new Error('Refusing to certify with SPACES_DELETE_ENABLED=true');

const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);
const one = async (sql, values = []) => (await db.query(sql, values))[0][0];
const total = async (sql, values = []) => Number(Object.values(await one(sql, values))[0]);

// El cliente de la limpieza: solo borra bajo app/qa-v2/.
const s3 = new S3Client({
  endpoint: config.spaces.endpoint,
  region: 'us-east-1',
  credentials: { accessKeyId: config.spaces.key, secretAccessKey: config.spaces.secret },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
const uploaded = new Set();
async function exists(key) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: config.spaces.bucket, Key: key }));
    return true;
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 404) return false;
    throw error;
  }
}

const mailer = { async sendVerificationCode() { return true; }, async sendWelcome() {}, async sendPasswordReset() { return true; }, async sendSupport() { return true; } };
const push = { async send(tokens) { return { sent: tokens.length, failed: 0 }; } };
const app = createApp({ logger: pino({ level: 'silent' }), db, config, mailer, push });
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
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}
function record(section, name, expected, got) {
  const code = got.body?.error?.code;
  const shown = code ? `${got.status} ${code}` : String(got.status);
  results.push({ section, name, expected, got: shown, ok: shown === expected });
  return got;
}
function check(section, name, expected, actual) {
  results.push({ section, name, expected: String(expected), got: String(actual), ok: String(actual) === String(expected) });
}

const run = randomUUID().slice(0, 8);
const PASSWORD = 'Cert-Passw0rd';
const email = (label) => `cert-${run}-${label}@example.invalid`;
const md5 = (value) => createHash('md5').update(value).digest('hex');
const mine = { users: [], horses: [], workouts: [] };

async function signedIn(label) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO user (id, firstName, lastName, email, password, password_type, phoneNumber, language, emailVerified, status, emailGraceUntil)
     VALUES (?, ?, 'Cert', ?, ?, 'md5', '555', 'es', 1, 1, NOW() + INTERVAL 7 DAY)`,
    [id, label, email(label), md5(PASSWORD)],
  );
  mine.users.push(id);
  const login = await call('POST', '/auth/login', {
    email: email(label), password: PASSWORD, deviceId: `cert-${run}-${label}`, platform: 'android', deviceBrand: 'Certify',
    deviceModel: 'Script', appVersion: '2.5.0+250', osVersion: '15',
  });
  if (login.status !== 200) throw new Error(`Login failed for ${label}: ${login.status}`);
  return { id, token: login.body.token };
}
async function grant(idUser, idHorse, accessType) {
  await db.query(
    `INSERT INTO userhorse (id, idUser, idHorse, accessType, isNew, isFavorite, createdBy, registerDate, firstAccessAt)
     VALUES (?, ?, ?, ?, 0, 0, ?, NOW() - INTERVAL 30 DAY, NOW() - INTERVAL 30 DAY)`,
    [randomUUID(), idUser, idHorse, accessType, idUser],
  );
}

// Pide permiso, sube los bytes al enlace firmado como lo hará el teléfono, y devuelve el permiso.
async function permitAndPut(token, request, bytes = randomBytes(2048)) {
  const permit = await call('POST', '/files/uploads', { size: bytes.length, ...request }, token);
  if (permit.status !== 201) return { permit };
  uploaded.add(permit.body.key);
  const put = await fetch(permit.body.upload.url, { method: 'PUT', headers: permit.body.upload.headers, body: bytes });
  return { permit, put, bytes };
}
const anonymous = async (url) => fetch(url, { method: 'GET' });
const mediaOf = async (table, id) => {
  const row = await one(`SELECT media, version FROM ${table} WHERE id = ?`, [id]);
  const media = typeof row.media === 'string' ? JSON.parse(row.media) : row.media;
  return { media: Array.isArray(media) ? media : [], version: Number(row.version) };
};

// Huellas de las tablas que toca, sin las filas de esta corrida.
async function fingerprint(table, column, ids) {
  const [cols] = await db.query('SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [TEST_DB, table]);
  const list = cols.map((row) => `\`${row.name}\``).join(', ');
  const where = ids.length > 0 ? `WHERE ${column} NOT IN (?)` : '';
  const row = await one(`SELECT COUNT(*) AS n, BIT_XOR(CRC32(JSON_ARRAY(${list}))) AS crc FROM \`${table}\` ${where}`, ids.length > 0 ? [ids] : []);
  return `${row.n}/${row.crc}`;
}
const fingerprints = async () => ({
  user: await fingerprint('user', 'id', mine.users),
  horse: await fingerprint('horse', 'id', mine.horses),
  workout: await fingerprint('workout', 'id', mine.workouts),
});

// Fila por fila de `user` (sin las de esta corrida), para decir cuál cambió y en qué columnas si la huella no cuadra.
async function userRows() {
  const [cols] = await db.query("SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'user' ORDER BY ORDINAL_POSITION", [TEST_DB]);
  const names = cols.map((row) => row.name);
  const [rows] = await db.query(`SELECT id, ${names.map((name) => `CRC32(JSON_ARRAY(\`${name}\`)) AS \`${name}\``).join(', ')} FROM user`);
  return new Map(rows.filter((row) => !mine.users.includes(row.id)).map((row) => [row.id, row]));
}

let othersBefore;
let usersBefore;
try {
  othersBefore = await fingerprints();
  usersBefore = await userRows();
  const O = await signedIn('owner'), T = await signedIn('trainer'), G = await signedIn('guest');

  // 1. El avatar: el enlace firmado de verdad, privado hasta confirmar, público después, y la clave en profileMedia.
  {
    const { permit, put, bytes } = await permitAndPut(O.token, { purpose: 'avatar', contentType: 'image/jpeg' });
    record('1 avatar', 'pedir permiso', '201', permit);
    check('1 avatar', 'la clave va bajo app/qa-v2/<carpeta>/avatar/', true, /^app\/qa-v2\/[0-9a-f]{24}\/avatar\/[0-9a-f-]{36}\.jpg$/.test(permit.body.key));
    check('1 avatar', 'Spaces acepta la subida al enlace firmado', 200, put.status);
    const url = `${config.spaces.publicOrigin}/${permit.body.key}`;
    check('1 avatar', 'antes de confirmar, nadie lo ve (403)', 403, (await anonymous(url)).status);
    record('1 avatar', 'confirmar', '200', await call('POST', '/files/uploads/complete', { ticket: permit.body.ticket }, O.token));
    const seen = await anonymous(url);
    check('1 avatar', 'después, la URL pública responde 200', 200, seen.status);
    check('1 avatar', 'y trae los mismos bytes', true, Buffer.from(await seen.arrayBuffer()).equals(bytes));
    const row = await one('SELECT profileMedia FROM user WHERE id = ?', [O.id]);
    const media = typeof row.profileMedia === 'string' ? JSON.parse(row.profileMedia) : row.profileMedia;
    check('1 avatar', 'profileMedia guarda la clave en filename (formato 2.3.1)', permit.body.key, media?.[0]?.filename);
  }

  // 2. Lo que se rechaza antes de firmar.
  record('2 rechazos', 'HEIC', '400 VALIDATION_FAILED', await call('POST', '/files/uploads', { purpose: 'avatar', contentType: 'image/heic', size: 10 }, O.token));
  record('2 rechazos', 'avatar de más de 10 MB', '400 VALIDATION_FAILED', await call('POST', '/files/uploads', { purpose: 'avatar', contentType: 'image/jpeg', size: 10 * 1024 * 1024 + 1 }, O.token));
  record('2 rechazos', 'foto del caballo sin idHorse', '400 VALIDATION_FAILED', await call('POST', '/files/uploads', { purpose: 'horse', contentType: 'image/jpeg', size: 10 }, O.token));
  record('2 rechazos', 'sin sesión', '401 UNAUTHORIZED', await call('POST', '/files/uploads', { purpose: 'avatar', contentType: 'image/jpeg', size: 10 }));

  // 3. La foto del caballo.
  const H = randomUUID();
  mine.horses.push(H);
  record('3 caballo', 'el Owner crea el caballo', '201', await call('PUT', `/horses/${H}`, { baseVersion: 0, name: `Cert ${run}`, gender: 'colt' }, O.token));
  await grant(T.id, H, 'Trainer');
  await grant(G.id, H, 'Guest');
  {
    const before = await mediaOf('horse', H);
    const { permit, put } = await permitAndPut(O.token, { purpose: 'horse', contentType: 'image/jpeg', idHorse: H });
    record('3 caballo', 'el Owner pide permiso', '201', permit);
    check('3 caballo', 'la clave va en la carpeta horse', true, permit.body.key.includes('/horse/'));
    check('3 caballo', 'Spaces acepta la subida', 200, put.status);
    const done = record('3 caballo', 'confirmar', '200', await call('POST', '/files/uploads/complete', { ticket: permit.body.ticket }, O.token));
    const after = await mediaOf('horse', H);
    check('3 caballo', 'horse.media: una foto con la clave en filename', permit.body.key, after.media.length === 1 ? after.media[0].filename : '');
    check('3 caballo', 'la versión sube una', before.version + 1, after.version);
    check('3 caballo', 'la respuesta trae la foto', permit.body.key, done.body.horse?.media?.[0]?.filename);
    record('3 caballo', 'confirmar otra vez', '200', await call('POST', '/files/uploads/complete', { ticket: permit.body.ticket }, O.token));
    check('3 caballo', 'confirmar otra vez no escribe', after.version, (await mediaOf('horse', H)).version);
    check('3 caballo', 'la 2.3.1 la ve: su URL armada responde 200', 200, (await anonymous(`https://${config.spaces.bucket}.${new URL(config.spaces.endpoint).host}/${permit.body.key}`)).status);
    record('3 caballo', 'el Trainer también puede', '201', (await permitAndPut(T.token, { purpose: 'horse', contentType: 'image/png', idHorse: H })).permit);
    record('3 caballo', 'el Guest no', '403 FORBIDDEN', (await permitAndPut(G.token, { purpose: 'horse', contentType: 'image/jpeg', idHorse: H })).permit);
    record('3 caballo', 'quitar la foto', '200', await call('DELETE', `/horses/${H}/photo`, undefined, O.token));
    check('3 caballo', 'horse.media queda vacía', 0, (await mediaOf('horse', H)).media.length);
    check('3 caballo', 'el objeto sigue en el bucket (borrado apagado)', true, await exists(permit.body.key));
  }

  // 4. Los archivos del trabajo.
  const W = randomUUID();
  mine.workouts.push(W);
  const date = (await one("SELECT DATE_FORMAT(NOW(), '%Y-%m-%dT%H:%i:%s') AS d")).d;
  record('4 trabajo', 'el Trainer crea el trabajo', '201', await call('PUT', `/workouts/${W}`, { baseVersion: 0, idHorse: H, date, utcOffset: -300, distance: '04 Furlongs', laps: [12.5, 25.1] }, T.token));
  {
    const before = await mediaOf('workout', W);
    const photo = await permitAndPut(T.token, { purpose: 'workout', contentType: 'image/jpeg', idWorkout: W });
    record('4 trabajo', 'foto: pedir permiso', '201', photo.permit);
    check('4 trabajo', 'Spaces acepta la foto', 200, photo.put.status);
    record('4 trabajo', 'foto: confirmar', '200', await call('POST', '/files/uploads/complete', { ticket: photo.permit.body.ticket }, T.token));
    const voice = await permitAndPut(T.token, { purpose: 'workout', contentType: 'audio/mp4', idWorkout: W });
    check('4 trabajo', 'la nota de voz va en .m4a', true, voice.permit.body.key.endsWith('.m4a'));
    record('4 trabajo', 'nota de voz: confirmar durante', '200', await call('POST', '/files/uploads/complete', { ticket: voice.permit.body.ticket, moment: 'during' }, T.token));
    const after = await mediaOf('workout', W);
    const [first, second] = after.media;
    check('4 trabajo', 'workout.media tiene los dos', 2, after.media.length);
    check('4 trabajo', 'la versión sube una por archivo', before.version + 2, after.version);
    check('4 trabajo', 'filename lleva la URL completa', `${config.spaces.publicOrigin}/${photo.permit.body.key}`, first?.filename);
    check('4 trabajo', 'y key, la clave', photo.permit.body.key, first?.key);
    check('4 trabajo', 'foto: visibility public, audience team', 'public/team', `${first?.visibility}/${first?.audience}`);
    check('4 trabajo', 'voz durante: visibility team, moment during', 'team/during', `${second?.visibility}/${second?.moment}`);
    check('4 trabajo', 'la 2.3.1 abre la foto por su filename (200)', 200, (await anonymous(first.filename)).status);
    // El margen de /sync/changes es de 2 segundos (certify-workouts.mjs).
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const synced = await call('GET', '/sync/changes?limit=200', undefined, O.token);
    const change = synced.body.changes?.find((item) => item.kind === 'workout' && item.id === W);
    check('4 trabajo', 'el Owner lo recibe por /sync/changes con sus dos archivos', 2, change?.workout?.media?.length ?? 0);

    record('4 trabajo', 'el Guest no agrega', '403 FORBIDDEN', (await permitAndPut(G.token, { purpose: 'workout', contentType: 'image/jpeg', idWorkout: W })).permit);
    // Otro tamaño que el firmado: Spaces lo rechaza y confirmar dice que no llegó.
    const short = await call('POST', '/files/uploads', { purpose: 'workout', contentType: 'image/jpeg', size: 4096, idWorkout: W }, T.token);
    uploaded.add(short.body.key);
    const wrong = await fetch(short.body.upload.url, { method: 'PUT', headers: short.body.upload.headers, body: randomBytes(1000) });
    check('4 trabajo', 'Spaces rechaza otro tamaño que el firmado', true, wrong.status >= 400);
    record('4 trabajo', 'confirmar lo que no llegó', '400 VALIDATION_FAILED', await call('POST', '/files/uploads/complete', { ticket: short.body.ticket }, T.token));

    record('4 trabajo', 'el Guest no cambia quién lo ve', '403 FORBIDDEN', await call('PUT', `/workouts/${W}/files/audience`, { ref: photo.permit.body.key, audience: 'public' }, G.token));
    record('4 trabajo', 'quien lo subió lo hace público', '200', await call('PUT', `/workouts/${W}/files/audience`, { ref: photo.permit.body.key, audience: 'public' }, T.token));
    check('4 trabajo', 'audience queda public', 'public', (await mediaOf('workout', W)).media[0]?.audience);
    const removed = record('4 trabajo', 'el Owner quita la nota por su URL', '200', await call('DELETE', `/workouts/${W}/files?ref=${encodeURIComponent(second.filename)}`, undefined, O.token));
    check('4 trabajo', 'removed: true', true, removed.body.removed);
    const again = await call('DELETE', `/workouts/${W}/files?ref=${encodeURIComponent(second.filename)}`, undefined, O.token);
    check('4 trabajo', 'quitarla otra vez: removed false', false, again.body.removed);
    check('4 trabajo', 'queda un archivo', 1, (await mediaOf('workout', W)).media.length);
  }

  const othersAfter = await fingerprints();
  for (const table of Object.keys(othersBefore)) check('Otros usuarios', `${table}: filas/huella sin cambios`, othersBefore[table], othersAfter[table]);
  if (othersBefore.user !== othersAfter.user) {
    const usersAfter = await userRows();
    for (const [id, row] of usersAfter) {
      const before = usersBefore.get(id);
      const changed = before ? Object.keys(row).filter((name) => name !== 'id' && row[name] !== before[name]) : ['(fila nueva)'];
      // Solo el id (un GUID) y los nombres de columna: ningún dato personal.
      if (changed.length > 0) console.log(`user ${id}: cambió ${changed.join(', ')}`);
    }
  }
} finally {
  const when = async (list, sql) => { if (list.length > 0) await db.query(sql, [list]); };
  await when(mine.workouts, 'DELETE FROM userhorseworkout WHERE idWorkout IN (?)');
  await when(mine.workouts, 'DELETE FROM workout WHERE id IN (?)');
  await when(mine.horses, 'DELETE FROM userhorseworkout WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM userhorse WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM horse WHERE id IN (?)');
  await when(mine.users, 'DELETE FROM sync_tombstone WHERE idUser IN (?)');
  await when(mine.horses, 'DELETE FROM sync_tombstone WHERE idHorse IN (?)');
  await when(mine.workouts, 'DELETE FROM sync_tombstone WHERE entityId IN (?)');
  await db.query("DELETE FROM user WHERE email LIKE ? AND email LIKE '%@example.invalid'", [`cert-${run}-%`]);
  console.log(`Limpieza: cuentas cert-* que quedan: ${await total("SELECT COUNT(*) FROM user WHERE email LIKE 'cert-%@example.invalid'")}.`);
  let left = 0;
  for (const key of uploaded) {
    if (!key?.startsWith(QA_PREFIX)) throw new Error(`Refusing to delete ${key}`);
    await s3.send(new DeleteObjectCommand({ Bucket: config.spaces.bucket, Key: key }));
    if (await exists(key)) left++;
  }
  console.log(`Limpieza del bucket: ${uploaded.size} claves en ${QA_PREFIX}, quedan ${left}.`);
  server.close();
  await db.end();
}

const failed = results.filter((result) => !result.ok);
console.log('| Sección | Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|---|');
for (const result of results) console.log(`| ${result.section} | ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} casos correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
