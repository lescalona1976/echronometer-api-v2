// Certificación del tramo 4 (Trabajos) contra echronometer_test: 04-TRABAJOS.md, sección 10.
//
// Uso:  npm run build && node scripts/certify-workouts.mjs
//
// - Necesita la migración 003 aplicada (scripts/check-003.mjs verify). Si falta, se detiene sin tocar nada.
// - Levanta el API compilado (dist/) en un puerto libre, contra la base del .env, y lo llama por HTTP. Mismo molde que
//   certify-horses.mjs.
// - Solo corre si la base es echronometer_test y con el correo apagado. Crea sus propias cuentas (`cert-…@example.invalid`),
//   un caballo y sus trabajos, y lo borra todo al final, también las bajas.
// - Toma una huella de cada tabla que toca, sin las filas de esta corrida, antes y después: lo de los demás no puede cambiar.
// - Tiempos: mediana de 5 de las mismas operaciones que mide compare-v1/workouts.mjs en el API 1. La descarga completa del que
//   más ve se mide dentro del proceso (servicio y base, sin HTTP), solo leyendo: su sesión no se toca.
import { createHash, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';
import { HorsesRepository } from '../dist/modules/horses/horses.repository.js';
import { HorsesService } from '../dist/modules/horses/horses.service.js';
import { WorkoutsRepository } from '../dist/modules/workouts/workouts.repository.js';
import { WorkoutsService } from '../dist/modules/workouts/workouts.service.js';

const TEST_DB = 'echronometer_test';
process.loadEnvFile('.env');
const config = loadConfig();
if (config.db.name !== TEST_DB) throw new Error(`Refusing to certify against ${config.db.name}`);
if (config.mail.enabled) throw new Error('Refusing to certify with real mail enabled');

const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);
const one = async (sql, values = []) => (await db.query(sql, values))[0][0];
const total = async (sql, values = []) => Number(Object.values(await one(sql, values))[0]);

if ((await total("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'workoutcomment'", [TEST_DB])) === 0) {
  console.log('La migración 003 no está aplicada en echronometer_test. Nada que certificar.');
  await db.end();
  process.exit(1);
}
if ((await total("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'workout_received'", [TEST_DB])) === 0) {
  console.log('La migración 008 no está aplicada en echronometer_test. Nada que certificar.');
  await db.end();
  process.exit(1);
}
const withTriggers = (await total("SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = 'trg_workout_tombstone'", [TEST_DB])) === 1;

const mailer = { async sendVerificationCode() { return true; }, async sendWelcome() {}, async sendPasswordReset() { return true; }, async sendSupport() { return true; } };
if (config.push.enabled) throw new Error('Refusing to certify with real push enabled');
// El push, simulado: anota a qué tokens se habría mandado cada aviso. Nunca sale nada.
const pushes = [];
const push = { async send(tokens, notice) { pushes.push({ tokens: [...tokens], notice }); return { sent: tokens.length, failed: 0 }; } };
const app = createApp({ logger: pino({ level: 'silent' }), db, config, mailer, push });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const results = [];
async function call(method, path, body, token) {
  const started = performance.now();
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, ms: performance.now() - started, headers: response.headers };
}
function record(section, name, expected, got, extraOk = true) {
  const code = got.body?.error?.code;
  const shown = code ? `${got.status} ${code}` : String(got.status);
  results.push({ section, name, expected, got: shown, ok: shown === expected && extraOk });
  return got;
}
function check(section, name, expected, actual) {
  results.push({ section, name, expected: String(expected), got: String(actual), ok: String(actual) === String(expected) });
}
function info(section, name, value) {
  results.push({ section, name, expected: '—', got: String(value), ok: true });
}
// El margen de /sync/changes es de 2 segundos.
const settle = () => new Promise((resolve) => setTimeout(resolve, 2200));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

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
// Un acceso con sus fechas, en días hacia atrás (hora de la base).
async function grant(idUser, idHorse, accessType, firstDaysAgo, changedDaysAgo = null) {
  await db.query(
    `INSERT INTO userhorse (id, idUser, idHorse, accessType, isNew, isFavorite, createdBy, registerDate, firstAccessAt, accessChangedAt)
     VALUES (?, ?, ?, ?, 0, 0, ?, NOW() - INTERVAL ? DAY, NOW() - INTERVAL ? DAY, IF(? IS NULL, NULL, NOW() - INTERVAL ? DAY))`,
    [randomUUID(), idUser, idHorse, accessType, idUser, firstDaysAgo, firstDaysAgo, changedDaysAgo, changedDaysAgo],
  );
}
// La fecha del trabajo en la hora de la base, como la mandaría un teléfono en la misma zona.
const daysAgo = async (days) => (await one("SELECT DATE_FORMAT(NOW() - INTERVAL ? DAY, '%Y-%m-%dT%H:%i:%s') AS d", [days])).d;
const hoursAgo = async (hours) => (await one("SELECT DATE_FORMAT(NOW() - INTERVAL ? HOUR, '%Y-%m-%dT%H:%i:%s') AS d", [hours])).d;
// Toda la bajada de un usuario: sigue el cursor hasta el final.
async function syncAll(token, cursor = null) {
  const changes = [];
  let next = cursor;
  for (let page = 0; page < 50; page++) {
    const response = await call('GET', `/sync/changes?limit=200${next ? `&cursor=${encodeURIComponent(next)}` : ''}`, undefined, token);
    if (response.status !== 200) throw new Error(`sync ${response.status} ${JSON.stringify(response.body)}`);
    changes.push(...response.body.changes);
    next = response.body.nextCursor;
    if (!response.body.hasMore) break;
  }
  return { changes, cursor: next };
}
const workoutIds = (changes) => new Set(changes.filter((change) => change.kind === 'workout').map((change) => change.id));
const wid = () => { const id = randomUUID(); mine.workouts.push(id); return id; };

// Huellas de las tablas que toca, sin las filas de esta corrida.
const columnsCache = new Map();
async function fingerprint(table, excludes) {
  if (!columnsCache.has(table)) {
    const [rows] = await db.query('SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [TEST_DB, table]);
    columnsCache.set(table, rows.map((row) => `\`${row.name}\``).join(', '));
  }
  const parts = excludes.filter(([, ids]) => ids.length > 0);
  const where = parts.length > 0 ? `WHERE ${parts.map(([column]) => `(${column} IS NULL OR ${column} NOT IN (?))`).join(' AND ')}` : '';
  const row = await one(`SELECT COUNT(*) AS n, BIT_XOR(CRC32(JSON_ARRAY(${columnsCache.get(table)}))) AS crc FROM \`${table}\` ${where}`, parts.map(([, ids]) => ids));
  return `${row.n}/${row.crc}`;
}
const exclusions = () => ({
  user: [['id', mine.users]],
  horse: [['id', mine.horses]],
  userhorse: [['idUser', mine.users], ['idHorse', mine.horses]],
  workout: [['id', mine.workouts], ['idHorse', mine.horses], ['createdBy', mine.users]],
  workouttime: [['idWorkout', mine.workouts]],
  userhorseworkout: [['idUser', mine.users], ['idWorkout', mine.workouts]],
  workoutcomment: [['idUser', mine.users], ['idWorkout', mine.workouts]],
  notification: [['idUser', mine.users]],
  usertoken: [['idUser', mine.users]],
  shareworkout: [['idWorkout', mine.workouts]],
  workout_received: [['idUser', mine.users], ['idWorkout', mine.workouts]],
  sync_tombstone: [['idUser', mine.users], ['idHorse', mine.horses], ['entityId', mine.workouts]],
});
async function fingerprints() {
  const all = {};
  for (const [table, excludes] of Object.entries(exclusions())) all[table] = await fingerprint(table, excludes);
  return all;
}

let othersBefore;
try {
  othersBefore = await fingerprints();
  info('0', 'triggers de la 003b', withTriggers ? 'presentes' : 'ausentes');
  info('0', 'trigger de la 007', (await total("SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = 'trg_workout_status_off'", [TEST_DB])) === 1 ? 'presente' : 'ausente');
  const O = await signedIn('owner'), T = await signedIn('trainer'), T2 = await signedIn('trainer2'), G = await signedIn('guest');
  const B = await signedIn('blocked'), X = await signedIn('outsider');
  const H = randomUUID();
  mine.horses.push(H);
  record('0', 'el Owner crea el caballo', '201', await call('PUT', `/horses/${H}`, { baseVersion: 0, name: `Cert ${run}`, gender: 'colt' }, O.token));
  await grant(T.id, H, 'Trainer', 60);
  await grant(T2.id, H, 'Trainer', 60);
  await grant(G.id, H, 'Guest', 5);
  await grant(B.id, H, 'Blocked', 60, 10);
  // Cada uno registra su token de push, como la 2.5 al entrar (PUT /me/push-token, precedente de eAuction).
  const label = new Map();
  for (const [name, user] of Object.entries({ O, T, T2, G, B, X })) {
    label.set(user.id, name);
    user.push = `cert-${run}-push-${name}`;
    record('0', `${name} registra su token de push`, '200', await call('PUT', '/me/push-token', { fcmToken: user.push }, user.token));
  }
  check('0', "los tokens quedan como 'fcm', los que lee el envío (la columna vale 'device' por omisión)", '6 fcm', `${await total("SELECT COUNT(*) FROM usertoken WHERE idUser IN (?) AND tokenType = 'fcm'", [mine.users])} fcm`);
  // De la 2.3.1 a la 2.5 en el mismo teléfono (360_PUSH_20261211, hallazgo 3): el token clásico es el FID, «:» y el resto. Al
  // guardar el FID se borra ese token, y no el de otra instalación aunque solo cambien las mayúsculas.
  const fid = `F${run}Cert000000000000000`.slice(0, 22);
  const sameInstall = `${fid}:APA91b-cert`;
  const otherInstall = `${fid.toLowerCase()}:APA91b-cert`;
  await db.query("INSERT INTO usertoken (idUser, token, tokenType) VALUES (?, ?, 'fcm'), (?, ?, 'fcm')", [O.id, sameInstall, X.id, otherInstall]);
  record('0', 'el Owner registra el FID de su teléfono', '200', await call('PUT', '/me/push-token', { fcmToken: fid }, O.token));
  check('0', 'el token clásico de la 2.3.1 de esa instalación se borra', '0', String(await total('SELECT COUNT(*) FROM usertoken WHERE token = BINARY ?', [sameInstall])));
  check('0', 'el de otra instalación (distinto solo en mayúsculas) sigue', '1', String(await total('SELECT COUNT(*) FROM usertoken WHERE token = BINARY ?', [otherInstall])));
  check('0', 'el FID queda guardado', '1', String(await total('SELECT COUNT(*) FROM usertoken WHERE token = BINARY ? AND idUser = ?', [fid, O.id])));
  await db.query('DELETE FROM usertoken WHERE token = BINARY ?', [otherInstall]);
  // El Owner vuelve a su token de la certificación: lo que sigue cuenta los mismos destinatarios.
  record('0', 'el Owner vuelve a su token de prueba', '200', await call('PUT', '/me/push-token', { fcmToken: O.push }, O.token));
  const tokenOwner = new Map([O, T, T2, G, B, X].map((user) => [user.push, label.get(user.id)]));
  // Los avisos de un trabajo: tipo y a quiénes, en la base y en el push simulado.
  const noticesOf = async (idWorkout) => {
    const [rows] = await db.query("SELECT idUser, JSON_UNQUOTE(payload->'$.typeElement') AS type FROM notification WHERE JSON_UNQUOTE(payload->'$.workoutId') = ? ORDER BY id", [idWorkout]);
    const byType = {};
    for (const row of rows) (byType[row.type] ??= []).push(label.get(row.idUser) ?? '?');
    return Object.entries(byType).map(([type, who]) => `${type}:${who.sort().join(',')}`).sort().join(' ') || 'ninguno';
  };
  const pushedTo = (idWorkout, type) => pushes.filter((item) => item.notice.data.workoutId === idWorkout && item.notice.data.typeElement === type)
    .flatMap((item) => item.tokens.map((token) => tokenOwner.get(token) ?? '?')).sort().join(',') || 'nadie';
  const LAPS = [13, 25.6, 38.1];
  const NEW = async (days, extra = {}) => ({ baseVersion: 0, idHorse: H, date: await daysAgo(days), laps: LAPS, surface: 'Dirt', distance: '05 Furlongs', workoutType: 'Breezing', trackCondition: 'good', ...extra });

  // 4.2 Crear.
  const W1 = wid();
  // El mismo cuerpo para el alta y su reintento: NOW() avanza entre dos llamadas a NEW().
  const bodyW1 = await NEW(30, { comments: 'nota del trainer', isVisibleComments: 0 });
  const c1 = record('4.2 crear', 'Trainer crea, 30 días atrás, con 3 lapsos y comentario privado', '201', await call('PUT', `/workouts/${W1}`, bodyW1, T.token));
  const laps = (await db.query('SELECT lap, time, total, speed FROM workouttime WHERE idWorkout = ? ORDER BY lap', [W1]))[0];
  check('4.2 crear', 'en la base, como la 2.3.1: "01" y HH:MM:SS.CC', '01 00:00:13.00 00:00:13.00|02 00:00:12.60 00:00:25.60|03 00:00:12.50 00:00:38.10', laps.map((l) => `${l.lap} ${l.time} ${l.total}`).join('|'));
  check('4.2 crear', 'velocidad del primero como el API 1 (34.416)', '34.416', Number(laps[0]?.speed));
  check('4.2 crear', 'las 3 velocidades del API 2.0 iguales a las del trigger', laps.map((l) => Number(l.speed)).join('|'), c1.body.laps?.map((l) => l.speedMph).join('|'));
  check('4.2 crear', 'workoutTime = último acumulado', '00:00:38.10', (await one('SELECT workoutTime FROM workout WHERE id = ?', [W1])).workoutTime);
  check('4.2 crear', 'reparto: 5 usuarios, una fila cada uno (el API 1 duplica al creador)', '5/5', `${await total('SELECT COUNT(*) FROM userhorseworkout WHERE idWorkout = ?', [W1])}/${await total('SELECT COUNT(DISTINCT idUser) FROM userhorseworkout WHERE idWorkout = ?', [W1])}`);
  check('4.2 crear', 'el creador sin «Nuevo»; los demás con «Nuevo»', '0 4', `${await total('SELECT isNew FROM userhorseworkout WHERE idWorkout = ? AND idUser = ?', [W1, T.id])} ${await total('SELECT SUM(isNew) FROM userhorseworkout WHERE idWorkout = ?', [W1])}`);
  const v1 = (await one('SELECT version FROM workout WHERE id = ?', [W1])).version;
  const again = record('4.2 crear', 'reintento del alta, igual', '200', await call('PUT', `/workouts/${W1}`, bodyW1, T.token));
  check('4.2 crear', 'el reintento no escribe (versión y lapsos iguales)', `${v1} 3`, `${(await one('SELECT version FROM workout WHERE id = ?', [W1])).version} ${await total('SELECT COUNT(*) FROM workouttime WHERE idWorkout = ?', [W1])}`);
  check('4.2 crear', 'la respuesta del reintento trae la versión de la base', v1, again.body.workout?.version);
  record('4.2 crear', 'sin acceso al caballo', '404 PARENT_NOT_FOUND', await call('PUT', `/workouts/${wid()}`, await NEW(1), X.token));
  record('4.2 crear', 'el Guest crea', '403 FORBIDDEN', await call('PUT', `/workouts/${wid()}`, await NEW(1), G.token));
  record('4.2 crear', 'el bloqueado crea', '403 ACCESS_BLOCKED', await call('PUT', `/workouts/${wid()}`, await NEW(1), B.token));
  record('4.2 crear', 'sin fecha', '400 VALIDATION_FAILED', await call('PUT', `/workouts/${wid()}`, { baseVersion: 0, idHorse: H }, T.token));
  record('4.2 crear', 'un tipo que no es de la 2.3.1', '400 VALIDATION_FAILED', await call('PUT', `/workouts/${wid()}`, await NEW(1, { workoutType: 'Sprint' }), T.token));
  record('4.2 crear', 'lapsos que no crecen', '400 VALIDATION_FAILED', await call('PUT', `/workouts/${wid()}`, await NEW(1, { laps: [13, 12] }), T.token));
  // Salir en la raya (12-Dic, 360_DATOS_231): sin caballo, como los 29 que la 2.3.1 nunca subió.
  const WR = wid();
  const bodyWR = await NEW(1, { idHorse: null, distance: '02 Furlongs Plus' });
  const cR = record('4.2 crear', 'sale de la raya («02 Furlongs Plus»)', '201', await call('PUT', `/workouts/${WR}`, bodyWR, T.token));
  check('4.2 crear', 'la raya: la distancia queda en la base y vuelve igual', '02 Furlongs Plus|02 Furlongs Plus', `${(await one('SELECT distance FROM workout WHERE id = ?', [WR])).distance}|${cR.body.workout?.distance}`);
  check('4.2 crear', 'la raya: los 3 lapsos con su velocidad', 3, await total('SELECT COUNT(*) FROM workouttime WHERE idWorkout = ? AND speed > 0', [WR]));
  record('4.2 crear', 'la raya: el reintento', '200', await call('PUT', `/workouts/${WR}`, bodyWR, T.token));
  record('4.2 crear', 'una distancia que no existe', '400 VALIDATION_FAILED', await call('PUT', `/workouts/${wid()}`, await NEW(1, { distance: '03 Furlongs Plus' }), T.token));
  record('4.5 borrar', 'la raya: su creador lo borra', '200', await call('DELETE', `/workouts/${WR}`, undefined, T.token));
  const W2 = wid();
  // De hace 20 horas: dentro de las 24 en que un trabajo hecho todavía avisa.
  const bodyW2 = await NEW(1, { date: await hoursAgo(20) });
  record('4.2 crear', 'el Owner crea uno de hace 20 horas', '201', await call('PUT', `/workouts/${W2}`, bodyW2, O.token));
  record('4.2 crear', 'el reintento del de hace 20 horas', '200', await call('PUT', `/workouts/${W2}`, bodyW2, O.token));
  const W3 = wid();
  record('4.2 crear', 'el Trainer crea uno sin caballo', '201', await call('PUT', `/workouts/${W3}`, await NEW(1, { idHorse: null }), T.token));
  const W6 = wid();
  record('4.2 crear', 'el Owner crea uno de hace 20 días', '201', await call('PUT', `/workouts/${W6}`, await NEW(20), O.token));

  // § 3 Quién ve, por /sync/changes.
  await settle();

  // 4.2 El aviso (API 1: fcm.service.js). A quien ve el trabajo, menos a quien lo hizo; el API 1 avisaba a todo el caballo.
  check('4.2 aviso', 'lo ven, del de hace 30 días (Trainer): Owner, el otro Trainer y el bloqueado; el Guest no', 'B,O,T2', (await new WorkoutsRepository(db).noticeRecipients(T.id, W1)).map((id) => label.get(id)).sort().join(','));
  check('4.2 aviso', 'el reintento del alta no avisa otra vez', 3, await total("SELECT COUNT(*) FROM notification WHERE JSON_UNQUOTE(payload->'$.workoutId') = ?", [W2]));
  // Lo viejo no avisa (Luis, 12-Dic; 360_DATOS_231, decisión 2): ni fila en la bandeja ni push. El trabajo se guarda igual.
  const quiet = async (id) => `${await noticesOf(id)} ${pushes.filter((item) => item.notice.data.workoutId === id).length} ${await total('SELECT COUNT(*) FROM workout WHERE id = ?', [id])}`;
  check('4.2 viejos', 'ejecutado de hace 30 días: guardado, sin aviso ni push', 'ninguno 0 1', await quiet(W1));
  check('4.2 viejos', 'ejecutado de hace 20 días: igual', 'ninguno 0 1', await quiet(W6));
  const old = async (name, user, body) => {
    const id = wid();
    record('4.2 viejos', name, '201', await call('PUT', `/workouts/${id}`, body, user.token));
    await settle();
    return id;
  };
  const V1 = await old('ejecutado de hace 25 horas', T, await NEW(0, { date: await hoursAgo(25) }));
  check('4.2 viejos', 'hace 25 horas: no avisa', 'ninguno 0 1', await quiet(V1));
  // La misma hora de reloj cae de un lado u otro según su desfase: a las −300 de la base, 20 horas; en Londres (0), 25.
  const V2 = await old('la misma hora de reloj del de hace 20 horas, en Londres', T, await NEW(0, { date: await hoursAgo(20), utcOffset: 0 }));
  check('4.2 viejos', 'cuenta la hora del lugar: no avisa', 'ninguno 0 1', await quiet(V2));
  const V3 = await old('ejecutado hace 23 horas en California (−480)', T, await NEW(0, { date: await hoursAgo(26), utcOffset: -480 }));
  check('4.2 viejos', 'California, 23 horas: avisa', 'new_workout:G,O,T2', await noticesOf(V3));
  const SCHEDULED = { baseVersion: 0, idHorse: H, isCalendar: 1, utcOffset: -300 };
  const V4 = await old('un agendado cuya hora ya pasó hace 1 hora', T, { ...SCHEDULED, date: await hoursAgo(1) });
  check('4.2 viejos', 'el agendado vencido no avisa', 'ninguno 0 1', await quiet(V4));
  const V5 = await old('un agendado para dentro de 1 hora', T, { ...SCHEDULED, date: await hoursAgo(-1) });
  check('4.2 viejos', 'el agendado que viene avisa', 'schedule_workout:G,O,T2', await noticesOf(V5));
  const versionOf = async (id) => (await one('SELECT version FROM workout WHERE id = ?', [id])).version;
  record('4.2 viejos', 'el vencido se cronometra ahora', '200', await call('PUT', `/workouts/${V4}`, { baseVersion: await versionOf(V4), isCalendar: 0, date: await hoursAgo(0), utcOffset: -300, laps: LAPS }, T.token));
  record('4.2 viejos', 'el otro se cronometró hace 3 días y sube hoy', '200', await call('PUT', `/workouts/${V5}`, { baseVersion: await versionOf(V5), isCalendar: 0, date: await hoursAgo(72), utcOffset: -300, laps: LAPS }, T.token));
  await settle();
  check('4.2 viejos', 'cronometrado ahora: avisa', 'new_workout:G,O,T2', await noticesOf(V4));
  check('4.2 viejos', 'cronometrado hace 3 días: solo queda el aviso de cuando se agendó', 'schedule_workout:G,O,T2', await noticesOf(V5));
  for (const id of [V1, V2, V3, V4, V5]) record('4.2 viejos', 'su creador lo borra', '200', await call('DELETE', `/workouts/${id}`, undefined, T.token));
  check('4.2 aviso', 'ejecutado de hace 20 horas (Owner): los Trainers y el Guest; el bloqueado no', 'new_workout:G,T,T2', await noticesOf(W2));
  check('4.2 aviso', 'el push de ese va a los tokens de esos tres', 'G,T,T2', pushedTo(W2, 'new_workout'));
  check('4.2 aviso', 'sin caballo: a nadie', 'ninguno', await noticesOf(W3));
  const dateW2 = (await one("SELECT DATE_FORMAT(date, '%c/%e/%Y') AS d FROM workout WHERE id = ?", [W2])).d;
  const rowW2 = await one("SELECT title, body, payload FROM notification WHERE JSON_UNQUOTE(payload->'$.workoutId') = ? LIMIT 1", [W2]);
  check('4.2 aviso', 'título y cuerpo del API 1', `Workout Completed|owner Cert completed a workout for Cert ${run} on ${dateW2}`, `${rowW2?.title}|${rowW2?.body}`);
  const payloadW2 = JSON.parse(rowW2?.payload ?? '{}');
  check('4.2 aviso', 'payload con lo que lee la 2.3.1 (main.dart:431-562)', `new_workout ${W2} ${H} Cert ${run}`, `${payloadW2.typeElement} ${payloadW2.workoutId} ${payloadW2.idHorse} ${payloadW2.horseName}`);
  // 08-AVISOS, § 4: un solo idNotification en todas las filas del aviso, y el mismo en el push; el payload guardado no lo lleva.
  const idsW2 = (await db.query("SELECT DISTINCT idNotification FROM notification WHERE JSON_UNQUOTE(payload->'$.workoutId') = ?", [W2]))[0].map((row) => row.idNotification);
  const pushW2 = pushes.find((item) => item.notice.data.workoutId === W2 && item.notice.data.typeElement === 'new_workout');
  check('4.2 aviso', 'las 3 filas comparten un idNotification, y el push lleva el mismo', `1 true ${idsW2[0]}`, `${idsW2.length} ${/^notif_[0-9a-f-]{36}$/.test(idsW2[0] ?? '')} ${pushW2?.notice.data.idNotification}`);
  check('4.2 aviso', 'el payload guardado no cambia (sin idNotification)', 'false', 'idNotification' in payloadW2);
  const seen = {};
  for (const [label, user] of Object.entries({ O, T, T2, G, B, X })) seen[label] = await syncAll(user.token);
  const has = (label, id) => workoutIds(seen[label].changes).has(id);
  check('3 ventana', 'Owner ve los 3 del caballo y no el sin caballo del Trainer', 'true true true false', [W1, W2, W6, W3].map((id) => has('O', id)).join(' '));
  check('3 ventana', 'Trainer ve los del caballo y su sin caballo', 'true true true', [W1, W2, W3].map((id) => has('T', id)).join(' '));
  check('3 ventana', 'el otro Trainer no ve el sin caballo ajeno', 'false', has('T2', W3));
  check('3 ventana', 'Guest (entró hace 5 días) ve el de ayer y no los de hace 20 y 30', 'true false false', [W2, W6, W1].map((id) => has('G', id)).join(' '));
  check('3 ventana', 'bloqueado (hace 10 días) ve los de hace 20 y 30, no el de ayer', 'true true false', [W1, W6, W2].map((id) => has('B', id)).join(' '));
  check('3 ventana', 'sin acceso no ve ninguno', '0', workoutIds(seen.X.changes).size);
  const ofW1 = (label) => seen[label].changes.find((change) => change.kind === 'workout' && change.id === W1);
  check('3 ventana', 'el comentario privado del Trainer: él lo ve, el Owner no', 'nota del trainer|', `${ofW1('T')?.workout.comments}|${ofW1('O')?.workout.comments}`);
  check('3 ventana', 'sin caballo sale con idHorse null', 'null', String(seen.T.changes.find((change) => change.id === W3)?.workout.idHorse));
  check('3 ventana', 'el caballo y el trabajo viajan en la misma bajada', 'true', seen.O.changes.some((change) => change.kind === 'horse' && change.id === H));

  // 4.2 Editar.
  const cur = async (id) => (await one('SELECT version FROM workout WHERE id = ?', [id])).version;
  await db.query(`UPDATE workout SET media = JSON_ARRAY(JSON_OBJECT('filename', 'cert-a.jpg', 'type', 'image/jpeg', 'visibility', 'public', 'uploadedAt', '2026-12-08T10:00:00.000Z', 'uploadedBy', ?),
     JSON_OBJECT('filename', 'cert-p.m4a', 'type', 'audio/mp4', 'visibility', 'additional', 'audience', 'private', 'uploadedAt', '2026-12-09T10:00:00.000Z', 'uploadedBy', ?)) WHERE id = ?`, [T.id, T.id, W1]);
  const e1 = record('4.2 editar', 'el Owner edita el del Trainer', '200', await call('PUT', `/workouts/${W1}`, { baseVersion: await cur(W1), trainer: 'Editado por el Owner' }, O.token));
  check('4.2 editar', 'editar sin `media` no borra los archivos (el API 1 los borraba)', 2, (await one('SELECT JSON_LENGTH(media) AS n FROM workout WHERE id = ?', [W1])).n);
  check('4.2 editar', 'el Owner ve el archivo privado del Trainer', 2, e1.body.workout?.media?.length);
  record('4.2 editar', 'otro Trainer edita el que no es suyo', '403 FORBIDDEN', await call('PUT', `/workouts/${W1}`, { baseVersion: await cur(W1), trainer: 'x' }, T2.token));
  record('4.2 editar', 'el Guest edita uno que ve', '403 FORBIDDEN', await call('PUT', `/workouts/${W2}`, { baseVersion: await cur(W2), trainer: 'x' }, G.token));
  record('4.2 editar', 'el Guest edita uno fuera de su ventana', '404 WORKOUT_NOT_FOUND', await call('PUT', `/workouts/${W1}`, { baseVersion: await cur(W1), trainer: 'x' }, G.token));
  const stale = record('4.2 editar', 'versión vieja', '409 VERSION_CONFLICT', await call('PUT', `/workouts/${W1}`, { baseVersion: 1, trainer: 'x' }, T.token));
  check('4.2 editar', 'el 409 trae la copia del servidor', 'Editado por el Owner', stale.body.error?.details?.workout?.trainer);
  record('4.2 editar', 'otros lapsos', '409 LAPS_LOCKED', await call('PUT', `/workouts/${W1}`, { baseVersion: await cur(W1), laps: [12, 24] }, T.token));
  record('4.2 editar', 'el comentario del creador lo escribe solo el creador', '400 VALIDATION_FAILED', await call('PUT', `/workouts/${W1}`, { baseVersion: await cur(W1), comments: 'x' }, O.token));
  const W4 = wid();
  record('4.2 agendado', 'el Trainer agenda uno sin lapsos', '201', await call('PUT', `/workouts/${W4}`, { baseVersion: 0, idHorse: H, date: await daysAgo(-1), isCalendar: 1 }, T.token));
  const ex = record('4.2 agendado', 'al ejecutarlo recibe sus lapsos', '200', await call('PUT', `/workouts/${W4}`, { baseVersion: await cur(W4), isCalendar: 0, laps: [12.5] }, T.token));
  check('4.2 agendado', 'lapsos y bandera en la base', '1 0', `${await total('SELECT COUNT(*) FROM workouttime WHERE idWorkout = ?', [W4])} ${(await one('SELECT isCalendar FROM workout WHERE id = ?', [W4])).isCalendar}`);
  check('4.2 agendado', 'la respuesta trae la versión final (los lapsos la suben con la 003b)', await cur(W4), ex.body.workout?.version);
  await settle();
  check('4.2 aviso', 'agendar y ejecutar avisan una vez cada uno, a quien lo ve', 'new_workout:G,O,T2 schedule_workout:G,O,T2', await noticesOf(W4));
  await call('PUT', `/workouts/${W4}`, { baseVersion: await cur(W4), trainer: 'después' }, T.token);
  await settle();
  check('4.2 aviso', 'editar después no avisa (el API 1 avisaba en cada PUT con lapsos)', 6, await total("SELECT COUNT(*) FROM notification WHERE JSON_UNQUOTE(payload->'$.workoutId') = ?", [W4]));

  // 4.2c La regla del agendador (Luis, 12-Dic): cronometra uno agendado por otro, y el trabajo pasa a ser suyo.
  const unreadOf = (idUser) => total('SELECT COUNT(*) FROM notification WHERE idUser = ? AND status = 0 AND archivedAt IS NULL', [idUser]);
  const commentsOf = async (id) => (await db.query('SELECT idUser, comments, isVisibleComments AS v FROM workoutcomment WHERE idWorkout = ?', [id]))[0]
    .map((row) => `${label.get(row.idUser)}:${row.comments}:${row.v}`).sort().join(' ') || 'ninguno';
  const ownerOf = async (id) => { const row = await one('SELECT createdBy, comments, isVisibleComments AS v, isCalendar FROM workout WHERE id = ?', [id]); return `${label.get(row.createdBy)}|${row.comments}|${row.v}|${row.isCalendar}`; };
  const schedule = async (user, extra = {}) => {
    const id = wid();
    record('4.2c agendador', `${label.get(user.id)} agenda`, '201', await call('PUT', `/workouts/${id}`, { baseVersion: 0, idHorse: H, date: await daysAgo(-1), isCalendar: 1, ...extra }, user.token));
    return id;
  };
  const A1 = await schedule(O, { comments: 'suave', isVisibleComments: 1 });
  record('4.2c agendador', 'el Trainer comenta antes el agendado del Owner', '200', await call('PUT', `/workouts/${A1}/comments/me`, { id: randomUUID(), comments: 'lo veo bien', isVisibleComments: 1 }, T.token));
  const vA1 = await cur(A1);
  record('4.2c agendador', 'el Trainer no lo edita', '403 FORBIDDEN', await call('PUT', `/workouts/${A1}`, { baseVersion: vA1, trainer: 'x' }, T.token));
  record('4.2c agendador', 'el Trainer no lo da por hecho sin lapsos', '403 FORBIDDEN', await call('PUT', `/workouts/${A1}`, { baseVersion: vA1, isCalendar: 0 }, T.token));
  record('4.2c agendador', 'el Guest no lo cronometra', '403 FORBIDDEN', await call('PUT', `/workouts/${A1}`, { baseVersion: vA1, isCalendar: 0, laps: [13] }, G.token));
  const runA1 = { baseVersion: vA1, isCalendar: 0, date: await daysAgo(0), laps: [13, 25.6] };
  const a1 = record('4.2c agendador', 'el Trainer cronometra el agendado del Owner (antes, 403)', '200', await call('PUT', `/workouts/${A1}`, runA1, T.token));
  check('4.2c agendador', 'pasa a ser del Trainer, con el comentario que ya había escrito', `${label.get(T.id)}|lo veo bien|1|0`, await ownerOf(A1));
  check('4.2c agendador', 'el comentario del Owner se conserva como suyo', `${label.get(O.id)}:suave:1`, await commentsOf(A1));
  check('4.2c agendador', 'la respuesta ya lo dice', `${T.id} ${await cur(A1)}`, `${a1.body.workout?.createdBy} ${a1.body.workout?.version}`);
  const nA1 = await total("SELECT COUNT(*) FROM notification WHERE JSON_UNQUOTE(payload->'$.workoutId') = ?", [A1]);
  record('4.2c agendador', 'reintento con la respuesta perdida', '200', await call('PUT', `/workouts/${A1}`, runA1, T.token));
  check('4.2c agendador', 'el reintento no escribe ni avisa', `${a1.body.workout?.version} 2 ${nA1}`, `${await cur(A1)} ${await total('SELECT COUNT(*) FROM workouttime WHERE idWorkout = ?', [A1])} ${await total("SELECT COUNT(*) FROM notification WHERE JSON_UNQUOTE(payload->'$.workoutId') = ?", [A1])}`);
  const late = record('4.2c agendador', 'otro Trainer lo cronometró a la vez: 409 con la copia, no 403', '409 VERSION_CONFLICT', await call('PUT', `/workouts/${A1}`, { ...runA1, laps: [14] }, T2.token));
  check('4.2c agendador', 'la copia trae los lapsos guardados', 2, late.body.error?.details?.laps?.length);
  record('4.2c agendador', 'ahora el Trainer lo edita', '200', await call('PUT', `/workouts/${A1}`, { baseVersion: await cur(A1), trainer: 'mío' }, T.token));
  await settle();
  const ownerSync = (await syncAll(O.token)).changes;
  check('4.2c agendador', 'al Owner le bajan el trabajo del Trainer y su propio comentario', `${T.id} suave`, `${ownerSync.find((c) => c.kind === 'workout' && c.id === A1)?.workout.createdBy} ${ownerSync.find((c) => c.kind === 'comment' && c.comment?.idWorkout === A1 && c.comment?.idUser === O.id)?.comment.comments}`);
  check('4.2c agendador', 'la baja del comentario que pasó al trabajo llega a los demás', 'true', ownerSync.some((c) => c.kind === 'removed' && c.reason === 'comment' && c.idWorkout === A1));
  const A2 = await schedule(T, { comments: 'solo mío', isVisibleComments: 0 });
  record('4.2c agendador', 'el Owner cronometra el del Trainer, con su comentario', '200', await call('PUT', `/workouts/${A2}`, { baseVersion: await cur(A2), isCalendar: 0, laps: [12.5], comments: 'lo hice yo', isVisibleComments: 1 }, O.token));
  check('4.2c agendador', 'es del Owner, y el privado del Trainer sigue siendo suyo y privado', `${label.get(O.id)}|lo hice yo|1|0 ${label.get(T.id)}:solo mío:0`, `${await ownerOf(A2)} ${await commentsOf(A2)}`);
  const A3 = await schedule(T2);
  record('4.2c agendador', 'un Trainer cronometra el de otro Trainer', '200', await call('PUT', `/workouts/${A3}`, { baseVersion: await cur(A3), isCalendar: 0, laps: [12.5] }, T.token));
  await settle();
  check('4.2c agendador', 'avisa a los demás, también a quien agendó', `new_workout:${['G', 'O', 'T2'].join(',')} schedule_workout:${['G', 'O', 'T'].join(',')}`, await noticesOf(A3));
  // 08-AVISOS, § 4: el número del ícono es el de avisos sin leer de cada quien.
  const pushA3 = pushes.filter((item) => item.notice.data.workoutId === A3 && item.notice.data.typeElement === 'new_workout');
  const badgeOf = (user) => pushA3.find((item) => item.tokens.includes(user.push))?.notice.badge;
  check('08 ícono', 'el número de cada teléfono son sus avisos sin leer', `${await unreadOf(O.id)} ${await unreadOf(T2.id)} ${await unreadOf(G.id)}`, `${badgeOf(O)} ${badgeOf(T2)} ${badgeOf(G)}`);

  // 4.2 Asignar caballo.
  record('4.2 asignar', 'el Trainer asigna el caballo a su trabajo sin caballo', '200', await call('PUT', `/workouts/${W3}`, { baseVersion: await cur(W3), idHorse: H }, T.token));
  check('4.2 asignar', 'reparto a los 5 usuarios del caballo', 5, await total('SELECT COUNT(DISTINCT idUser) FROM userhorseworkout WHERE idWorkout = ? AND idHorse = ?', [W3, H]));
  record('4.2 asignar', 'quitarle el caballo', '409 HORSE_LOCKED', await call('PUT', `/workouts/${W3}`, { baseVersion: await cur(W3), idHorse: null }, O.token));
  const W5 = wid();
  await call('PUT', `/workouts/${W5}`, await NEW(1, { idHorse: null }), B.token);
  record('4.2 asignar', 'el bloqueado asigna el caballo (el API 1 lo dejaba)', '403 ACCESS_BLOCKED', await call('PUT', `/workouts/${W5}`, { baseVersion: await cur(W5), idHorse: H }, B.token));

  // 4.2b Cambiar el caballo (Luis, 9-Dic). H2 del Owner con el Trainer; H3 y H4 de otro dueño, con el Trainer de Guest y bloqueado.
  const O2 = await signedIn('owner2');
  const H2 = randomUUID(), H3 = randomUUID(), H4 = randomUUID();
  mine.horses.push(H2, H3, H4);
  record('4.2b cambiar', 'el Owner crea un segundo caballo', '201', await call('PUT', `/horses/${H2}`, { baseVersion: 0, name: `Cert ${run} dos`, gender: 'colt' }, O.token));
  record('4.2b cambiar', 'otro dueño crea dos caballos', '201 201', { status: `${(await call('PUT', `/horses/${H3}`, { baseVersion: 0, name: `Cert ${run} tres`, gender: 'colt' }, O2.token)).status} ${(await call('PUT', `/horses/${H4}`, { baseVersion: 0, name: `Cert ${run} cuatro`, gender: 'colt' }, O2.token)).status}`, body: {} });
  await grant(T.id, H2, 'Trainer', 60);
  await grant(T.id, H3, 'Guest', 60);
  await grant(T.id, H4, 'Blocked', 60, 10);
  const WC = wid();
  record('4.2b cambiar', 'el Trainer crea uno de ayer en el primer caballo', '201', await call('PUT', `/workouts/${WC}`, await NEW(1), T.token));
  const labels = async (sql, values) => (await db.query(sql, values))[0].map((row) => label.get(row.idUser) ?? '?').sort().join(',');
  // El bloqueado también recibe su marca, como en el reparto de 4.2 crear.
  check('4.2b cambiar', 'antes: marcas de los 5 usuarios del primer caballo', 'B,G,O,T,T2', await labels('SELECT DISTINCT idUser FROM userhorseworkout WHERE idWorkout = ? AND idHorse = ?', [WC, H]));

  // La vista previa: quién deja de verlo.
  const preview = (token, idHorse = H2, id = WC) => call('GET', `/workouts/${id}/horse-change${idHorse ? `?idHorse=${idHorse}` : ''}`, undefined, token);
  const pO = record('4.2b vista previa', 'el Owner del caballo actual', '200', await preview(O.token));
  check('4.2b vista previa', 'cuántos y con nombre', '2 guest,trainer2', `${pO.body.losing?.count} ${(pO.body.losing?.users ?? []).map((user) => user.firstName).join(',')}`);
  info('4.2b vista previa', 'tiempo de la vista previa', `${Math.round(pO.ms)} ms`);
  const pT = record('4.2b vista previa', 'el Trainer, creador del trabajo', '200', await preview(T.token));
  check('4.2b vista previa', 'el Trainer ve cuántos, sin nombres', '2 null', `${pT.body.losing?.count} ${pT.body.losing?.users}`);
  check('4.2b vista previa', 'al mismo caballo: nadie', 0, (await preview(O.token, H)).body.losing?.count);
  record('4.2b vista previa', 'el Guest', '403 FORBIDDEN', await preview(G.token));
  record('4.2b vista previa', 'otro Trainer, que no es el creador', '403 FORBIDDEN', await preview(T2.token));
  record('4.2b vista previa', 'a un caballo donde el Owner no tiene acceso', '404 HORSE_NOT_FOUND', await preview(O.token, H3));
  record('4.2b vista previa', 'a un caballo donde el Trainer es Guest', '403 FORBIDDEN', await preview(T.token, H3));
  record('4.2b vista previa', 'a un caballo donde el Trainer está bloqueado', '403 ACCESS_BLOCKED', await preview(T.token, H4));
  record('4.2b vista previa', 'sin idHorse', '400 VALIDATION_FAILED', await preview(O.token, null));
  record('4.2b vista previa', 'un trabajo que no existe', '404 WORKOUT_NOT_FOUND', await preview(O.token, H2, randomUUID()));

  // Los rechazos del cambio no tocan nada.
  const versionWC = await cur(WC);
  record('4.2b cambiar', 'el Trainer a un caballo donde es Guest', '403 FORBIDDEN', await call('PUT', `/workouts/${WC}`, { baseVersion: versionWC, idHorse: H3 }, T.token));
  record('4.2b cambiar', 'el Trainer a un caballo donde está bloqueado', '403 ACCESS_BLOCKED', await call('PUT', `/workouts/${WC}`, { baseVersion: versionWC, idHorse: H4 }, T.token));
  record('4.2b cambiar', 'a un caballo que no existe', '404 HORSE_NOT_FOUND', await call('PUT', `/workouts/${WC}`, { baseVersion: versionWC, idHorse: randomUUID() }, T.token));
  record('4.2b cambiar', 'el Owner a un caballo donde no tiene acceso', '404 HORSE_NOT_FOUND', await call('PUT', `/workouts/${WC}`, { baseVersion: versionWC, idHorse: H3 }, O.token));
  record('4.2b cambiar', 'otro Trainer, que no es el creador', '403 FORBIDDEN', await call('PUT', `/workouts/${WC}`, { baseVersion: versionWC, idHorse: H2 }, T2.token));
  record('4.2b cambiar', 'quitarle el caballo', '409 HORSE_LOCKED', await call('PUT', `/workouts/${WC}`, { baseVersion: versionWC, idHorse: null }, T.token));
  check('4.2b cambiar', 'tras los rechazos: misma versión, mismo caballo, ninguna baja', `${versionWC} ${H} 0`,
    `${await cur(WC)} ${(await one('SELECT idHorse FROM workout WHERE id = ?', [WC])).idHorse} ${await total("SELECT COUNT(*) FROM sync_tombstone WHERE entity = 'workout' AND entityId = ?", [WC])}`);

  // El cambio.
  await settle();
  const cursorsC = {};
  for (const [name, user] of Object.entries({ O, T, T2, G })) cursorsC[name] = (await syncAll(user.token)).cursor;
  const noticesBefore = await noticesOf(WC);
  const moved = record('4.2b cambiar', 'el Trainer lo pasa al segundo caballo', '200', await call('PUT', `/workouts/${WC}`, { baseVersion: versionWC, idHorse: H2 }, T.token));
  info('4.2b cambiar', 'tiempo del cambio', `${Math.round(moved.ms)} ms`);
  check('4.2b cambiar', 'la respuesta y la base traen el nuevo caballo', `${H2} ${H2}`, `${moved.body.workout?.idHorse} ${(await one('SELECT idHorse FROM workout WHERE id = ?', [WC])).idHorse}`);
  check('4.2b cambiar', 'marcas: solo O y T, ya en el segundo caballo', 'O,T 0', `${await labels('SELECT DISTINCT idUser FROM userhorseworkout WHERE idWorkout = ?', [WC])} ${await total('SELECT COUNT(*) FROM userhorseworkout WHERE idWorkout = ? AND idHorse <> ?', [WC, H2])}`);
  // Con la 003b, el trigger trg_workout_horse_change anota las suyas: las bajas dobles de 9.3, y una al bloqueado, que no lo tenía.
  const losers = await labels("SELECT DISTINCT idUser FROM sync_tombstone WHERE entity = 'workout' AND entityId = ?", [WC]);
  const tombsWC = await total("SELECT COUNT(*) FROM sync_tombstone WHERE entity = 'workout' AND entityId = ?", [WC]);
  check('4.2b cambiar', 'bajas para quienes dejan de verlo (más el bloqueado, por el trigger)', withTriggers ? 'B,G,T2 5' : 'G,T2 2', `${losers} ${tombsWC}`);
  check('4.2b cambiar', 'ninguna baja a quien lo sigue viendo', 0, await total("SELECT COUNT(*) FROM sync_tombstone WHERE entity = 'workout' AND entityId = ? AND idUser IN (?)", [WC, [O.id, T.id]]));
  const sameAgain = record('4.2b cambiar', 'al mismo caballo otra vez', '200', await call('PUT', `/workouts/${WC}`, { baseVersion: await cur(WC), idHorse: H2 }, T.token));
  check('4.2b cambiar', 'no escribe: misma versión, las mismas bajas', `${moved.body.workout?.version} ${tombsWC}`, `${sameAgain.body.workout?.version} ${await total("SELECT COUNT(*) FROM sync_tombstone WHERE entity = 'workout' AND entityId = ?", [WC])}`);
  await settle();
  check('4.2b cambiar', 'no avisa a nadie (decisión del 9-Dic)', noticesBefore, await noticesOf(WC));
  const afterC = {};
  for (const [name, user] of Object.entries({ O, T, T2, G })) afterC[name] = (await syncAll(user.token, cursorsC[name])).changes;
  const seenAs = (changes) => `${changes.find((change) => change.kind === 'workout' && change.id === WC)?.workout?.idHorse ?? '-'} ${changes.find((change) => change.kind === 'removed' && change.idWorkout === WC)?.reason ?? '-'}`;
  check('4.2b sincronía', 'al Owner y al Trainer les llega con el nuevo caballo, sin baja', `${H2} - ${H2} -`, `${seenAs(afterC.O)} ${seenAs(afterC.T)}`);
  check('4.2b sincronía', 'al otro Trainer y al Guest les llega la baja, sin el trabajo', '- workout - workout', `${seenAs(afterC.T2)} ${seenAs(afterC.G)}`);
  record('4.2b sincronía', 'el que lo perdió ya no lo marca', '404 WORKOUT_NOT_FOUND', await call('PUT', `/workouts/${WC}/me`, { isFavorite: true }, T2.token));
  check('4.2b vista previa', 'devolverlo al primero: nadie lo pierde', 0, (await preview(T.token, H)).body.losing?.count);

  // 4.3 Marcas.
  const fav = record('4.3 marcas', 'el Guest marca favorito', '200', await call('PUT', `/workouts/${W2}/me`, { isFavorite: true }, G.token));
  check('4.3 marcas', 'la respuesta y la base', 'true 1', `${fav.body.me?.isFavorite} ${await total('SELECT MAX(isFavorite) FROM userhorseworkout WHERE idWorkout = ? AND idUser = ?', [W2, G.id])}`);
  record('4.3 marcas', 'el bloqueado marca (el API 1 lo dejaba)', '403 ACCESS_BLOCKED', await call('PUT', `/workouts/${W1}/me`, { isFavorite: true }, B.token));

  // 4.4 Comentarios.
  const cursorO = (await syncAll(O.token)).cursor;
  record('4.4 comentarios', 'el Guest comenta, privado', '200', await call('PUT', `/workouts/${W2}/comments/me`, { id: randomUUID(), comments: 'lo vi bien', isVisibleComments: 0 }, G.token));
  record('4.4 comentarios', 'el creador usa el endpoint de comentarios', '400 VALIDATION_FAILED', await call('PUT', `/workouts/${W2}/comments/me`, { id: randomUUID(), comments: 'x' }, O.token));
  record('4.4 comentarios', 'el bloqueado comenta', '403 ACCESS_BLOCKED', await call('PUT', `/workouts/${W1}/comments/me`, { id: randomUUID(), comments: 'x' }, B.token));
  await settle();
  const commentFor = async (user) => (await syncAll(user.token, user === O ? cursorO : null)).changes.find((change) => change.kind === 'comment' && change.comment.idWorkout === W2)?.comment;
  check('4.4 comentarios', 'privado: el Owner lo recibe vacío; el Guest, con su texto', '|lo vi bien', `${(await commentFor(O))?.comments}|${(await commentFor(G))?.comments}`);
  await call('PUT', `/workouts/${W2}/comments/me`, { id: randomUUID(), comments: 'lo vi bien', isVisibleComments: 1 }, G.token);
  await settle();
  check('4.4 comentarios', 'visible: el Owner lo recibe', 'lo vi bien', (await commentFor(O))?.comments);
  // 8-Dic, al construir la app: el comentario trae el nombre de quien lo escribió, nunca el correo.
  const guestName = await one('SELECT firstName, lastName FROM user WHERE id = ?', [G.id]);
  const authorSeen = await commentFor(O);
  const creator = await one('SELECT TRIM(CONCAT(COALESCE(firstName, \'\'), \' \', COALESCE(lastName, \'\'))) AS name FROM user u JOIN workout w ON w.createdBy = u.id WHERE w.id = ?', [W2]);
  const viewW2 = (await syncAll(G.token)).changes.find((change) => change.kind === 'workout' && change.workout.id === W2);
  check('4.1 trabajos', 'el trabajo trae el nombre de quien lo hizo', creator.name, viewW2?.workout.createdByName);
  check('4.4 comentarios', 'trae el nombre del autor y no su correo', `${guestName.firstName}|${guestName.lastName}|false`, `${authorSeen?.firstName}|${authorSeen?.lastName}|${'email' in (authorSeen ?? {})}`);
  check('4.4 comentarios', 'uno por persona', 1, await total('SELECT COUNT(*) FROM workoutcomment WHERE idWorkout = ? AND idUser = ?', [W2, G.id]));
  const cursorBefore = (await syncAll(O.token)).cursor;
  const guestCommentId = (await one('SELECT id FROM workoutcomment WHERE idWorkout = ? AND idUser = ?', [W2, G.id]))?.id;
  record('4.4 comentarios', 'el Guest borra su comentario', '200', await call('DELETE', `/workouts/${W2}/comments/me`, undefined, G.token));
  await settle();
  const commentRemoval = (await syncAll(O.token, cursorBefore)).changes.find((change) => change.kind === 'removed' && change.idWorkout === W2);
  check('4.4 comentarios', 'al Owner le llega la baja del comentario', 'comment', commentRemoval?.reason);
  // 8-Dic, al construir la app: la baja dice cuál comentario, para que el teléfono lo quite.
  check('4.4 comentarios', 'la baja trae el id del comentario', guestCommentId, commentRemoval?.idComment);

  // 4.7 Compartir por enlace. W1: del Trainer, con una foto pública y un audio privado.
  const SHARE = { photos: true, audios: true, details: true };
  const s1 = record('4.7 compartir', 'el Trainer comparte el suyo', '201', await call('POST', `/workouts/${W1}/share-links`, SHARE, T.token));
  const shareCode = String(s1.body.url ?? '').split('/w/')[1] ?? '';
  check('4.7 compartir', 'la URL es pública, con un código de 22', 'true', /^https?:\/\/.+\/w\/[A-Za-z0-9_-]{22}$/.test(String(s1.body.url)));
  const s2 = record('4.7 compartir', 'otra vez, igual', '200', await call('POST', `/workouts/${W1}/share-links`, SHARE, T.token));
  check('4.7 compartir', 'el mismo enlace (N7) y una sola fila', `${s1.body.url} 1`, `${s2.body.url} ${await total('SELECT COUNT(*) FROM shareworkout WHERE idWorkout = ?', [W1])}`);
  record('4.7 compartir', 'otra combinación', '201', await call('POST', `/workouts/${W1}/share-links`, { photos: true }, T.token));
  record('4.7 compartir', 'el Owner comparte el del Trainer', '201', await call('POST', `/workouts/${W1}/share-links`, SHARE, O.token));
  record('4.7 compartir', 'el otro Trainer', '403 FORBIDDEN', await call('POST', `/workouts/${W1}/share-links`, SHARE, T2.token));
  record('4.7 compartir', 'el Guest, en uno que ve', '403 FORBIDDEN', await call('POST', `/workouts/${W2}/share-links`, SHARE, G.token));
  record('4.7 compartir', 'el bloqueado', '403 ACCESS_BLOCKED', await call('POST', `/workouts/${W1}/share-links`, SHARE, B.token));
  record('4.7 compartir', 'sin acceso', '404 WORKOUT_NOT_FOUND', await call('POST', `/workouts/${W1}/share-links`, SHARE, X.token));
  record('4.7 compartir', 'un interruptor que no existe', '400 VALIDATION_FAILED', await call('POST', `/workouts/${W1}/share-links`, { comments: true }, T.token));
  const row = await one('SELECT sharePhoto, shareVideo, shareAudio, shareBasicI, shareMoreI, surfaceUrl, LENGTH(tokenHash) AS h, idUserShared FROM shareworkout WHERE idWorkout = ? AND idUser = ? AND shareAudio = 1', [W1, T.id]);
  check('4.7 compartir', 'la fila como la 2.3.1, con la huella y sin el código', '1 0 1 1 1 || 64 ||', `${row?.sharePhoto} ${row?.shareVideo} ${row?.shareAudio} ${row?.shareBasicI} ${row?.shareMoreI} |${row?.surfaceUrl}| ${row?.h} |${row?.idUserShared}|`);
  check('4.7 compartir', 'el código no está en la base', 0, await total('SELECT COUNT(*) FROM shareworkout WHERE tokenHash = ? OR id = ?', [shareCode, shareCode]));
  const pub = record('4.7 público', 'se abre sin sesión', '200', await call('GET', `/share-links/workout/${shareCode}`));
  check('4.7 público', 'sin caché ni indexado', 'no-store noindex, nofollow', `${pub.headers?.get('cache-control')} ${pub.headers?.get('x-robots-tag')}`);
  check('4.7 público', 'lapsos, caballo y quién lo comparte', `3 Cert ${run} trainer`, `${pub.body.laps?.length} ${pub.body.horse?.name} ${pub.body.sharedBy?.firstName}`);
  check('4.7 público', 'solo el archivo público, con su dirección completa: el audio privado no sale', `${config.spaces.publicOrigin}/cert-a.jpg`, (pub.body.media ?? []).map((item) => item.url).join(','));
  check('4.7 público', 'con «Más información»: entrenador; nunca comentarios ni correo', 'Editado por el Owner false false', `${pub.body.workout?.trainer} ${'comments' in (pub.body.workout ?? {})} ${'email' in (pub.body.sharedBy ?? {})}`);
  record('4.7 público', 'un código que no existe', '404 SHARE_LINK_NOT_FOUND', await call('GET', `/share-links/workout/${'A'.repeat(22)}`));
  record('4.7 público', 'un código mal formado', '400 VALIDATION_FAILED', await call('GET', '/share-links/workout/abc'));
  record('4.7 público', 'los enlaces de Caballos siguen pidiendo sesión', '401 UNAUTHORIZED', await call('GET', `/share-links/${'A'.repeat(22)}`));
  await db.query("UPDATE userhorse SET accessType = 'Guest' WHERE idUser = ? AND idHorse = ?", [T.id, H]);
  record('4.7 público', 'si quien lo generó ya no puede compartirlo, el enlace muere (precedente: Caballos)', '404 SHARE_LINK_NOT_FOUND', await call('GET', `/share-links/workout/${shareCode}`));
  await db.query("UPDATE userhorse SET accessType = 'Trainer' WHERE idUser = ? AND idHorse = ?", [T.id, H]);
  record('4.7 público', 'y vuelve con su permiso', '200', await call('GET', `/share-links/workout/${shareCode}`));

  // 4.7b Recibir un trabajo en la app (decisiones del 14-Dic). W1 es de hace 30 días; el Guest entró hace 5.
  const ME = (code, token) => call('GET', `/share-links/workout/${code}/me`, undefined, token);
  const ACCEPT = (code, token) => call('POST', `/share-links/workout/${code}/accept`, undefined, token);
  const outcomeOf = async (code, token) => (await ME(code, token)).body.outcome;
  record('4.7b recibir', 'sin sesión', '401 UNAUTHORIZED', await ME(shareCode));
  const shown47b = record('4.7b recibir', 'quien no ve el caballo', '200', await ME(shareCode, X.token));
  check('4.7b recibir', 'sin el caballo: «new», con caballo, quién y sus opciones', `new Cert ${run} trainer true false true true`, `${shown47b.body.outcome} ${shown47b.body.horse?.name} ${shown47b.body.sharedBy?.firstName} ${shown47b.body.options?.photos} ${shown47b.body.options?.videos} ${shown47b.body.options?.audios} ${shown47b.body.options?.details}`);
  check('4.7b recibir', 'el Guest, en uno anterior a su entrada: «before»; el bloqueado: «blocked»; Owner y Trainer: «open»', 'before blocked open open', [await outcomeOf(shareCode, G.token), await outcomeOf(shareCode, B.token), await outcomeOf(shareCode, O.token), await outcomeOf(shareCode, T2.token)].join(' '));
  record('4.7b recibir', 'el bloqueado no puede agregarlo (decisión 2)', '403 ACCESS_BLOCKED', await ACCEPT(shareCode, B.token));
  const openAccept = record('4.7b recibir', 'quien ya lo ve: se abre directo', '200', await ACCEPT(shareCode, O.token));
  check('4.7b recibir', 'responde «open» y no guarda nada', 'open 0', `${openAccept.body.outcome} ${await total('SELECT COUNT(*) FROM workout_received WHERE idUser = ?', [O.id])}`);
  const added = record('4.7b recibir', 'quien no ve el caballo lo agrega', '200', await ACCEPT(shareCode, X.token));
  check('4.7b recibir', 'responde «added» con el trabajo y sus 3 lapsos', `added ${W1} 3`, `${added.body.outcome} ${added.body.received?.workout?.id} ${added.body.received?.laps?.length}`);
  check('4.7b recibir', 'solo lectura: sin comentarios ni clima; solo la foto pública (por `filename`, como la vista 4.1), el audio privado no', '|| 0 null cert-a.jpg', `|${added.body.received?.workout?.comments}| ${added.body.received?.workout?.isVisibleComments} ${added.body.received?.workout?.weatherData} ${(added.body.received?.workout?.media ?? []).map((item) => item.filename).join(',')}`);
  record('4.7b recibir', 'agregarlo otra vez', '200', await ACCEPT(shareCode, X.token));
  check('4.7b recibir', 'una sola fila y ahora «open»', `1 open`, `${await total('SELECT COUNT(*) FROM workout_received WHERE idUser = ?', [X.id])} ${await outcomeOf(shareCode, X.token)}`);
  const list = record('4.7b recibir', 'su lista de recibidos', '200', await call('GET', '/workouts/received', undefined, X.token));
  check('4.7b recibir', 'el trabajo, con quién lo compartió y el nombre del caballo', `1 ${W1} trainer Cert ${run}`, `${list.body.received?.length} ${list.body.received?.[0]?.workout?.id} ${list.body.received?.[0]?.sharedBy?.firstName} ${list.body.received?.[0]?.horse?.name}`);
  // Decisión 4: con varios enlaces del mismo trabajo, la suma de las opciones.
  const videoLink = record('4.7b recibir', 'el Owner comparte solo los videos', '201', await call('POST', `/workouts/${W1}/share-links`, { videos: true }, O.token));
  const videoCode = String(videoLink.body.url ?? '').split('/w/')[1] ?? '';
  record('4.7b recibir', 'y lo agrega también por ese enlace', '200', await ACCEPT(videoCode, X.token));
  const summed = (await call('GET', '/workouts/received', undefined, X.token)).body.received ?? [];
  check('4.7b recibir', 'un solo trabajo, con la suma de las opciones', '1 true true true true', `${summed.length} ${summed[0]?.options?.photos} ${summed[0]?.options?.videos} ${summed[0]?.options?.audios} ${summed[0]?.options?.details}`);
  const favReceived = record('4.7b recibir', 'lo marca favorito', '200', await call('PUT', `/workouts/${W1}/me`, { isFavorite: true }, X.token));
  check('4.7b recibir', 'el favorito, en lo recibido y no en el reparto', 'true 0 2', `${favReceived.body.me?.isFavorite} ${await total('SELECT COUNT(*) FROM userhorseworkout WHERE idUser = ?', [X.id])} ${await total('SELECT SUM(isFavorite) FROM workout_received WHERE idUser = ?', [X.id])}`);
  record('4.7b recibir', 'no puede comentarlo', '404 WORKOUT_NOT_FOUND', await call('PUT', `/workouts/${W1}/comments/me`, { id: randomUUID(), comments: 'no', isVisibleComments: 1 }, X.token));
  record('4.7b recibir', 'el Guest lo agrega (decisión 1)', '200', await ACCEPT(shareCode, G.token));
  await db.query("UPDATE userhorse SET accessType = 'Guest' WHERE idUser = ? AND idHorse = ?", [T.id, H]);
  check('4.7b recibir', 'si quien compartió pierde el permiso, queda solo lo del Owner (videos)', '1 false true', await call('GET', '/workouts/received', undefined, X.token).then((r) => `${r.body.received?.length} ${r.body.received?.[0]?.options?.photos} ${r.body.received?.[0]?.options?.videos}`));
  check('4.7b recibir', 'y al Guest, que solo tenía ese, se le va', 0, (await call('GET', '/workouts/received', undefined, G.token)).body.received?.length);
  await db.query("UPDATE userhorse SET accessType = 'Trainer' WHERE idUser = ? AND idHorse = ?", [T.id, H]);
  check('4.7b recibir', 'y vuelve con su permiso', 1, (await call('GET', '/workouts/received', undefined, G.token)).body.received?.length);
  const removed = record('4.7b recibir', '«Quitar de mi cuenta»', '200', await call('DELETE', `/workouts/${W1}/received`, undefined, X.token));
  const removedAgain = record('4.7b recibir', 'quitarlo otra vez', '200', await call('DELETE', `/workouts/${W1}/received`, undefined, X.token));
  check('4.7b recibir', 'la primera quita y la segunda no; la lista queda vacía', 'true false 0 0', `${removed.body.removed} ${removedAgain.body.removed} ${(await call('GET', '/workouts/received', undefined, X.token)).body.received?.length} ${await total('SELECT COUNT(*) FROM workout_received WHERE idUser = ?', [X.id])}`);
  record('4.7b recibir', 'un código que no existe', '404 SHARE_LINK_NOT_FOUND', await ME('A'.repeat(22), X.token));
  // El del Guest se queda: al borrar W1 (4.5) tiene que irse con él.

  // 05-PAGINAS § 7: la página del enlace, con el mismo código y sin sesión.
  const web = async (code, lang = 'es-CR') => {
    const response = await fetch(`${base}/w/${code}`, { headers: { 'accept-language': lang } });
    const html = await response.text();
    return { status: response.status, headers: response.headers, html, body: html };
  };
  const opened = record('página /w/', 'se abre sin sesión', '200', await web(shareCode));
  const shown = opened.html.replace(/data:[^"]+/g, '');
  check('página /w/', 'dice quién comparte y el caballo', 'true', shown.includes('te compartió un trabajo de Cert ') && shown.includes(run));
  check('página /w/', 'sus 3 parciales, del último al primero', '3 2 1', [...shown.matchAll(/<tr[^>]*><td>(\d)/g)].map((match) => match[1]).join(' '));
  check('página /w/', 'la foto pública sale y el audio privado no', 'true false', `${shown.includes(`<img src="${config.spaces.publicOrigin}/cert-a.jpg"`)} ${shown.includes('<audio')}`);
  check('página /w/', 'ni correo ni comentarios', 'false false', `${shown.includes('@example.invalid')} ${/Nota del|antes de borrar/.test(shown)}`);
  check('página /w/', 'sin caché, sin indexar y solo con archivos de nuestro bucket', 'no-store noindex, nofollow true', `${opened.headers.get('cache-control')} ${opened.headers.get('x-robots-tag')} ${(opened.headers.get('content-security-policy') ?? '').includes(`media-src ${config.spaces.publicOrigin};`)}`);
  check('página /w/', 'en inglés si el teléfono no está en español', 'true', (await web(shareCode, 'en-US')).html.includes('shared a workout of Cert '));
  for (const [name, code] of [['un código que no existe', 'A'.repeat(22)], ['un código mal copiado', 'abc']]) {
    const missing = await web(code);
    check('página /w/', `${name}: 404 con su página, sin decir por qué`, '404 true', `${missing.status} ${missing.html.includes('No encontramos este trabajo')}`);
  }

  // 4.5 Borrar.
  record('4.5 borrar', 'el Guest borra', '403 FORBIDDEN', await call('DELETE', `/workouts/${W2}`, undefined, G.token));
  record('4.5 borrar', 'otro Trainer borra el que no es suyo', '403 FORBIDDEN', await call('DELETE', `/workouts/${W1}`, undefined, T2.token));
  await call('PUT', `/workouts/${W1}/comments/me`, { id: randomUUID(), comments: 'antes de borrar', isVisibleComments: 1 }, O.token);
  const cursorDel = (await syncAll(O.token)).cursor;
  const del = record('4.5 borrar', 'el Trainer borra el suyo', '200', await call('DELETE', `/workouts/${W1}`, undefined, T.token));
  check('4.5 borrar', 'responde removed', 'true', del.body.removed);
  check('4.5 borrar', 'trabajo, lapsos, marcas y comentarios fuera', '0 0 0 0', [
    await total('SELECT COUNT(*) FROM workout WHERE id = ?', [W1]), await total('SELECT COUNT(*) FROM workouttime WHERE idWorkout = ?', [W1]),
    await total('SELECT COUNT(*) FROM userhorseworkout WHERE idWorkout = ?', [W1]), await total('SELECT COUNT(*) FROM workoutcomment WHERE idWorkout = ?', [W1]),
  ].join(' '));
  check('4.5 borrar', 'la copia de la baja guarda los 3 lapsos', 3, await total("SELECT MAX(JSON_LENGTH(payload->'$.laps')) FROM sync_tombstone WHERE entity = 'workout' AND entityId = ? AND payload IS NOT NULL", [W1]));
  check('4.5 borrar', 'una baja para cada uno de los 5 que lo veían', 5, await total("SELECT COUNT(DISTINCT idUser) FROM sync_tombstone WHERE entity = 'workout' AND entityId = ? AND idUser IS NOT NULL", [W1]));
  record('4.5 borrar', 'reintento', '200', await call('DELETE', `/workouts/${W1}`, undefined, T.token));
  await settle();
  const afterDel = (await syncAll(O.token, cursorDel)).changes;
  check('4.5 borrar', 'al Owner le llega la baja del trabajo', 'workout', afterDel.find((change) => change.kind === 'removed' && change.idWorkout === W1)?.reason);
  check('4.5 borrar', 'y ninguna baja de caballo ni de acceso (la corrección de Caballos)', '0', afterDel.filter((change) => change.kind === 'removed' && (change.reason === 'access' || change.reason === 'horse')).length);
  record('4.7 público', 'el trabajo borrado ya no se abre', '404 SHARE_LINK_NOT_FOUND', await call('GET', `/share-links/workout/${shareCode}`));
  check('página /w/', 'el trabajo borrado: la misma página de «no encontramos»', '404 true', await web(shareCode).then((page) => `${page.status} ${page.html.includes('No encontramos este trabajo')}`));
  check('4.7 público', 'y sus enlaces se fueron con él', 0, await total('SELECT COUNT(*) FROM shareworkout WHERE idWorkout = ?', [W1]));
  check('4.7b recibir', 'y lo recibido también', 0, await total('SELECT COUNT(*) FROM workout_received WHERE idWorkout = ?', [W1]));
  check('4.5 borrar', 'el caballo sigue en la bajada completa del Owner', 'true', (await syncAll(O.token)).changes.some((change) => change.kind === 'horse' && change.id === H));

  // 4.5b La baja del panel (007): pone `status = 0` y la fila se queda. Se usa su misma sentencia.
  const panelOff = (id, extra = '') => db.query(`UPDATE workout SET status = 0, updatedBy = ?${extra} WHERE id = ?`, [O.id, id]);
  const tombs = (id, what = 'COUNT(*)') => total(`SELECT ${what} FROM sync_tombstone WHERE entity = 'workout' AND entityId = ?`, [id]);
  // Lo que hace el API 1 al editar (workout.controller.js:1083): no toca `status`.
  const api1Edit = (id) => db.query("UPDATE workout SET trainer = 'api1', updatedBy = ?, lastAccessDate = CURRENT_TIMESTAMP WHERE id = ?", [O.id, id]);
  const P1 = wid(), P2 = wid(), P3 = wid(), P4 = wid();
  for (const id of [P1, P3, P4]) record('4.5b baja del panel', 'el Trainer crea un trabajo de ayer', '201', await call('PUT', `/workouts/${id}`, await NEW(1), T.token));
  record('4.5b baja del panel', 'X crea uno sin caballo', '201', await call('PUT', `/workouts/${P2}`, await NEW(1, { idHorse: null }), X.token));
  await api1Edit(P4);
  await db.query("UPDATE workouttime SET time = time, total = total, lap = IF(lap = '01', '1', lap) WHERE idWorkout = ?", [P4]);
  check('4.5b baja del panel', 'editar como el API 1 y tocar sus lapsos no anota ninguna baja', 0, await tombs(P4));
  await settle();
  const viewersP = { O, T, T2, G, B };
  const cursorP = {};
  for (const [name, user] of Object.entries({ ...viewersP, X })) cursorP[name] = (await syncAll(user.token)).cursor;
  await panelOff(P1);
  await panelOff(P2);
  check('4.5b baja del panel', 'la fila y sus 3 lapsos siguen en la base', '0 3', `${(await one('SELECT status FROM workout WHERE id = ?', [P1])).status} ${await total('SELECT COUNT(*) FROM workouttime WHERE idWorkout = ?', [P1])}`);
  check('4.5b baja del panel', 'una baja para cada uno de los 5 del caballo, sin copia', '5 5 0', `${await tombs(P1)} ${await tombs(P1, 'COUNT(DISTINCT idUser)')} ${await tombs(P1, 'COUNT(payload)')}`);
  await settle();
  const gone = [];
  for (const [name, user] of Object.entries(viewersP)) {
    const changes = (await syncAll(user.token, cursorP[name])).changes;
    gone.push(`${name}:${changes.find((change) => change.kind === 'removed' && change.idWorkout === P1)?.reason ?? 'nada'}`);
  }
  check('4.5b baja del panel', 'les llega la baja en la siguiente sincronización', 'O:workout T:workout T2:workout G:workout B:workout', gone.join(' '));
  const xGone = (await syncAll(X.token, cursorP.X)).changes.filter((change) => change.kind === 'removed').map((change) => change.idWorkout);
  check('4.5b baja del panel', 'sin caballo: solo a su creador, y a X nada del otro', `1 ${P2}`, `${await tombs(P2)} ${xGone.join()}`);
  check('4.5b baja del panel', 'un teléfono nuevo no lo baja', 'false', String(workoutIds((await syncAll(O.token)).changes).has(P1)));
  record('4.5b baja del panel', 'editarlo después', '404 WORKOUT_NOT_FOUND', await call('PUT', `/workouts/${P1}`, { baseVersion: await cur(P1), trainer: 'x' }, T.token));
  record('4.5b baja del panel', 'borrarlo después desde la app', '404 WORKOUT_NOT_FOUND', await call('DELETE', `/workouts/${P1}`, undefined, T.token));
  await panelOff(P1);
  await api1Edit(P1);
  check('4.5b baja del panel', 'darlo de baja otra vez o editarlo ya dado de baja no repite nada', 5, await tombs(P1));
  // Se recupera: vuelve después de su baja, también para quien no había sincronizado.
  await db.query('UPDATE workout SET status = 1 WHERE id = ?', [P1]);
  await settle();
  const back = (await syncAll(O.token, cursorP.O)).changes.filter((change) => change.idWorkout === P1 || change.id === P1).map((change) => change.kind);
  check('4.5b baja del panel', 'recuperado: primero la baja y después el trabajo', 'removed workout', back.join(' '));
  await panelOff(P1);
  check('4.5b baja del panel', 'y darlo de baja de nuevo vuelve a avisar a los 5', 10, await tombs(P1));
  await panelOff(P3, `, idHorse = '${H2}'`);
  check('4.5b baja del panel', 'de baja y de caballo a la vez: avisa a los 5 del caballo de antes', 5, await tombs(P3, 'COUNT(DISTINCT idUser)'));
  await db.query('DELETE FROM workout WHERE id = ?', [P3]);
  check('4.5b baja del panel', 'borrarlo de verdad después sigue funcionando, con su copia', '0 1', `${await total('SELECT COUNT(*) FROM workout WHERE id = ?', [P3])} ${await tombs(P3, 'COUNT(payload)')}`);

  // 7.5 La zona horaria (Luis, 8-Dic). La base guarda las fechas del acceso en su zona (EST, UTC−5, en el droplet). Con
  // desfase, la ventana compara la hora exacta; sin él, la de siempre. Cada caso cae del otro lado según lleve o no desfase.
  const accessAt = async (idUser, column, minutes) =>
    (await one(`SELECT DATE_FORMAT(${column} + INTERVAL ? MINUTE, '%Y-%m-%dT%H:%i:%s') AS d FROM userhorse WHERE idUser = ? AND idHorse = ?`, [minutes, idUser, H])).d;
  const dbOffset = await total('SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW())');
  info('7.5 zona horaria', 'desfase de la base, en minutos', dbOffset);
  const TZ1 = wid(), TZ2 = wid(), TZ3 = wid(), TZ4 = wid(), TZ5 = wid();
  // 30 min después del primer acceso del Guest, en un lugar 60 min al este de la base: en hora exacta, 30 min antes.
  const tz1 = record('7.5 zona horaria', 'el Owner crea uno con utcOffset', '201',
    await call('PUT', `/workouts/${TZ1}`, await NEW(0, { date: await accessAt(G.id, 'firstAccessAt', 30), utcOffset: dbOffset + 60 }), O.token));
  check('7.5 zona horaria', 'la respuesta trae el desfase', dbOffset + 60, tz1.body.workout?.utcOffset);
  check('7.5 zona horaria', 'y la base lo guarda', dbOffset + 60, (await one('SELECT utcOffset FROM workout WHERE id = ?', [TZ1])).utcOffset);
  // Lo mismo sin desfase: la regla de siempre lo deja dentro.
  record('7.5 zona horaria', 'el mismo, sin desfase', '201', await call('PUT', `/workouts/${TZ2}`, await NEW(0, { date: await accessAt(G.id, 'firstAccessAt', 30) }), O.token));
  // 30 min antes del primer acceso, en un lugar 60 min al oeste (Costa Rica frente a EST): en hora exacta, 30 min después.
  record('7.5 zona horaria', 'uno de Costa Rica, antes en reloj y después en hora exacta', '201',
    await call('PUT', `/workouts/${TZ3}`, await NEW(0, { date: await accessAt(G.id, 'firstAccessAt', -30), utcOffset: dbOffset - 60 }), O.token));
  // Del bloqueado: 30 min antes de su bloqueo en reloj, 30 min después en hora exacta.
  record('7.5 zona horaria', 'uno de Costa Rica junto al bloqueo', '201',
    await call('PUT', `/workouts/${TZ4}`, await NEW(0, { date: await accessAt(B.id, 'accessChangedAt', -30), utcOffset: dbOffset - 60 }), O.token));
  // En la misma zona de la base, la hora exacta da lo mismo que la regla de siempre.
  record('7.5 zona horaria', 'uno en la zona de la base, 30 min después del primer acceso', '201',
    await call('PUT', `/workouts/${TZ5}`, await NEW(0, { date: await accessAt(G.id, 'firstAccessAt', 30), utcOffset: dbOffset }), O.token));
  record('7.5 zona horaria', 'un desfase fuera de rango', '400 VALIDATION_FAILED', await call('PUT', `/workouts/${wid()}`, await NEW(1, { utcOffset: 841 }), O.token));
  record('7.5 zona horaria', 'un desfase con fracción', '400 VALIDATION_FAILED', await call('PUT', `/workouts/${wid()}`, await NEW(1, { utcOffset: -360.5 }), O.token));
  await settle();
  const gTz = workoutIds((await syncAll(G.token)).changes);
  check('7.5 zona horaria', 'Guest: no ve el de hora exacta anterior a su acceso, sí el mismo sin desfase', 'false true', `${gTz.has(TZ1)} ${gTz.has(TZ2)}`);
  check('7.5 zona horaria', 'Guest: ve el de Costa Rica, posterior en hora exacta', 'true', String(gTz.has(TZ3)));
  check('7.5 zona horaria', 'Guest: en la zona de la base, igual que siempre', 'true', String(gTz.has(TZ5)));
  const bTz = workoutIds((await syncAll(B.token)).changes);
  check('7.5 zona horaria', 'bloqueado: no ve el de Costa Rica, posterior a su bloqueo en hora exacta', 'false', String(bTz.has(TZ4)));
  const oTz = (await syncAll(O.token)).changes.find((change) => change.kind === 'workout' && change.id === TZ3);
  check('7.5 zona horaria', '/sync/changes trae el desfase', dbOffset - 60, oTz?.workout?.utcOffset);
  check('7.5 zona horaria', 'y null en el que no lo trae', 'null', String((await syncAll(O.token)).changes.find((change) => change.kind === 'workout' && change.id === TZ2)?.workout?.utcOffset));

  // La ventana crece: el Guest pasa a Owner y le llegan los trabajos viejos, aunque no cambiaron.
  const cursorG = (await syncAll(G.token)).cursor;
  await db.query("UPDATE userhorse SET accessType = 'Owner', registerDate = registerDate WHERE idUser = ? AND idHorse = ?", [G.id, H]);
  await settle();
  check('3 ventana', 'Guest → Owner: le llega el trabajo de hace 20 días', 'true', workoutIds((await syncAll(G.token, cursorG)).changes).has(W6));

  // Lo que preguntó Luis (8-Dic): el trabajo nuevo de un caballo compartido les llega a los demás en su próxima bajada, solo lo
  // nuevo; y a quien se le comparte el caballo después le bajan el caballo y los trabajos que ya tenía, con su cursor avanzado.
  const WX = wid();
  record('3 sincronía', 'X, sin acceso al caballo, crea uno sin caballo (su cursor avanza)', '201', await call('PUT', `/workouts/${WX}`, { baseVersion: 0, date: await daysAgo(1), laps: LAPS }, X.token));
  await settle();
  const before = { O: (await syncAll(O.token)).cursor, T2: (await syncAll(T2.token)).cursor, X: (await syncAll(X.token)).cursor };
  check('3 sincronía', 'el cursor de X ya no está vacío', 'true', String(Boolean(before.X)));
  const W8 = wid();
  record('3 sincronía', 'el Trainer crea un trabajo de ayer en el caballo compartido', '201', await call('PUT', `/workouts/${W8}`, await NEW(1), T.token));
  await settle();
  const nextO = workoutIds((await syncAll(O.token, before.O)).changes);
  const nextT2 = workoutIds((await syncAll(T2.token, before.T2)).changes);
  check('3 sincronía', 'al Owner y al otro Trainer les llega en la próxima bajada, y nada viejo', 'true true false', `${nextO.has(W8)} ${nextT2.has(W8)} ${nextO.has(W6)}`);
  await grant(X.id, H, 'Trainer', 0);
  await settle();
  const xChanges = (await syncAll(X.token, before.X)).changes;
  check('3 sincronía', 'compartido después: a X le bajan el caballo, el trabajo viejo y el nuevo', 'true true true', `${xChanges.some((change) => change.kind === 'horse' && change.id === H)} ${workoutIds(xChanges).has(W6)} ${workoutIds(xChanges).has(W8)}`);

  // Tiempos, mediana de 5, con las mismas operaciones que la línea de base del API 1 (compare-v1/workouts.mjs).
  const timed = async (fn) => { const ms = []; for (let i = 0; i < 5; i++) ms.push((await fn(i)).ms); return Math.round(median(ms)); };
  info('tiempos', 'crear con 3 lapsos (PUT /workouts/:id)', `${await timed(async () => call('PUT', `/workouts/${wid()}`, await NEW(3), O.token))} ms`);
  info('tiempos', 'editar (PUT /workouts/:id)', `${await timed(async () => call('PUT', `/workouts/${W2}`, { baseVersion: await cur(W2), trainer: `t${randomUUID().slice(0, 4)}` }, O.token))} ms`);
  info('tiempos', 'favorito (PUT /workouts/:id/me)', `${await timed((i) => call('PUT', `/workouts/${W2}/me`, { isFavorite: i % 2 === 0 }, O.token))} ms`);
  info('tiempos', 'borrar (DELETE /workouts/:id)', `${await timed(async () => { const id = wid(); await call('PUT', `/workouts/${id}`, await NEW(3), O.token); return call('DELETE', `/workouts/${id}`, undefined, O.token); })} ms`);

  // La descarga completa del que más ve, dentro del proceso y solo leyendo: el mismo usuario que la línea de base del API 1.
  const heavy = await one(`SELECT u.id, COUNT(DISTINCT w.id) n FROM user u JOIN userhorse uh ON uh.idUser = u.id JOIN workout w ON w.idHorse = uh.idHorse AND w.status = 1
                           WHERE u.status = 1 AND u.email NOT LIKE 'cert-%' GROUP BY u.id ORDER BY n DESC LIMIT 1`);
  const { AuthRepository } = await import('../dist/modules/auth/auth.repository.js');
  const users = new AuthRepository(db);
  const workouts = new WorkoutsService(users, new WorkoutsRepository(db));
  const sync = new HorsesService(users, new HorsesRepository(db), config.publicBaseUrl, Date.now, [workouts]);
  const download = async () => {
    const started = performance.now();
    let cursor, pages = 0, count = 0, bytes = 0, laps = 0;
    do {
      const page = await sync.changes(heavy.id, { limit: 200, ...(cursor ? { cursor } : {}) });
      pages++; bytes += JSON.stringify(page).length;
      for (const change of page.changes) if (change.kind === 'workout') { count++; laps += change.laps.length; }
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    } while (pages < 100);
    return { ms: performance.now() - started, pages, count, bytes, laps };
  };
  const runs = [];
  for (let i = 0; i < 5; i++) runs.push(await download());
  info('tiempos', 'descarga completa del que más ve (/sync/changes, páginas de 200, sin HTTP)', `${runs[0].count} trabajos, ${runs[0].laps} lapsos, ${runs[0].pages} páginas, ${Math.round(runs[0].bytes / 1024)} KB, mediana ${Math.round(median(runs.map((r) => r.ms)))} ms`);

  const othersAfter = await fingerprints();
  for (const table of Object.keys(othersBefore)) check('Otros usuarios', `${table}: filas/huella sin cambios`, othersBefore[table], othersAfter[table]);
} finally {
  const when = async (list, sql) => { if (list.length > 0) await db.query(sql, [list]); };
  await when(mine.workouts, 'DELETE FROM workout_received WHERE idWorkout IN (?)');
  await when(mine.users, 'DELETE FROM workout_received WHERE idUser IN (?)');
  await when(mine.workouts, 'DELETE FROM shareworkout WHERE idWorkout IN (?)');
  await when(mine.workouts, 'DELETE FROM userhorseworkout WHERE idWorkout IN (?)');
  await when(mine.workouts, 'DELETE FROM workout WHERE id IN (?)');
  await when(mine.users, 'DELETE FROM workout WHERE createdBy IN (?)');
  await when(mine.horses, 'DELETE FROM userhorseworkout WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM sharehorse WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM userhorse WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM horse WHERE id IN (?)');
  await when(mine.users, 'DELETE FROM sync_tombstone WHERE idUser IN (?)');
  await when(mine.horses, 'DELETE FROM sync_tombstone WHERE idHorse IN (?)');
  await when(mine.workouts, 'DELETE FROM sync_tombstone WHERE entityId IN (?)');
  await db.query("DELETE FROM user WHERE email LIKE ? AND email LIKE '%@example.invalid'", [`cert-${run}-%`]);
  console.log(`Limpieza: cuentas cert-* que quedan: ${await total("SELECT COUNT(*) FROM user WHERE email LIKE 'cert-%@example.invalid'")}.`);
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
for (const result of results) console.log(`| ${result.section} | ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} casos correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
