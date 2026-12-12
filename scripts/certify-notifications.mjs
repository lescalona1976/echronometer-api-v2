// Certificación de la bandeja (08-AVISOS; tramo 3c, 11-Dic-2026) contra echronometer_test, con la migración 005 aplicada.
//
// Uso:  npm run build && node scripts/certify-notifications.mjs
//
// - Levanta el API compilado (dist/) en un puerto libre, contra la base del .env, y lo llama por HTTP, como certify-files.mjs.
// - Crea sus cuentas (`cert-…@example.invalid`) y les siembra avisos con las tres formas reales de `payload` (trabajo hecho,
//   agendado y el envío manual del panel) más uno ilegible y uno desconocido. Al final borra las cuentas (la tabla tiene llave en
//   cascada) y sus filas.
// - Prueba en la base real lo que las pruebas unitarias simulan: la hora en UTC desde la de Nueva York, `status`, `archivedAt`,
//   el lote todo o nada con FOR UPDATE, que la 2.3.1 sigue leyendo igual, y que lo de los demás no cambia.
import { createHash, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';

const TEST_DB = 'echronometer_test';
process.loadEnvFile('.env');
const config = loadConfig();
if (config.db.name !== TEST_DB) throw new Error(`Refusing to certify against ${config.db.name}`);
if (config.mail.enabled || config.push.enabled) throw new Error('Refusing to certify with real mail or push enabled');

const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);
const one = async (sql, values = []) => (await db.query(sql, values))[0][0];
const total = async (sql, values = []) => Number(Object.values(await one(sql, values))[0]);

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
const mine = { users: [] };
const nid = (label) => `notif_cert-${run}-${label}`;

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

// Las tres formas reales del payload (llaves medidas en producción el 11-Dic), más una ilegible y una desconocida.
const PAYLOADS = {
  done: (i) => JSON.stringify({ typeElement: 'new_workout', workoutId: `w${i}`, idHorse: 'h1', horseName: 'Cert Horse', executedDate: '2026-12-11T09:20:00', executedBy: 'x', executedByName: 'Cert Trainer', ...(i % 5 === 0 ? { imageUrl: 'https://eworkoutspace.sfo3.digitaloceanspaces.com/cert.jpg' } : {}) }),
  scheduled: (i) => JSON.stringify({ typeElement: 'schedule_workout', workoutId: `s${i}`, idHorse: 'h1', horseName: 'Cert Horse', scheduledDate: '2026-12-18T08:30:00', scheduledBy: 'x', scheduledByName: 'Cert Trainer' }),
  panel: () => JSON.stringify({ type: 'manual_notification', sentBy: 'x', imageUrl: 'https://eworkoutspace.sfo3.digitaloceanspaces.com/panel.jpg' }),
  broken: () => 'not json',
  unknown: () => JSON.stringify({ typeElement: 'stream_start', workoutId: 'w0' }),
};
// i minutos atrás: el 0 es el más nuevo. Como el API 1 y el panel, con NOW() del servidor (hora de Nueva York).
async function seed(idUser, label, payload, minutesAgo, status = 0) {
  await db.query(
    `INSERT INTO notification (idUser, idNotification, title, body, payload, token, registerDate, lastAccessDate, status)
     VALUES (?, ?, 'Cert title', 'Cert body', ?, '', NOW() - INTERVAL ? MINUTE, NOW() - INTERVAL ? MINUTE, ?)`,
    [idUser, nid(label), payload, minutesAgo, minutesAgo, status],
  );
}

// Huella de `notification` sin las filas de esta corrida: lo de los demás no puede cambiar.
async function othersPrint() {
  const where = mine.users.length > 0 ? 'WHERE idUser NOT IN (?)' : '';
  const row = await one(
    `SELECT COUNT(*) AS n, BIT_XOR(CRC32(JSON_ARRAY(id, idUser, idNotification, title, body, payload, registerDate, lastAccessDate, status, archivedAt))) AS crc FROM notification ${where}`,
    mine.users.length > 0 ? [mine.users] : [],
  );
  return `${row.n}/${row.crc}`;
}

let before;
try {
  const A = await signedIn('owner');
  const B = await signedIn('other');
  const C = await signedIn('blocked');
  before = await othersPrint();

  // A: 53 avisos (20 hechos, 20 agendados, 10 del panel, 1 ilegible, 1 desconocido, 1 hecho leído). B: 2.
  let minute = 0;
  for (let i = 0; i < 20; i++) await seed(A.id, `a-done-${i}`, PAYLOADS.done(i), minute++);
  for (let i = 0; i < 20; i++) await seed(A.id, `a-sched-${i}`, PAYLOADS.scheduled(i), minute++);
  for (let i = 0; i < 10; i++) await seed(A.id, `a-panel-${i}`, PAYLOADS.panel(), minute++);
  await seed(A.id, 'a-broken', PAYLOADS.broken(), minute++);
  await seed(A.id, 'a-unknown', PAYLOADS.unknown(), minute++);
  await seed(A.id, 'a-read', PAYLOADS.done(99), minute++, 1);
  await seed(B.id, 'b-1', PAYLOADS.done(1), 0);
  await seed(B.id, 'b-2', PAYLOADS.done(2), 1);

  // Sesión y cuenta.
  record('Sesión', 'sin sesión: 401', '401 UNAUTHORIZED', await call('GET', '/notifications'));
  await db.query('UPDATE user SET status = 0 WHERE id = ?', [C.id]);
  record('Sesión', 'cuenta bloqueada: 403', '403 ACCOUNT_DISABLED', await call('GET', '/notifications', undefined, C.token));
  record('Sesión', 'la búsqueda de la 2.3.1 se retiró: 400', '400 VALIDATION_FAILED', await call('GET', '/notifications?searchKey=x', undefined, A.token));

  // La lista.
  const p1 = record('Lista', 'página 1', '200', await call('GET', '/notifications', undefined, A.token));
  check('Lista', 'total, sin leer, página y tamaño', '53 52 1 50', `${p1.body.total} ${p1.body.unread} ${p1.body.page} ${p1.body.pageSize}`);
  check('Lista', 'página 1: 50 avisos, el más nuevo primero', `50 ${nid('a-done-0')}`, `${p1.body.data.length} ${p1.body.data[0]?.id}`);
  const p2 = await call('GET', '/notifications?page=2', undefined, A.token);
  check('Lista', 'página 2: los 3 más viejos', [nid('a-broken'), nid('a-unknown'), nid('a-read')].join(','), p2.body.data.map((item) => item.id).join(','));
  const all = [...p1.body.data, ...p2.body.data];
  check('Lista', 'nada de otro usuario', '0', all.filter((item) => item.id.startsWith(nid('b-'))).length);
  const byType = all.reduce((acc, item) => ({ ...acc, [item.type]: (acc[item.type] ?? 0) + 1 }), {});
  check('Lista', 'tipos: 21 hechos, 20 agendados, 12 general (panel, ilegible, desconocido)', 'general:12 new_workout:21 schedule_workout:20',
    Object.entries(byType).sort().map(([k, v]) => `${k}:${v}`).join(' '));
  const panel = all.find((item) => item.id === nid('a-panel-0'));
  check('Lista', 'el del panel: general, con su foto y su texto tal cual', 'general https://eworkoutspace.sfo3.digitaloceanspaces.com/panel.jpg Cert title',
    `${panel?.type} ${panel?.photoUrl} ${panel?.title}`);
  const broken = all.find((item) => item.id === nid('a-broken'));
  check('Lista', 'payload ilegible: general, sin data', 'general null', `${broken?.type} ${broken?.data}`);
  const photo = all.find((item) => item.id === nid('a-done-5'));
  check('Lista', 'hecho con foto pública: photoUrl y data.workoutId', 'https://eworkoutspace.sfo3.digitaloceanspaces.com/cert.jpg w5', `${photo?.photoUrl} ${photo?.data?.workoutId}`);
  // La hora: lo que dice MySQL en UTC, igual que lo que devuelve el API.
  const utc = await one("SELECT DATE_FORMAT(CONVERT_TZ(registerDate, @@session.time_zone, '+00:00'), '%Y-%m-%dT%H:%i:%s') AS t FROM notification WHERE idNotification = ?", [nid('a-done-0')]);
  const latest = all.find((item) => item.id === nid('a-done-0'));
  check('Lista', 'sentAt en UTC (la base está en la hora de Nueva York)', `${utc.t}.000Z`, latest?.sentAt);
  check('Lista', 'leído según status', 'true false', `${all.find((item) => item.id === nid('a-read'))?.read} ${latest?.read}`);
  const count = await call('GET', '/notifications/unread-count', undefined, A.token);
  check('Contador', 'unread-count = las de status 0 sin archivar', '52', count.body.unread);

  // Leer.
  record('Leer', 'el mío: 204', '204', await call('POST', `/notifications/${nid('a-done-0')}/read`, undefined, A.token));
  check('Leer', 'en la base: status 1', '1', await total('SELECT status FROM notification WHERE idNotification = ?', [nid('a-done-0')]));
  record('Leer', 'otra vez: 204, sin cambio', '204', await call('POST', `/notifications/${nid('a-done-0')}/read`, undefined, A.token));
  record('Leer', 'el de otro usuario: 404', '404 NOTIFICATION_NOT_FOUND', await call('POST', `/notifications/${nid('b-1')}/read`, undefined, A.token));
  check('Leer', 'el de otro sigue sin leer', '0', await total('SELECT status FROM notification WHERE idNotification = ?', [nid('b-1')]));
  record('Leer', 'uno que no existe: 404', '404 NOTIFICATION_NOT_FOUND', await call('POST', `/notifications/${nid('nope')}/read`, undefined, A.token));

  // Archivar, recuperar y el lote.
  record('Archivar', 'DELETE archiva: 204', '204', await call('DELETE', `/notifications/${nid('a-sched-0')}`, undefined, A.token));
  const archivedRow = await one('SELECT COUNT(*) AS n, MAX(archivedAt IS NOT NULL) AS a FROM notification WHERE idNotification = ?', [nid('a-sched-0')]);
  check('Archivar', 'la fila sigue y queda archivada', '1 1', `${archivedRow.n} ${archivedRow.a}`);
  const firstArchive = await one('SELECT archivedAt FROM notification WHERE idNotification = ?', [nid('a-sched-0')]);
  await call('DELETE', `/notifications/${nid('a-sched-0')}`, undefined, A.token);
  check('Archivar', 'archivar otra vez conserva la primera hora', String(firstArchive.archivedAt), String((await one('SELECT archivedAt FROM notification WHERE idNotification = ?', [nid('a-sched-0')])).archivedAt));
  const active = await call('GET', '/notifications', undefined, A.token);
  const archived = await call('GET', '/notifications?archived=true', undefined, A.token);
  check('Archivar', 'activas 52, archivadas 1 (la archivada)', `52 1 ${nid('a-sched-0')} true`, `${active.body.total} ${archived.body.total} ${archived.body.data[0]?.id} ${archived.body.data[0]?.archived}`);
  check('Archivar', 'el contador no cuenta la archivada', '50', active.body.unread);
  record('Archivar', 'el de otro: 404', '404 NOTIFICATION_NOT_FOUND', await call('DELETE', `/notifications/${nid('b-1')}`, undefined, A.token));
  record('Recuperar', 'restore: 204', '204', await call('POST', `/notifications/${nid('a-sched-0')}/restore`, undefined, A.token));
  check('Recuperar', 'archivedAt vuelve a NULL', '0', await total('SELECT archivedAt IS NOT NULL FROM notification WHERE idNotification = ?', [nid('a-sched-0')]));
  record('Lote', 'con uno de otro: 404', '404 NOTIFICATION_NOT_FOUND', await call('POST', '/notifications/archive', { ids: [nid('a-sched-1'), nid('b-2')] }, A.token));
  check('Lote', 'todo o nada: no archivó ninguno', '0', await total('SELECT COUNT(*) FROM notification WHERE idNotification IN (?) AND archivedAt IS NOT NULL', [[nid('a-sched-1'), nid('b-2')]]));
  const batch = record('Lote', 'tres míos (uno repetido)', '200', await call('POST', '/notifications/archive', { ids: [nid('a-sched-1'), nid('a-sched-2'), nid('a-sched-1'), nid('a-sched-3')] }, A.token));
  check('Lote', 'archivados y sin leer', '3 48', `${batch.body.archived} ${batch.body.unread}`);
  record('Lote', 'vacío: 400', '400 VALIDATION_FAILED', await call('POST', '/notifications/archive', { ids: [] }, A.token));

  // Marcar todas: solo las activas.
  const readAll = record('Marcar todas', 'read-all', '200', await call('POST', '/notifications/read-all', undefined, A.token));
  check('Marcar todas', 'actualizadas y sin leer', '48 0', `${readAll.body.updated} ${readAll.body.unread}`);
  check('Marcar todas', 'las archivadas siguen sin leer', '3', await total('SELECT COUNT(*) FROM notification WHERE idUser = ? AND archivedAt IS NOT NULL AND status = 0', [A.id]));
  check('Marcar todas', 'las de otro usuario no cambian', '2', await total('SELECT COUNT(*) FROM notification WHERE idUser = ? AND status = 0', [B.id]));

  // La 2.3.1 sigue leyendo igual: la consulta de fetchAllNotifications del API 1 (user.controller.js, droplet) sobre las mismas filas.
  const [v1Rows] = await db.query(
    'SELECT id, idUser, idNotification, title, body, payload, token, registerDate, lastAccessDate, status FROM notification WHERE idUser = ? ORDER BY registerDate DESC LIMIT ? OFFSET ?',
    [A.id, 200, 0],
  );
  check('2.3.1', 'la consulta del API 1 ve las 53, también las archivadas, sin la columna nueva', '53 false', `${v1Rows.length} ${'archivedAt' in (v1Rows[0] ?? {})}`);
  check('2.3.1', 'lo leído en la 2.5 queda en status 1 para la 2.3.1', '50', v1Rows.filter((row) => Number(row.status) === 1).length);

  check('Otros usuarios', 'notification: filas/huella sin cambios', before, await othersPrint());
} catch (error) {
  console.error(error);
  results.push({ section: 'Error', name: String(error?.message ?? error), expected: '—', got: '—', ok: false });
} finally {
  if (mine.users.length > 0) await db.query('DELETE FROM notification WHERE idUser IN (?)', [mine.users]);
  await db.query("DELETE FROM user WHERE email LIKE ? AND email LIKE '%@example.invalid'", [`cert-${run}-%`]);
  console.log(`Limpieza: cuentas cert-* que quedan: ${await total("SELECT COUNT(*) FROM user WHERE email LIKE 'cert-%@example.invalid'")}; avisos de la corrida: ${await total('SELECT COUNT(*) FROM notification WHERE idNotification LIKE ?', [`notif_cert-${run}-%`])}.`);
  if (before) console.log(`Huella de los demás tras limpiar: ${(await othersPrint()) === before ? 'igual' : 'CAMBIÓ'}.`);
  server.close();
  await db.end();
}

const failed = results.filter((result) => !result.ok);
console.log('| Sección | Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|---|');
for (const result of results) console.log(`| ${result.section} | ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} casos correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
