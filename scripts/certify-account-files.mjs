// Certificación de los archivos al borrar la cuenta (02-MAS, 3.8; 13-Dic) contra echronometer_test y el bucket real.
//
// Uso:  npm run build && node scripts/certify-account-files.mjs
//
// - Escribe y borra en Spaces, solo bajo `app/qa-v2/` y solo lo que sube esta corrida. Fuera de producción el API se niega a borrar
//   otra cosa (`deletablePrefix`), y la limpieza también.
// - Crea sus cuentas (`cert-…@example.invalid`) con sus filas y lo borra todo al final.
// - Prueba lo que las unitarias no pueden: el listado y el borrado por lotes de Spaces, las filas reales y la transacción.
import { createHash, randomUUID } from 'node:crypto';
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { pino } from 'pino';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';
import { userFolder } from '../dist/modules/files/files.tickets.js';
import { SpacesFileStore } from '../dist/shared/fileStorage.js';

const TEST_DB = 'echronometer_test';
const QA_PREFIX = 'app/qa-v2/';
// Muchos, para que salgan varios lotes: la cuenta con más archivos tiene 1.227 en producción.
const BULK = 1227;
process.loadEnvFile('.env');
const config = loadConfig();
if (config.env === 'production' || config.db.name !== TEST_DB) throw new Error(`Refusing to certify against ${config.db.name}`);
if (config.mail.enabled || config.push.enabled) throw new Error('Refusing to certify with real mail or push enabled');
if (config.files.uploadPrefix !== QA_PREFIX || config.spaces.deletablePrefix !== QA_PREFIX) throw new Error(`Refusing to work outside ${QA_PREFIX}`);
if (!config.spaces.key || !config.spaces.secret) throw new Error('No Spaces key in .env');
config.spaces = { ...config.spaces, accountDeleteEnabled: true };

const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);
const one = async (sql, values = []) => (await db.query(sql, values))[0][0];
const total = async (sql, values = []) => Number(Object.values(await one(sql, values))[0]);

const s3 = new S3Client({
  endpoint: config.spaces.endpoint, region: 'us-east-1',
  credentials: { accessKeyId: config.spaces.key, secretAccessKey: config.spaces.secret },
  requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
});
const Bucket = config.spaces.bucket;
const folders = new Set();
const put = async (key) => {
  if (!key.startsWith(QA_PREFIX)) throw new Error(`Refusing to write ${key}`);
  await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: 'cert', ContentType: 'image/jpeg' }));
  return key;
};
const list = async (prefix) => {
  const keys = [];
  let token;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }));
    keys.push(...(page.Contents ?? []).map((object) => object.Key));
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
};

const logger = pino({ level: 'silent' });
const mailer = { async sendVerificationCode() { return true; }, async sendWelcome() {}, async sendPasswordReset() { return true; }, async sendSupport() { return true; } };
const push = { async send(tokens) { return { sent: tokens.length, failed: 0 }; } };
const start = async (extra = {}) => {
  const app = createApp({ logger, db, config, mailer, push, ...extra });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};
const good = await start();
// Un bucket que falla al borrar: lo demás es el de verdad.
const brokenStore = new SpacesFileStore(config.spaces, logger);
brokenStore.deleteAccountKeys = async () => { throw new Error('bucket down'); };
const broken = await start({ fileStore: brokenStore });

const results = [];
const check = (name, expected, actual) => results.push({ name, expected: String(expected), got: String(actual), ok: String(actual) === String(expected) });
async function call(base, method, path, body, token) {
  const response = await fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const run = randomUUID().slice(0, 8);
const PASSWORD = 'Cert-Passw0rd';
const mine = { users: [], horses: [], workouts: [], tombstones: [], lives: [] };
async function person(label) {
  const id = randomUUID();
  const email = `cert-${run}-${label}@example.invalid`;
  await db.query(
    `INSERT INTO user (id, firstName, lastName, email, password, password_type, phoneNumber, language, emailVerified, status, emailGraceUntil)
     VALUES (?, ?, 'Cert', ?, ?, 'md5', '555', 'es', 1, 1, NOW() + INTERVAL 7 DAY)`,
    [id, label, email, createHash('md5').update(PASSWORD).digest('hex')],
  );
  mine.users.push(id);
  const login = await call(good.base, 'POST', '/auth/login', {
    email, password: PASSWORD, deviceId: `cert-${run}-${label}`, platform: 'android', deviceBrand: 'Certify', deviceModel: 'Script', appVersion: '2.5.0+250', osVersion: '15',
  });
  if (login.status !== 200) throw new Error(`Login failed: ${login.status}`);
  const folder = `${QA_PREFIX}${userFolder(config.jwt.secret, id)}/`;
  folders.add(folder);
  return { id, token: login.body.token, folder };
}
const url = (key) => `${config.spaces.publicOrigin}/${key}`;
const media = (...names) => JSON.stringify(names.map((filename) => ({ type: 'image/jpeg', filename, uploadedBy: 'cert' })));
async function horse(idUser, value, owners) {
  const id = randomUUID();
  await db.query('INSERT INTO horse (id, name, status, registerDate, createdBy, updatedBy, media) VALUES (?, ?, 1, NOW(), ?, ?, ?)', [id, `Cert ${run}`, idUser, idUser, value]);
  for (const owner of owners) await db.query('INSERT INTO userhorse (id, idUser, idHorse, createdBy, registerDate) VALUES (?, ?, ?, ?, NOW())', [randomUUID(), owner, id, idUser]);
  mine.horses.push(id);
  return id;
}
async function workout(idUser, idHorse, value, viewers) {
  const id = randomUUID();
  await db.query('INSERT INTO workout (id, idHorse, date, status, registerDate, createdBy, updatedBy, media) VALUES (?, ?, NOW(), 1, NOW(), ?, ?, ?)', [id, idHorse, idUser, idUser, value]);
  for (const viewer of viewers) await db.query('INSERT INTO userhorseworkout (id, idUser, idHorse, idWorkout, registerDate) VALUES (?, ?, ?, ?, NOW())', [randomUUID(), viewer, idHorse, id]);
  mine.workouts.push(id);
  return id;
}
// Las filas de los demás, para comprobar que no cambian.
const others = async () => {
  const shown = {};
  for (const [table, column, ids] of [['user', 'id', mine.users], ['horse', 'id', mine.horses], ['workout', 'id', mine.workouts], ['shareworkout', 'idUser', mine.users], ['workoutstream', 'createdBy', mine.users], ['livefile', 'idLive', mine.lives]]) {
    const [cols] = await db.query('SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [TEST_DB, table]);
    const row = await one(`SELECT COUNT(*) AS n, BIT_XOR(CRC32(JSON_ARRAY(${cols.map((c) => `\`${c.name}\``)}))) AS crc FROM \`${table}\` WHERE IFNULL(\`${column}\`, '') NOT IN (?)`, [ids.length ? ids : ['']]);
    shown[table] = `${row.n}/${row.crc}`;
  }
  const payload = await one("SELECT COUNT(*) AS n, BIT_XOR(CRC32(CAST(payload AS CHAR))) AS crc FROM sync_tombstone WHERE payload IS NOT NULL AND entityId NOT IN (?)", [[...mine.horses, ...mine.workouts, ...mine.tombstones, '']]);
  shown.copias = `${payload.n}/${payload.crc}`;
  return shown;
};

try {
  const A = await person('leaves');
  const B = await person('stays');
  const file = (who, name, folder = 'workout') => put(`${who.folder}${folder}/${name}.jpg`);

  // Lo que se va con la cuenta, en todas sus formas.
  const avatar = await file(A, randomUUID(), 'avatar');
  const loose = await file(A, randomUUID()); // ninguna fila lo nombra: una foto que quitó
  const plain = await file(A, randomUUID());
  const joined = [await file(A, randomUUID()), await file(A, randomUUID())];
  const ported = await file(A, randomUUID());
  const bare = await file(A, randomUUID());
  const horsePhoto = await file(A, randomUUID(), 'horse');
  const streamed = await file(A, randomUUID());
  const surface = await file(A, randomUUID());
  const live = await file(A, randomUUID(), 'live');
  const deletedBefore = await file(A, randomUUID());
  const fromB = await file(B, randomUUID()); // B lo subió a un trabajo que es solo de A
  // Lo que se queda.
  const both = await file(A, randomUUID()); // en un trabajo que se va y en otro que B tiene
  const seen = await file(A, randomUUID());
  const sharedHorsePhoto = await file(A, randomUUID(), 'horse');
  const inBHorse = await file(A, randomUUID(), 'horse');
  const avatarB = await file(B, randomUUID(), 'avatar');
  const goes = [avatar, loose, plain, ...joined, ported, bare, horsePhoto, streamed, surface, live, deletedBefore, fromB];
  const stays = [both, seen, sharedHorsePhoto, inBHorse, avatarB];

  await db.query('UPDATE user SET profileMedia = ? WHERE id = ?', [media(avatar), A.id]);
  await db.query('UPDATE user SET profileMedia = ? WHERE id = ?', [media(avatarB), B.id]);
  const own = await horse(A.id, media(horsePhoto), [A.id]);
  const shared = await horse(A.id, media(sharedHorsePhoto), [A.id, B.id]);
  await horse(B.id, media(inBHorse), [B.id, A.id]);
  const ownWorkout = await workout(A.id, own, media(plain, joined.join(','), url(ported).replace('.com/', '.com:443/'), url(bare).replace('https://', ''), both, fromB, '/var/mobile/x.jpg', ''), [A.id]);
  const seenWorkout = await workout(A.id, shared, media(seen, url(both)), [A.id, B.id]);
  await db.query('INSERT INTO shareworkout (id, idUser, idWorkout, surfaceUrl, registerDate) VALUES (?, ?, ?, ?, NOW())', [randomUUID(), A.id, ownWorkout, url(surface)]);
  await db.query('INSERT INTO workoutstream (id, idHorse, createdBy, updatedBy, status, registerDate, media) VALUES (?, ?, ?, ?, 1, NOW(), ?)', [randomUUID(), own, A.id, A.id, media(url(streamed))]);
  const idLive = randomUUID();
  mine.lives.push(idLive);
  await db.query("INSERT INTO live (id, createdBy, seq, laps) VALUES (?, ?, 1, '[]')", [idLive, A.id]);
  await db.query("INSERT INTO livefile (`key`, idLive, type) VALUES (?, ?, 'image/jpeg')", [live, idLive]);
  const old = randomUUID();
  mine.tombstones.push(old);
  await db.query("INSERT INTO sync_tombstone (entity, entityId, payload) VALUES ('workout', ?, ?)", [old, JSON.stringify({ id: old, createdBy: A.id, media: JSON.parse(media(deletedBefore)) })]);
  // Muchos, para los lotes.
  const bulk = Array.from({ length: BULK }, (_, i) => `${A.folder}workout/${run}-${String(i).padStart(5, '0')}.jpg`);
  for (let i = 0; i < bulk.length; i += 40) await Promise.all(bulk.slice(i, i + 40).map(put));
  await workout(A.id, own, media(...bulk), [A.id]);
  check('preparado: archivos de A en el bucket', goes.length - 1 + stays.length - 1 + BULK, (await list(A.folder)).length);

  const before = await others();
  const wrong = await call(good.base, 'DELETE', '/me', { currentPassword: 'wrong-pass' }, A.token);
  check('clave mala: 401 y no se borra nada', `401/${goes.length - 1 + stays.length - 1 + BULK}`, `${wrong.status}/${(await list(A.folder)).length}`);

  const failed = await call(broken.base, 'DELETE', '/me', { currentPassword: PASSWORD }, A.token);
  check('el bucket falla: error, la cuenta y sus filas siguen', '500/1/1/2', `${failed.status}/${await total('SELECT COUNT(*) FROM user WHERE id = ?', [A.id])}/${await total('SELECT COUNT(*) FROM horse WHERE id = ?', [own])}/${await total('SELECT COUNT(*) FROM workout WHERE idHorse = ?', [own])}`);
  check('el bucket falla: las copias siguen', 1, await total('SELECT COUNT(*) FROM sync_tombstone WHERE entityId = ? AND payload IS NOT NULL', [old]));

  const t0 = Date.now();
  const deleted = await call(good.base, 'DELETE', '/me', { currentPassword: PASSWORD }, A.token);
  const seconds = (Date.now() - t0) / 1000;
  check('borrar la cuenta', '200 {"deleted":true}', `${deleted.status} ${JSON.stringify(deleted.body)}`);
  check('tarda menos de los 30 s que espera la app', true, seconds < 30);
  console.log(`Borrado con ${BULK + goes.length} archivos: ${seconds.toFixed(1)} s (por el túnel).`);
  const left = new Set([...(await list(A.folder)), ...(await list(B.folder))]);
  for (const [name, key] of Object.entries({ 'la foto del perfil': avatar, 'una foto quitada, que ninguna fila nombra': loose, 'nombre solo': plain, 'el primero de un grupo con comas': joined[0], 'el segundo del grupo': joined[1], 'URL con :443': ported, 'URL sin https': bare, 'la foto de su caballo': horsePhoto, 'el cronómetro en vivo de la 2.3.1': streamed, 'la imagen del enlace': surface, 'la transmisión de la 2.5': live, 'el de un trabajo que ya había borrado': deletedBefore, 'el que otro subió a su trabajo': fromB })) check(`se borra: ${name}`, false, left.has(key));
  check(`se borran los ${BULK} del lote`, 0, bulk.filter((key) => left.has(key)).length);
  for (const [name, key] of Object.entries({ 'en un trabajo que se va y en otro que se queda': both, 'el del trabajo que el compañero ve': seen, 'la foto del caballo compartido': sharedHorsePhoto, 'la que subió al caballo del compañero': inBHorse, 'la foto del compañero': avatarB })) check(`se queda: ${name}`, true, left.has(key));
  check('no queda nada más en su carpeta', stays.length - 1, [...left].filter((key) => key.startsWith(A.folder)).length);
  check('el trabajo compartido sigue, con sus archivos', 2, (await one('SELECT media FROM workout WHERE id = ?', [seenWorkout]))?.media?.length);
  check('las copias de lo borrado quedan vacías, también las del trigger', 0, await total('SELECT COUNT(*) FROM sync_tombstone WHERE payload IS NOT NULL AND (entityId IN (?) OR idUser = ?)', [[old, own, ownWorkout], A.id]));
  check('la baja sigue, para los demás teléfonos', 1, await total('SELECT COUNT(*) FROM sync_tombstone WHERE entityId = ?', [old]));
  const after = await others();
  for (const table of Object.keys(before)) check(`los demás, ${table}: sin cambios`, before[table], after[table]);

  // Lo que nunca puede pasar en pruebas: un nombre de la 2.3.1, que es un archivo real.
  let refused = '';
  try { await new SpacesFileStore(config.spaces, logger).deleteAccountKeys(['191c4f96-bfb7-4039-a244-a75e62bd396e_1.jpg']); } catch (error) { refused = error.message; }
  check('fuera de producción no borra un archivo real', 'Refusing to delete files outside app/qa-v2/', refused);
} finally {
  const when = async (ids, sql) => { if (ids.length > 0) await db.query(sql, [ids]); };
  await when(mine.workouts, 'DELETE FROM shareworkout WHERE idWorkout IN (?)');
  await when(mine.workouts, 'DELETE FROM userhorseworkout WHERE idWorkout IN (?)');
  await when(mine.workouts, 'DELETE FROM workout WHERE id IN (?)');
  await when(mine.users, 'DELETE FROM workoutstream WHERE createdBy IN (?)');
  await when(mine.horses, 'DELETE FROM userhorse WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM horse WHERE id IN (?)');
  await db.query("DELETE FROM user WHERE email LIKE ? AND email LIKE '%@example.invalid'", [`cert-${run}-%`]);
  await when(mine.users, 'DELETE FROM sync_tombstone WHERE idUser IN (?)');
  await when([...mine.horses, ...mine.workouts, ...mine.tombstones], 'DELETE FROM sync_tombstone WHERE entityId IN (?)');
  await when(mine.horses, 'DELETE FROM sync_tombstone WHERE idHorse IN (?)');
  let rest = 0;
  for (const folder of folders) {
    if (!/^app\/qa-v2\/[0-9a-f]{24}\/$/.test(folder)) throw new Error(`Refusing to clean ${folder}`);
    const keys = await list(folder);
    for (let i = 0; i < keys.length; i += 1000) await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true } }));
    rest += (await list(folder)).length;
  }
  console.log(`Limpieza: cuentas cert-* que quedan: ${await total("SELECT COUNT(*) FROM user WHERE email LIKE 'cert-%@example.invalid'")}; archivos de la corrida que quedan: ${rest}.`);
  good.server.close();
  broken.server.close();
  await db.end();
}

const failures = results.filter((result) => !result.ok);
console.log('| Caso | Esperado | Obtenido | |\n|---|---|---|---|');
for (const r of results) console.log(`| ${r.name} | ${r.expected} | ${r.got} | ${r.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failures.length}/${results.length} casos correctos.`);
process.exit(failures.length === 0 ? 0 : 1);
