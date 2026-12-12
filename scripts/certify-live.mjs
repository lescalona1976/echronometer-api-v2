// Certificación de la transmisión en vivo (09-EN_VIVO) contra echronometer_test.
//
// Uso:  npm run build && node scripts/certify-live.mjs            con el almacén de archivos simulado: no sale nada a Spaces
//                        node scripts/certify-live.mjs --spaces   además sube, copia y borra en el bucket real, solo bajo
//                                                                 `app/qa-v2/`; solo con el sí de Luis
//
// - Necesita la migración 006 (scripts/check-006.mjs verify). Mismo molde que certify-workouts.mjs: levanta el API compilado en un
//   puerto libre, crea sus cuentas (`cert-…@example.invalid`), dos caballos y un trabajo, y lo borra todo al final.
// - Prueba lo que las pruebas unitarias no pueden: dos envíos a la vez, el reloj medido por la base, los permisos en la consulta,
//   el tope de archivos, las llaves en cascada y que lo de los demás no cambia.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { pino } from 'pino';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';

const TEST_DB = 'echronometer_test';
const QA_PREFIX = 'app/qa-v2/';
const realSpaces = process.argv.includes('--spaces');
process.loadEnvFile('.env');
const config = loadConfig();
if (config.db.name !== TEST_DB) throw new Error(`Refusing to certify against ${config.db.name}`);
if (config.mail.enabled) throw new Error('Refusing to certify with real mail enabled');
if (!config.files.uploadPrefix.startsWith(QA_PREFIX)) throw new Error(`Refusing to upload outside ${QA_PREFIX}`);
if (realSpaces && config.spaces.deleteEnabled) throw new Error('Refusing to certify with SPACES_DELETE_ENABLED=true');

const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);
const one = async (sql, values = []) => (await db.query(sql, values))[0][0];
const total = async (sql, values = []) => Number(Object.values(await one(sql, values))[0]);

const mailer = { async sendVerificationCode() { return true; }, async sendWelcome() {}, async sendPasswordReset() { return true; }, async sendSupport() { return true; } };
// El push, siempre simulado.
const pushes = [];
const push = { async send(tokens, notice) { pushes.push({ tokens: [...tokens], notice }); return { sent: tokens.length, failed: 0 }; } };
// El bucket simulado: la prueba «sube» con `objects.set`.
const objects = new Map();
const deleted = [];
const fakeStore = {
  uploadsEnabled: true,
  publicUrl: (key) => `https://bucket.example.invalid/${key}`,
  presignPut: async (key) => `https://bucket.example.invalid/${key}`,
  head: async (key) => objects.get(key) ?? null,
  makePublic: async () => {},
  copyPublic: async (from, to) => { objects.set(to, objects.get(from)); },
  deleteKeys: async (keys) => { for (const key of keys) { objects.delete(key); deleted.push(key); } },
};
const app = createApp({ logger: pino({ level: 'silent' }), db, config, mailer, push, ...(realSpaces ? {} : { fileStore: fakeStore }) });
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
  return { status: response.status, body: parsed, ms: performance.now() - started };
}
function record(section, name, expected, got) {
  const code = got.body?.error?.code;
  const shown = code ? `${got.status} ${code}` : String(got.status);
  results.push({ section, name, expected, got: shown, ok: shown === expected });
  return got;
}
const check = (section, name, expected, actual) => results.push({ section, name, expected: String(expected), got: String(actual), ok: String(actual) === String(expected) });
const info = (section, name, value) => results.push({ section, name, expected: '—', got: String(value), ok: true });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values) => Math.round([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]);

const run = randomUUID().slice(0, 8);
const PASSWORD = 'Cert-Passw0rd';
const email = (label) => `cert-${run}-${label}@example.invalid`;
const mine = { users: [], horses: [], workouts: [] };
const uploaded = new Set();

async function signedIn(label) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO user (id, firstName, lastName, email, password, password_type, phoneNumber, language, emailVerified, status, emailGraceUntil)
     VALUES (?, ?, 'Cert', ?, ?, 'md5', '555', 'es', 1, 1, NOW() + INTERVAL 7 DAY)`,
    [id, label, email(label), createHash('md5').update(PASSWORD).digest('hex')],
  );
  mine.users.push(id);
  const login = await call('POST', '/auth/login', {
    email: email(label), password: PASSWORD, deviceId: `cert-${run}-${label}`, platform: 'android', deviceBrand: 'Certify',
    deviceModel: 'Script', appVersion: '2.5.0+250', osVersion: '15',
  });
  if (login.status !== 200) throw new Error(`Login failed for ${label}: ${login.status}`);
  const fid = `F${run}${label}${'0'.repeat(22)}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 22);
  const user = { id, token: login.body.token, fid };
  record('0', `${label} registra su token de push`, '200', await call('PUT', '/me/push-token', { fcmToken: fid }, user.token));
  return user;
}
async function grant(user, idHorse, accessType) {
  await db.query(
    `INSERT INTO userhorse (id, idUser, idHorse, accessType, isNew, isFavorite, createdBy, registerDate, firstAccessAt)
     VALUES (?, ?, ?, ?, 0, 0, ?, NOW() - INTERVAL 30 DAY, NOW() - INTERVAL 30 DAY)`,
    [randomUUID(), user.id, idHorse, accessType, user.id],
  );
}
// La huella de lo de los demás: las filas que no son de esta corrida.
async function fingerprints() {
  const { users, horses } = { users: [...mine.users, ''], horses: [...mine.horses, ''] };
  const out = {};
  for (const [table, columns, where, values] of [
    ['horse', 'id, name, version, updatedBy', 'id NOT IN (?)', [horses]],
    ['userhorse', 'id, accessType, version', 'idHorse NOT IN (?)', [horses]],
    ['workout', 'id, version, updatedBy', 'createdBy NOT IN (?)', [users]],
    ['notification', 'id, status', 'idUser NOT IN (?)', [users]],
    ['live', 'id, seq', 'createdBy NOT IN (?)', [users]],
  ]) {
    const row = await one(`SELECT COUNT(*) AS n, BIT_XOR(CRC32(CONCAT_WS('|', ${columns}))) AS crc FROM ${table} WHERE ${where}`, values);
    out[table] = `${row.n}/${row.crc}`;
  }
  return out;
}

let seq = 0;
const shot = (horses, extra = {}) => ({
  seq: ++seq, phase: 'ready', distance: '05 Furlongs', surface: 'Dirt', customColor: '4292518432', elapsedMs: 0, horses: horses.map((idHorse) => ({ idHorse })), ...extra,
});
const liveRow = (id) => one('SELECT * FROM live WHERE id = ?', [id]);

try {
  const othersBefore = await fingerprints();
  const O = await signedIn('owner'), T = await signedIn('trainer'), G = await signedIn('guest'), B = await signedIn('blocked'), X = await signedIn('outsider');
  const H1 = randomUUID(), H2 = randomUUID(), W = randomUUID();
  mine.horses.push(H1, H2);
  for (const [id, name] of [[H1, 'Uno'], [H2, 'Dos']]) record('0', `el Owner crea ${name}`, '201', await call('PUT', `/horses/${id}`, { baseVersion: 0, name: `Cert ${name}`, gender: 'mare' }, O.token));
  record('1 abrir', 'sin nadie más en el caballo', '409 LIVE_NO_AUDIENCE', await call('PUT', `/live/${randomUUID()}`, shot([H1]), O.token));
  check('1 abrir', 'y no queda ninguna fila', 0, await total('SELECT COUNT(*) FROM live WHERE createdBy = ?', [O.id]));
  await grant(T, H1, 'Trainer'); await grant(T, H2, 'Trainer'); await grant(G, H2, 'Guest'); await grant(B, H1, 'Blocked');

  // 1. Abrir.
  const L = randomUUID();
  record('1 abrir', 'sin sesión', '401 UNAUTHORIZED', await call('PUT', `/live/${L}`, shot([H1])));
  record('1 abrir', 'el Guest no transmite', '403 FORBIDDEN', await call('PUT', `/live/${L}`, shot([H2]), G.token));
  record('1 abrir', 'el bloqueado tampoco', '403 ACCESS_BLOCKED', await call('PUT', `/live/${L}`, shot([H1]), B.token));
  record('1 abrir', 'un caballo ajeno', '404 HORSE_NOT_FOUND', await call('PUT', `/live/${L}`, shot([H1]), X.token));
  record('1 abrir', 'una clave de más', '400 VALIDATION_FAILED', await call('PUT', `/live/${L}`, { ...shot([H1]), idUser: T.id }, T.token));
  const workoutsBefore = await total('SELECT COUNT(*) FROM workout WHERE idHorse IN (?)', [mine.horses]);
  // Dos envíos de la misma transmisión nueva a la vez: una sola fila y un solo aviso por persona.
  const twins = await Promise.all([call('PUT', `/live/${L}`, shot([H1, H2]), T.token), call('PUT', `/live/${L}`, shot([H1, H2]), T.token)]);
  check('1 abrir', 'dos envíos a la vez: uno crea y el otro no falla', '200,201', twins.map((r) => r.status).sort().join());
  check('1 abrir', 'una sola transmisión', 1, await total('SELECT COUNT(*) FROM live WHERE id = ?', [L]));
  check('1 abrir', 'avisa a 2 (el Owner y el Guest), una vez', 2, twins.reduce((sum, r) => sum + r.body.notified, 0));
  await wait(1500);
  const noticeOf = (user) => pushes.filter((sent) => sent.tokens.includes(user.fid) && sent.notice.data.idLive === L);
  check('1 abrir', 'un push para cada uno, y ninguno al bloqueado, al ajeno ni a quien transmite', '1,1,0,0,0', [O, G, B, X, T].map((user) => noticeOf(user).length).join());
  check('1 abrir', 'el Owner lee los dos caballos', 'Cert Uno + Cert Dos, live', noticeOf(O)[0]?.notice.title);
  check('1 abrir', 'el Guest, solo el suyo', 'Cert Dos, live', noticeOf(G)[0]?.notice.title);
  check('1 abrir', 'no queda en la bandeja', 0, await total('SELECT COUNT(*) FROM notification WHERE idUser IN (?)', [mine.users]));
  check('1 abrir', 'no crea ningún trabajo', workoutsBefore, await total('SELECT COUNT(*) FROM workout WHERE idHorse IN (?)', [mine.horses]));

  // 2. Transmitir y mirar.
  const running = shot([H1, H2], { phase: 'running', distance: '02 Furlongs Plus', elapsedMs: 24600, laps: [12.4, 24.5], comments: 'Privado', weatherData: { temperature: 22, condition: 'clouds' } });
  record('2 mirar', 'el trainer manda dos lapsos', '200', await call('PUT', `/live/${L}`, running, T.token));
  await wait(2000);
  const seen = record('2 mirar', 'el Guest mira', '200', await call('GET', `/live/${L}`, undefined, G.token)).body;
  check('2 mirar', 've solo su caballo', 'Cert Dos', seen.live.horses.map((horse) => horse.name).join());
  check('2 mirar', 'lapsos con parcial y acumulado en ms', '12400/12400,12100/24500', seen.live.laps.map((lap) => `${lap.timeMs}/${lap.totalMs}`).join());
  check('2 mirar', 'el clima llega como objeto', 22, seen.live.weatherData?.temperature);
  check('2 mirar', 'el comentario privado no le llega', '', seen.live.comments);
  check('2 mirar', 'el reloj avanzó lo que pasó desde la foto', true, seen.live.elapsedMs === 24600 + seen.live.signalAgeMs && seen.live.signalAgeMs >= 2000 && seen.live.signalAgeMs < 8000);
  check('2 mirar', 'hay 1 mirando', 1, seen.viewers);
  const heard = await call('PUT', `/live/${L}`, { ...running, seq: ++seq, comments: 'A la vista', isVisibleComments: 1 }, T.token);
  check('2 mirar', 'quien transmite sabe que hay 1', 1, heard.body.viewers);
  check('2 mirar', 'el comentario visible sí llega', 'A la vista', (await call('GET', `/live/${L}`, undefined, G.token)).body.live.comments);
  const late = record('2 mirar', 'una foto vieja no pisa a la nueva', '200', await call('PUT', `/live/${L}`, { ...running, seq: 1, laps: [] }, T.token));
  check('2 mirar', 'applied: false y la base no cambia', `false/${seq}`, `${late.body.applied}/${(await liveRow(L)).seq}`);
  // Diez fotos que llegan en desorden: queda la del número más alto.
  const burst = Array.from({ length: 10 }, (_, index) => ({ ...running, seq: seq + index + 1, elapsedMs: 30000 + index }));
  seq += 10;
  const answers = await Promise.all(burst.toSorted(() => Math.random() - 0.5).map((body) => call('PUT', `/live/${L}`, body, T.token)));
  check('2 mirar', '10 fotos a la vez: ninguna falla', 10, answers.filter((r) => r.status === 200).length);
  check('2 mirar', 'y queda la última', `${seq}/30009`, await liveRow(L).then((row) => `${row.seq}/${row.elapsedMs}`));
  record('2 mirar', 'el bloqueado no mira', '404 LIVE_NOT_FOUND', await call('GET', `/live/${L}`, undefined, B.token));
  record('2 mirar', 'el ajeno tampoco', '404 LIVE_NOT_FOUND', await call('GET', `/live/${L}`, undefined, X.token));
  record('2 mirar', 'el Owner no escribe en la del trainer', '404 LIVE_NOT_FOUND', await call('PUT', `/live/${L}`, shot([H1]), O.token));
  const listed = async (user) => (await call('GET', '/live', undefined, user.token)).body.data.map((live) => `${live.id === L}:${live.mine}:${live.horses.length}`).join();
  check('2 mirar', 'GET /live: el trainer, la suya con sus dos caballos', 'true:true:2', await listed(T));
  check('2 mirar', 'GET /live: el Owner, los dos', 'true:false:2', await listed(O));
  check('2 mirar', 'GET /live: el Guest, uno', 'true:false:1', await listed(G));
  check('2 mirar', 'GET /live: el bloqueado y el ajeno, nada', '', `${await listed(B)}${await listed(X)}`);
  await db.query("UPDATE userhorse SET accessType = 'Blocked' WHERE idUser = ? AND idHorse = ?", [G.id, H2]);
  record('2 mirar', 'pierde el permiso mientras mira', '404 LIVE_NOT_FOUND', await call('GET', `/live/${L}`, undefined, G.token));
  await db.query("UPDATE userhorse SET accessType = 'Guest' WHERE idUser = ? AND idHorse = ?", [G.id, H2]);

  // 3. Sin señal.
  await db.query('UPDATE live SET receivedAt = NOW(3) - INTERVAL 11 MINUTE WHERE id = ?', [L]);
  const lost = (await call('GET', `/live/${L}`, undefined, G.token)).body.live;
  check('3 sin señal', 'a los 10 minutos se da por cerrada, con el reloj quieto', 'ended/timeout/30009', `${lost.status}/${lost.endReason}/${lost.elapsedMs}`);
  check('3 sin señal', 'y sale de GET /live', '', await listed(G));
  const back = record('3 sin señal', 'si el teléfono vuelve, sigue', '200', await call('PUT', `/live/${L}`, { ...running, seq: ++seq }, T.token));
  check('3 sin señal', 'sin avisar otra vez', 0, back.body.notified);
  check('3 sin señal', 'y está en vivo', 'live', (await call('GET', `/live/${L}`, undefined, G.token)).body.live.status);

  // 4. Los archivos.
  const size = 2048;
  async function sendFile(contentType) {
    const permit = await call('POST', '/files/uploads', { purpose: 'live', contentType, size, idLive: L }, T.token);
    if (permit.status !== 201) return permit;
    uploaded.add(permit.body.key);
    if (realSpaces) {
      const sent = await fetch(permit.body.upload.url, { method: 'PUT', headers: permit.body.upload.headers, body: randomBytes(size) });
      check('4 archivos', `Spaces acepta ${contentType}`, 200, sent.status);
    } else objects.set(permit.body.key, { size, contentType });
    return { permit, done: await call('POST', '/files/uploads/complete', { ticket: permit.body.ticket }, T.token) };
  }
  const photo = await sendFile('image/jpeg'), note = await sendFile('audio/mp4');
  record('4 archivos', 'la foto', '200', photo.done);
  record('4 archivos', 'la nota de voz', '200', note.done);
  record('4 archivos', 'confirmar otra vez no duplica', '200', await call('POST', '/files/uploads/complete', { ticket: photo.permit.body.ticket }, T.token));
  record('4 archivos', 'un video no va en vivo', '400 VALIDATION_FAILED', await sendFile('video/mp4'));
  record('4 archivos', 'quien mira no sube', '404 LIVE_NOT_FOUND', await call('POST', '/files/uploads', { purpose: 'live', contentType: 'image/jpeg', size, idLive: L }, G.token));
  const files = (await call('GET', `/live/${L}`, undefined, G.token)).body.files;
  check('4 archivos', 'a quien mira le llegan los dos, en orden', 'image/jpeg,audio/mp4', files.map((file) => file.type).join());
  if (realSpaces) check('4 archivos', 'y la foto se abre por su enlace', 200, (await fetch(files[0].filename)).status);

  // 5. Guardar: el cierre puede llegar antes que el trabajo.
  mine.workouts.push(W);
  record('5 guardar', 'cerrar con su trabajo', '200', await call('POST', `/live/${L}/end`, { reason: 'saved', workouts: [{ idHorse: H2, idWorkout: W }] }, T.token));
  const ended = async () => (await call('GET', `/live/${L}`, undefined, G.token)).body.live;
  let end = await ended();
  check('5 guardar', 'quien mira sabe cuál es, y que todavía no está', `ended/saved/${W}/false`, `${end.status}/${end.endReason}/${end.horses[0].idWorkout}/${end.horses[0].saved}`);
  const fromLive = (key, token = T.token) => call('POST', `/workouts/${W}/files/from-live`, { idLive: L, key, audience: 'team', moment: 'during' }, token);
  record('5 guardar', 'pasar la foto antes que el trabajo: la cola espera', '404 WORKOUT_NOT_FOUND', await fromLive(photo.permit.body.key));
  record('5 guardar', 'llega el trabajo', '201', await call('PUT', `/workouts/${W}`, { baseVersion: 0, idHorse: H2, date: '2026-12-12T06:45:00', utcOffset: -360, laps: [12.4, 24.5], distance: '05 Furlongs' }, T.token));
  check('5 guardar', 'ahora sí está', true, (await ended()).horses[0].saved);
  const both = await Promise.all([fromLive(photo.permit.body.key), fromLive(photo.permit.body.key)]);
  check('5 guardar', 'la foto pasa, también pedida dos veces a la vez', '200,200', both.map((r) => r.status).join());
  record('5 guardar', 'la nota pasa', '200', await fromLive(note.permit.body.key));
  const raw = (await one('SELECT media FROM workout WHERE id = ?', [W])).media;
  const media = typeof raw === 'string' ? JSON.parse(raw) : raw;
  for (const item of media) uploaded.add(item.key);
  check('5 guardar', 'el trabajo tiene los dos, una vez cada uno', 'image/jpeg,audio/mp4', media.map((item) => item.type).join());
  check('5 guardar', 'con clave propia, no la de la transmisión', true, media.every((item) => item.key.includes('/workout/')) && new Set(media.map((item) => item.key)).size === 2);
  if (realSpaces) check('5 guardar', 'la copia se abre por su enlace', 200, (await fetch(media[0].filename)).status);
  record('5 guardar', 'una clave que no está', '404 FILE_NOT_FOUND', await fromLive('app/qa-v2/nada.jpg'));
  record('5 guardar', 'el Guest no la pasa', '403 FORBIDDEN', await fromLive(photo.permit.body.key, G.token));
  record('5 guardar', 'cerrada, no se reabre', '409 LIVE_ENDED', await call('PUT', `/live/${L}`, shot([H1]), T.token));
  check('5 guardar', 'cerrar otra vez no cambia nada', false, (await call('POST', `/live/${L}/end`, { reason: 'discarded' }, T.token)).body.ended);

  // 6. Descartar y borrar.
  const L2 = randomUUID(), L3 = randomUUID();
  await call('PUT', `/live/${L2}`, shot([H1]), T.token);
  await db.query("INSERT INTO livefile (`key`, idLive, type) VALUES (?, ?, 'image/jpeg')", [`${QA_PREFIX}cert-${run}.jpg`, L2]);
  record('6 borrar', 'descartar', '200', await call('POST', `/live/${L2}/end`, { reason: 'discarded' }, T.token));
  check('6 borrar', 'sus archivos se van de la lista', 0, await total('SELECT COUNT(*) FROM livefile WHERE idLive = ?', [L2]));
  if (!realSpaces) check('6 borrar', 'y del almacén', true, deleted.includes(`${QA_PREFIX}cert-${run}.jpg`));
  await call('PUT', `/live/${L3}`, shot([H1, H2]), T.token);
  await call('GET', `/live/${L3}`, undefined, G.token);
  record('6 borrar', 'el Owner borra un caballo que está en vivo', '200', await call('DELETE', `/horses/${H1}`, undefined, O.token));
  check('6 borrar', 'se va de la transmisión y el otro sigue', H2, (await call('GET', `/live/${L3}`, undefined, G.token)).body.live.horses.map((horse) => horse.idHorse).join());
  await db.query('DELETE FROM user WHERE id = ?', [T.id]);
  check('6 borrar', 'al borrar la cuenta se van sus transmisiones, caballos, espectadores y archivos', '0,0,0,0',
    (await Promise.all([
      total('SELECT COUNT(*) FROM live WHERE id IN (?)', [[L, L2, L3]]),
      ...['livehorse', 'liveviewer', 'livefile'].map((table) => total(`SELECT COUNT(*) FROM ${table} WHERE idLive IN (?)`, [[L, L2, L3]])),
    ])).join());

  // 7. Tiempos, desde la Mac por el túnel.
  const L4 = randomUUID();
  const puts = [], gets = [];
  await call('PUT', `/live/${L4}`, shot([H2]), O.token);
  for (let i = 0; i < 5; i++) {
    puts.push((await call('PUT', `/live/${L4}`, shot([H2], { phase: 'running', elapsedMs: 1000 * i }), O.token)).ms);
    gets.push((await call('GET', `/live/${L4}`, undefined, G.token)).ms);
  }
  info('7 tiempos', 'mediana de 5: PUT / GET (ms, por el túnel)', `${median(puts)} / ${median(gets)}`);

  const othersAfter = await fingerprints();
  for (const table of Object.keys(othersBefore)) check('Otros usuarios', `${table}: filas/huella sin cambios`, othersBefore[table], othersAfter[table]);
} finally {
  const when = async (list, sql) => { if (list.length > 0) await db.query(sql, [list]); };
  await when(mine.horses, 'DELETE FROM userhorseworkout WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM workout WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM userhorse WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM horse WHERE id IN (?)');
  await when(mine.users, 'DELETE FROM sync_tombstone WHERE idUser IN (?)');
  await when(mine.horses, 'DELETE FROM sync_tombstone WHERE idHorse IN (?)');
  await when(mine.workouts, 'DELETE FROM sync_tombstone WHERE entityId IN (?)');
  await when(mine.users, 'DELETE FROM notification WHERE idUser IN (?)');
  await db.query("DELETE FROM user WHERE email LIKE ? AND email LIKE '%@example.invalid'", [`cert-${run}-%`]);
  console.log(`Limpieza: cuentas cert-* que quedan: ${await total("SELECT COUNT(*) FROM user WHERE email LIKE 'cert-%@example.invalid'")}; transmisiones: ${await total('SELECT COUNT(*) FROM live')}.`);
  if (realSpaces) {
    const s3 = new S3Client({
      endpoint: config.spaces.endpoint, region: 'us-east-1', credentials: { accessKeyId: config.spaces.key, secretAccessKey: config.spaces.secret },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    });
    let left = 0;
    for (const key of uploaded) {
      if (!key?.startsWith(QA_PREFIX)) throw new Error(`Refusing to delete ${key}`);
      await s3.send(new DeleteObjectCommand({ Bucket: config.spaces.bucket, Key: key }));
      const still = await s3.send(new HeadObjectCommand({ Bucket: config.spaces.bucket, Key: key })).then(() => true, (error) => error?.$metadata?.httpStatusCode !== 404);
      if (still) left++;
    }
    console.log(`Limpieza del bucket: ${uploaded.size} claves en ${QA_PREFIX}, quedan ${left}.`);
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
