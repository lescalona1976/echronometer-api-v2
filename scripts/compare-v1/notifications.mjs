// La bandeja: el API 1 frente al API 2.0, con las mismas filas (docs/api_v2/08-AVISOS.md, § 5; precedente:
// api_eauction_v2/scripts/compare-v1/notifications.mjs).
//
//   1. scripts/tunnel.sh (o un túnel propio al 33306)
//   2. V1_JWT_KEY=<32+> node scripts/compare-v1/run-v1.mjs ~/Development/APIs/compare/api_echronometer_v1   (puerto 4901)
//   3. npm run build && V1_JWT_KEY=<la misma> node scripts/compare-v1/notifications.mjs
//
// - Solo echronometer_test. Una cuenta `cert-…@example.invalid` con 60 avisos sembrados (las formas reales del payload); el API 1 la
//   lee con un token firmado con la llave de la copia (checkauth.js); el API 2.0 corre aquí mismo, compilado (dist/).
// - Compara fila por fila la primera página (50) y los totales, y anota lo que el API 1 hace mal (leer al revés, borrar con 500).
// - Mediana de 5 llamadas de cada lado (con la latencia del túnel). Todo lo creado se borra al final.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { createApp } from '../../dist/app.js';
import { loadConfig } from '../../dist/core/config.js';
import { createDb } from '../../dist/core/db.js';
import { V1, call, median } from './lib.mjs';

const TEST_DB = 'echronometer_test';
process.loadEnvFile('.env');
const KEY = process.env.V1_JWT_KEY;
if (!KEY || KEY.length < 32) throw new Error('Set V1_JWT_KEY, the same one run-v1.mjs uses');
const config = loadConfig();
if (config.db.name !== TEST_DB) throw new Error(`Refusing to compare against ${config.db.name}`);
if (config.mail.enabled || config.push.enabled) throw new Error('Refusing with real mail or push enabled');
const db = createDb(config.db);
const one = async (sql, v = []) => (await db.query(sql, v))[0][0];
const total = async (sql, v = []) => Number(Object.values(await one(sql, v))[0]);

const mailer = { async sendVerificationCode() { return true; }, async sendWelcome() {}, async sendPasswordReset() { return true; }, async sendSupport() { return true; } };
const app = createApp({ logger: pino({ level: 'silent' }), db, config, mailer, push: { async send() { return { sent: 0, failed: 0 }; } } });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const V2 = `http://127.0.0.1:${server.address().port}`;

const b64 = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
function token1(id) {
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ id, iat: now, exp: now + 3600 })}`;
  return `${head}.${createHmac('sha256', KEY).update(head).digest('base64url')}`;
}

// El instante en la hora de Nueva York, como «2026-12-11 21:46:38» (sv-SE da ese formato).
const NY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const newYork = (iso) => NY.format(new Date(iso));

const results = [];
const check = (section, name, expected, actual) =>
  results.push({ section, name, expected: String(expected), got: String(actual), ok: String(actual) === String(expected) });
const timings = [];

const run = randomUUID().slice(0, 8);
const PASSWORD = 'Cert-Passw0rd';
const md5 = (value) => createHash('md5').update(value).digest('hex');
const idUser = randomUUID();
const nid = (i) => `notif_cmp-${run}-${String(i).padStart(2, '0')}`;
let created = false;
try {
  await db.query(
    `INSERT INTO user (id, firstName, lastName, email, password, password_type, phoneNumber, language, emailVerified, status, emailGraceUntil)
     VALUES (?, 'Cmp', 'Cert', ?, ?, 'md5', '555', 'es', 1, 1, NOW() + INTERVAL 7 DAY)`,
    [idUser, `cert-${run}-cmp@example.invalid`, md5(PASSWORD)],
  );
  created = true;
  const login = await call(V2, '/auth/login', { body: { email: `cert-${run}-cmp@example.invalid`, password: PASSWORD, deviceId: `cert-${run}`, platform: 'android', deviceBrand: 'Certify', deviceModel: 'Script', appVersion: '2.5.0+250', osVersion: '15' } });
  if (login.status !== 200) throw new Error(`v2 login ${login.status}`);
  const t2 = login.json.token;
  const t1 = token1(idUser);

  // 60 avisos, uno por minuto hacia atrás: hechos, agendados y del panel; 10 leídos (status 1).
  for (let i = 0; i < 60; i++) {
    const payload = i % 3 === 0 ? { typeElement: 'new_workout', workoutId: `w${i}`, idHorse: 'h1', horseName: 'Cmp Horse' }
      : i % 3 === 1 ? { typeElement: 'schedule_workout', workoutId: `s${i}`, idHorse: 'h1', horseName: 'Cmp Horse' }
        : { type: 'manual_notification', sentBy: 'x', imageUrl: '' };
    await db.query(
      `INSERT INTO notification (idUser, idNotification, title, body, payload, token, registerDate, lastAccessDate, status)
       VALUES (?, ?, ?, ?, ?, '', NOW() - INTERVAL ? MINUTE, NOW() - INTERVAL ? MINUTE, ?)`,
      [idUser, nid(i), `Title ${i}`, `Body ${i}`, JSON.stringify(payload), i, i, i < 10 ? 1 : 0],
    );
  }

  // La lista: primera página de 50 de cada lado.
  const v1 = await call(V1, '/api/user/fetchallnotifications', { token: t1, body: { idUser, page: 1, limit: 50 } });
  const v2 = await call(V2, '/notifications', { method: 'GET', token: t2 });
  check('Lista', 'estado', '200 200', `${v1.status} ${v2.status}`);
  check('Lista', 'total', `${v1.json.total}`, v2.json.total);
  check('Lista', 'tamaño de página y filas', '50 50', `${v2.json.pageSize} ${v2.json.data.length}`);
  check('Lista', 'el mismo orden (idNotification)', v1.json.data.map((r) => r.idNotification).join(','), v2.json.data.map((r) => r.id).join(','));
  let fields = 0;
  let diffs = 0;
  const examples = [];
  for (const [index, a] of v1.json.data.entries()) {
    const b = v2.json.data[index];
    const pairs = [
      ['title', a.title, b.title],
      ['body', a.body, b.body],
      ['payload', JSON.stringify(JSON.parse(a.payload)), JSON.stringify(b.data)],
      ['status/read', Number(a.status) === 1, b.read],
      // El API 1 da `registerDate` como texto, en la hora del servidor (Nueva York, `dateStrings: true`); el 2.0, el instante en
      // UTC. Se compara pasando el del 2.0 a la hora de Nueva York.
      ['registerDate/sentAt', a.registerDate, newYork(b.sentAt)],
    ];
    for (const [name, x, y] of pairs) {
      fields++;
      if (String(x) !== String(y)) {
        diffs++;
        if (examples.length < 3) examples.push(`${name}: ${x} ≠ ${y}`);
      }
    }
  }
  check('Lista', `campos comparados fila por fila (${fields})`, '0 diferencias', `${diffs} diferencias${examples.length ? ` (${examples.join('; ')})` : ''}`);

  // El contador: el API 1 cuenta `status = isNew`; para las no leídas, isNew 0.
  const c1 = await call(V1, '/api/user/fetchtotalnotification', { token: t1, body: { idUser, isNew: 0 } });
  const c2 = await call(V2, '/notifications/unread-count', { method: 'GET', token: t2 });
  check('Contador', 'no leídas (API 1 isNew 0 = API 2.0 unread)', `${c1.json.total}`, c2.json.unread);
  check('Contador', 'son las 50 sembradas sin leer', '50', c2.json.unread);

  // Lo que hace mal el API 1, medido: leer como la 2.3.1 (isNew 0) deja status 0; borrar da 500 y no borra.
  const s1 = await call(V1, '/api/user/setstatusnotification', { method: 'PUT', token: t1, body: { idUser, idNotification: nid(20), isNew: 0, isMarkAll: false } });
  // Responde 200 (mysql2 cuenta las filas encontradas, no las cambiadas): la 2.3.1 cree que quedó leída, y sigue en 0.
  check('API 1', 'leer como la 2.3.1 (isNew 0): 200 y sigue sin leer', '200 0', `${s1.status} ${await total('SELECT status FROM notification WHERE idNotification = ?', [nid(20)])}`);
  const d1 = await call(V1, '/api/user/deletenotification', { method: 'DELETE', token: t1, body: { idUser, idNotification: nid(21) } });
  check('API 1', 'borrar: 500 y la fila sigue', '500 1', `${d1.status} ${await total('SELECT COUNT(*) FROM notification WHERE idNotification = ?', [nid(21)])}`);
  const r2 = await call(V2, `/notifications/${nid(20)}/read`, { token: t2 });
  check('API 2.0', 'leer: 204 y queda leída (status 1)', '204 1', `${r2.status} ${await total('SELECT status FROM notification WHERE idNotification = ?', [nid(20)])}`);
  const d2 = await call(V2, `/notifications/${nid(21)}`, { method: 'DELETE', token: t2 });
  check('API 2.0', 'borrar: 204, la fila sigue y queda archivada', '204 1 1', `${d2.status} ${await total('SELECT COUNT(*) FROM notification WHERE idNotification = ?', [nid(21)])} ${await total('SELECT archivedAt IS NOT NULL FROM notification WHERE idNotification = ?', [nid(21)])}`);

  // Tiempos: mediana de 5.
  for (const [label, fn] of [
    ['lista p1', () => [call(V1, '/api/user/fetchallnotifications', { token: t1, body: { idUser, page: 1, limit: 50 } }), call(V2, '/notifications', { method: 'GET', token: t2 })]],
    ['contador', () => [call(V1, '/api/user/fetchtotalnotification', { token: t1, body: { idUser, isNew: 0 } }), call(V2, '/notifications/unread-count', { method: 'GET', token: t2 })]],
  ]) {
    const a = [];
    const b = [];
    for (let i = 0; i < 5; i++) {
      const [x, y] = fn();
      a.push((await x).ms);
      b.push((await y).ms);
    }
    timings.push(`${label}: API 1 ${median(a).toFixed(0)} ms, API 2.0 ${median(b).toFixed(0)} ms`);
  }
} catch (error) {
  console.error(error);
  results.push({ section: 'Error', name: String(error?.message ?? error), expected: '—', got: '—', ok: false });
} finally {
  if (created) {
    await db.query('DELETE FROM notification WHERE idUser = ?', [idUser]);
    await db.query("DELETE FROM user WHERE id = ? AND email LIKE '%@example.invalid'", [idUser]);
  }
  console.log(`Limpieza: cuentas cert-* que quedan: ${await total("SELECT COUNT(*) FROM user WHERE email LIKE 'cert-%@example.invalid'")}; avisos de la corrida: ${await total('SELECT COUNT(*) FROM notification WHERE idNotification LIKE ?', [`notif_cmp-${run}-%`])}.`);
  server.close();
  await db.end();
}

const failed = results.filter((result) => !result.ok);
console.log('| Sección | Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|---|');
for (const result of results) console.log(`| ${result.section} | ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
for (const line of timings) console.log(`Tiempos (mediana de 5): ${line}`);
console.log(`\n${results.length - failed.length}/${results.length} casos correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
