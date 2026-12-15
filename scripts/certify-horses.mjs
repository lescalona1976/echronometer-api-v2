// Certificación del tramo 3 (Caballos) contra echronometer_test: 03-CABALLOS.md, sección 10.
//
// Uso:  npm run build && node scripts/certify-horses.mjs
//
// - Necesita la migración 002 aplicada (scripts/check-002.mjs verify). Si faltan las columnas, se detiene sin tocar nada.
// - Los triggers de la 002b son opcionales: si están, se certifican; si no, esos casos salen como «omitido».
// - Levanta el API compilado (dist/) en un puerto libre, contra la base del .env, y lo llama por HTTP.
// - Solo corre si la base es echronometer_test (por el nombre y por SELECT DATABASE()) y con el correo apagado.
// - Crea sus propias cuentas (`cert-…@example.invalid`), caballos, trabajos y enlaces, y lo borra todo al final.
// - Toma una huella de cada tabla que toca, sin las filas de esta corrida, antes y después: lo de los demás usuarios no
//   puede cambiar.
// - Las listas vacías nunca se rellenan con '': esa parte de la consulta no se ejecuta.
import { createHash, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';

const TEST_DB = 'echronometer_test';

process.loadEnvFile('.env');
const config = loadConfig();
if (config.db.name !== TEST_DB) throw new Error(`Refusing to certify against ${config.db.name}`);
if (config.mail.enabled) throw new Error('Refusing to certify with real mail enabled');

const logger = pino({ level: 'silent' });
const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);

const one = async (sql, values = []) => (await db.query(sql, values))[0][0];
const total = async (sql, values = []) => Number(Object.values(await one(sql, values))[0]);

// La 002 tiene que estar: sin ella, los endpoints fallan y no hay nada que certificar.
const migrated = await total(
  "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'userhorse' AND COLUMN_NAME = 'firstAccessAt'",
  [TEST_DB],
);
if (migrated === 0) {
  console.log('La migración 002 no está aplicada en echronometer_test. Nada que certificar.');
  await db.end();
  process.exit(1);
}
const TRIGGERS = ['trg_horse_version', 'trg_userhorse_version', 'trg_userhorse_first_access', 'trg_userhorse_tombstone', 'trg_horse_tombstone'];
const triggers = (await db.query('SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME IN (?)', [
  TEST_DB,
  TRIGGERS,
]))[0].map((row) => row.name);
const withTriggers = triggers.length === TRIGGERS.length;

const mailer = {
  async sendVerificationCode() {
    return true;
  },
  async sendWelcome() {},
  async sendPasswordReset() {
    return true;
  },
  async sendSupport() {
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
// Una página web pública, sin sesión y en español.
async function page(path) {
  const response = await fetch(`${base}${path}`, { headers: { 'accept-language': 'es-CR,es;q=0.9' } });
  return { status: response.status, text: await response.text(), policy: response.headers.get('content-security-policy') ?? '' };
}
function check(section, name, expected, actual) {
  const ok = String(actual) === String(expected);
  results.push({ section, name, expected: String(expected), got: String(actual), ok });
}
function skip(section, name) {
  results.push({ section, name, expected: 'con la 002b', got: 'omitido', ok: true });
}
// El margen de /sync/changes es de 2 segundos.
const settle = () => new Promise((resolve) => setTimeout(resolve, 2200));

const run = randomUUID().slice(0, 8);
const PASSWORD = 'Cert-Passw0rd';
const email = (label) => `cert-${run}-${label}@example.invalid`;
const md5 = (value) => createHash('md5').update(value).digest('hex');

// Lo que crea esta corrida, para la huella y la limpieza.
const mine = { users: [], horses: [], workouts: [] };

async function insertUser(label, firstName) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO user (id, firstName, lastName, email, password, password_type, phoneNumber, language, emailVerified, status,
                       emailGraceUntil)
     VALUES (?, ?, 'Cert', ?, ?, 'md5', '555', 'es', 1, 1, NOW() + INTERVAL 7 DAY)`,
    [id, firstName, email(label), md5(PASSWORD)],
  );
  mine.users.push(id);
  const login = await call('POST', '/auth/login', {
    email: email(label),
    password: PASSWORD,
    deviceId: `cert-${run}-${label}`,
    platform: 'android',
    deviceBrand: 'Certify',
    deviceModel: 'Script',
    appVersion: '2.5.0+250',
    osVersion: '15',
  });
  if (login.status !== 200) throw new Error(`Login failed for ${label}: ${login.status}`);
  return { id, token: login.body.token };
}

// Un acceso como lo deja el API actual: sin firstAccessAt ni accessChangedAt.
async function legacyAccess(idUser, idHorse, accessType) {
  const id = randomUUID();
  await db.query(
    "INSERT INTO userhorse (id, idUser, idHorse, accessType, isNew, isFavorite, createdBy, registerDate) VALUES (?, ?, ?, ?, 1, 0, ?, NOW() - INTERVAL 1 DAY)",
    [id, idUser, idHorse, accessType, idUser],
  );
  return id;
}

// La huella de una tabla sin las filas de esta corrida: cuántas son y un XOR de su CRC.
const columnsCache = new Map();
async function fingerprint(table, excludes) {
  if (!columnsCache.has(table)) {
    const [rows] = await db.query(
      'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [TEST_DB, table],
    );
    columnsCache.set(table, rows.map((row) => `\`${row.name}\``).join(', '));
  }
  // Con la lista vacía, la condición no se agrega.
  const parts = excludes.filter(([, ids]) => ids.length > 0);
  const where = parts.length > 0 ? `WHERE ${parts.map(([column]) => `(${column} IS NULL OR ${column} NOT IN (?))`).join(' AND ')}` : '';
  const row = await one(
    `SELECT COUNT(*) AS n, BIT_XOR(CRC32(JSON_ARRAY(${columnsCache.get(table)}))) AS crc FROM \`${table}\` ${where}`,
    parts.map(([, ids]) => ids),
  );
  return `${row.n}/${row.crc}`;
}
function exclusions() {
  return {
    user: [['id', mine.users]],
    horse: [['id', mine.horses]],
    userhorse: [['idUser', mine.users], ['idHorse', mine.horses]],
    sharehorse: [['idUser', mine.users], ['idHorse', mine.horses]],
    userhorseworkout: [['idUser', mine.users], ['idHorse', mine.horses]],
    workout: [['id', mine.workouts], ['idHorse', mine.horses]],
    workouttime: [['idWorkout', mine.workouts]],
    shareworkout: [['idWorkout', mine.workouts]],
    sync_tombstone: [['idUser', mine.users], ['idHorse', mine.horses]],
  };
}
async function fingerprints() {
  const all = {};
  for (const [table, excludes] of Object.entries(exclusions())) all[table] = await fingerprint(table, excludes);
  return all;
}

let othersBefore;
try {
  // Las huellas se toman antes de crear nada: las exclusiones vacías no filtran.
  othersBefore = await fingerprints();
  check('0 Base', `triggers de la 002b (${triggers.length}/5)`, String(withTriggers), String(withTriggers));

  // ---------- Cuentas ----------
  const owner = await insertUser('owner', 'Olga');
  const trainer = await insertUser('trainer', 'Tito');
  const guest = await insertUser('guest', 'Gina');
  const blocked = await insertUser('blocked', 'Beto');
  const friend = await insertUser('friend', 'Fede');
  const stranger = await insertUser('stranger', 'Sara');

  // ---------- 4.2 Crear y editar ----------
  const idHorse = randomUUID();
  const idAccess = randomUUID();
  mine.horses.push(idHorse);
  const body = { baseVersion: 0, idAccess, name: `Cert ${run}`, gender: 'filly', color: 'Bay', dob: '2023-03-14', weight: 480.126, height: 15.2 };
  const created = record('4.2 PUT', 'crear', '201', await call('PUT', `/horses/${idHorse}`, body, owner.token));
  check('4.2 PUT', 'respuesta: Owner, isNew false, versión 1, peso redondeado', 'Owner/false/1/480.13',
    `${created.body.access?.accessType}/${created.body.access?.isNew}/${created.body.horse?.version}/${created.body.horse?.weight}`);
  const row = await one(
    'SELECT h.createdBy, h.updatedBy, h.version, uh.id, uh.isNew, uh.firstAccessAt IS NOT NULL AS hasFirst FROM horse h JOIN userhorse uh ON uh.idHorse = h.id WHERE h.id = ?',
    [idHorse],
  );
  check('4.2 PUT', 'en la base: creador, acceso con el id del teléfono, isNew 0, firstAccessAt', `${owner.id}/${owner.id}/1/${idAccess}/0/1`,
    `${row?.createdBy}/${row?.updatedBy}/${row?.version}/${row?.id}/${row?.isNew}/${row?.hasFirst}`);
  const replay = record('4.2 PUT', 'reintento del alta', '200', await call('PUT', `/horses/${idHorse}`, body, owner.token));
  check('4.2 PUT', 'el reintento no escribe', '1/1',
    `${replay.body.horse?.version}/${await total('SELECT COUNT(*) FROM userhorse WHERE idHorse = ?', [idHorse])}`);
  record('4.2 PUT', 'sin género al crear', '400 VALIDATION_FAILED', await call('PUT', `/horses/${randomUUID()}`, { baseVersion: 0, name: 'Sin Genero' }, owner.token));
  record('4.2 PUT', 'con media', '400 VALIDATION_FAILED', await call('PUT', `/horses/${randomUUID()}`, { ...body, media: [] }, owner.token));
  record('4.2 PUT', 'baseVersion > 0 de uno que no existe', '404 HORSE_NOT_FOUND', await call('PUT', `/horses/${randomUUID()}`, { baseVersion: 3, color: 'Grey' }, owner.token));

  await legacyAccess(trainer.id, idHorse, 'Trainer');
  const guestAccess = await legacyAccess(guest.id, idHorse, 'Guest');
  await legacyAccess(blocked.id, idHorse, 'Blocked');

  const edited = record('4.2 PUT', 'el Trainer edita con la versión vigente', '200', await call('PUT', `/horses/${idHorse}`, { baseVersion: 1, color: 'Chestnut' }, trainer.token));
  check('4.2 PUT', 'solo cambia lo que vino; versión 2; updatedBy el Trainer', `Cert ${run}/Chestnut/2/${trainer.id}`,
    `${edited.body.horse?.name}/${edited.body.horse?.color}/${edited.body.horse?.version}/${edited.body.horse?.updatedBy}`);
  const stale = record('4.2 PUT', 'versión vieja', '409 VERSION_CONFLICT', await call('PUT', `/horses/${idHorse}`, { baseVersion: 1, color: 'Grey' }, owner.token));
  check('4.2 PUT', 'el 409 trae la copia del servidor', 'Chestnut/2', `${stale.body.error?.details?.horse?.color}/${stale.body.error?.details?.horse?.version}`);
  record('4.2 PUT', 'Guest', '403 FORBIDDEN', await call('PUT', `/horses/${idHorse}`, { baseVersion: 2, color: 'Grey' }, guest.token));
  record('4.2 PUT', 'bloqueado', '403 ACCESS_BLOCKED', await call('PUT', `/horses/${idHorse}`, { baseVersion: 2, color: 'Grey' }, blocked.token));
  record('4.2 PUT', 'sin acceso', '404 HORSE_NOT_FOUND', await call('PUT', `/horses/${idHorse}`, { baseVersion: 2, color: 'Grey' }, stranger.token));

  // ---------- 4.3 Favorito y «Nuevo» ----------
  const registerBefore = (await one('SELECT registerDate FROM userhorse WHERE id = ?', [guestAccess])).registerDate;
  const marked = record('4.3 PUT /me', 'el Guest marca favorito y visto', '200', await call('PUT', `/horses/${idHorse}/me`, { isFavorite: true, isNew: false }, guest.token));
  check('4.3 PUT /me', 'respuesta', 'true/false', `${marked.body.access?.isFavorite}/${marked.body.access?.isNew}`);
  const registerAfter = (await one('SELECT registerDate FROM userhorse WHERE id = ?', [guestAccess])).registerDate;
  check('4.3 PUT /me', 'registerDate no se pisa', String(registerBefore), String(registerAfter));
  check('4.3 PUT /me', 'firstAccessAt del API actual sale con registerDate (COALESCE)', 'true', Boolean(marked.body.access?.firstAccessAt));
  record('4.3 PUT /me', 'bloqueado', '403 ACCESS_BLOCKED', await call('PUT', `/horses/${idHorse}/me`, { isFavorite: true }, blocked.token));

  // ---------- 4.7 y 4.8 Usuarios ----------
  record('4.7 usuarios', 'el Trainer no ve la lista', '403 FORBIDDEN', await call('GET', `/horses/${idHorse}/users`, undefined, trainer.token));
  const users = record('4.7 usuarios', 'el Owner ve la lista', '200', await call('GET', `/horses/${idHorse}/users`, undefined, owner.token));
  check('4.7 usuarios', 'orden por nivel', 'Olga/Tito/Gina/Beto', (users.body.users ?? []).map((user) => user.firstName).join('/'));
  check('4.7 usuarios', 'sin correos', 'false', JSON.stringify(users.body).includes('@'));
  const guestRegister = (await one('SELECT registerDate FROM userhorse WHERE id = ?', [guestAccess])).registerDate;
  const promoted = record('4.8 nivel', 'Guest → Trainer', '200', await call('PUT', `/horses/${idHorse}/users/${guest.id}`, { accessType: 'Trainer' }, owner.token));
  const promotedRow = await one('SELECT accessType, registerDate, accessChangedAt IS NOT NULL AS changed FROM userhorse WHERE id = ?', [guestAccess]);
  check('4.8 nivel', 'un solo UPDATE: nivel, registerDate igual, accessChangedAt puesto', `Trainer/${guestRegister}/1`,
    `${promotedRow.accessType}/${promotedRow.registerDate}/${promotedRow.changed}`);
  check('4.8 nivel', 'respuesta', 'Trainer/false', `${promoted.body.accessType}/${promoted.body.isYou}`);
  await call('PUT', `/horses/${idHorse}/users/${guest.id}`, { accessType: 'Guest' }, owner.token);
  record('4.8 nivel', 'dejar sin Owner', '409 LAST_OWNER', await call('PUT', `/horses/${idHorse}/users/${owner.id}`, { accessType: 'Trainer' }, owner.token));
  record('4.8 nivel', 'usuario sin acceso', '404 ACCESS_NOT_FOUND', await call('PUT', `/horses/${idHorse}/users/${stranger.id}`, { accessType: 'Guest' }, owner.token));

  // ---------- 4.10 a 4.12 Enlaces ----------
  record('4.10 enlace', 'el Trainer no genera', '403 FORBIDDEN', await call('POST', `/horses/${idHorse}/share-links`, { accessType: 'Guest' }, trainer.token));
  const link = record('4.10 enlace', 'el Owner genera uno de Guest', '201', await call('POST', `/horses/${idHorse}/share-links`, { accessType: 'Guest' }, owner.token));
  const code = String(link.body.url ?? '').split('/h/')[1] ?? '';
  check('4.10 enlace', 'código de 22 caracteres en la URL pública', `true/${config.publicBaseUrl}`, `${/^[A-Za-z0-9_-]{22}$/.test(code)}/${String(link.body.url).split('/h/')[0]}`);
  const stored = await one(
    'SELECT id, tokenHash, TIMESTAMPDIFF(MINUTE, NOW(), expiresAt) BETWEEN 4310 AND 4320 AS in72 FROM sharehorse WHERE idHorse = ? AND tokenHash IS NOT NULL',
    [idHorse],
  );
  check('4.10 enlace', 'en la base solo la huella, y vence en 72 h', `${createHash('sha256').update(code).digest('hex')}/1`, `${stored?.tokenHash}/${stored?.in72}`);
  check('4.10 enlace', 'el código no está en la base', '0', await total('SELECT COUNT(*) FROM sharehorse WHERE id = ? OR tokenHash = ? OR idUserShared LIKE ?', [code, code, `%${code}%`]));

  // La página web del enlace (05-PAGINAS, 14-Dic): sin sesión, muestra el caballo y lleva a la app; nunca escribe.
  const sharedBefore = (await one('SELECT idUserShared FROM sharehorse WHERE id = ?', [stored.id])).idUserShared;
  const accessBefore = await total('SELECT COUNT(*) FROM userhorse WHERE idHorse = ?', [idHorse]);
  const web = await page(`/h/${code}`);
  const horseName = (await one('SELECT name FROM horse WHERE id = ?', [idHorse])).name;
  check('4.10 página', 'abre sin sesión: el caballo, el nivel, quién lo comparte y el botón a la misma dirección', '200/true/true/true/true',
    `${web.status}/${web.text.includes(`a ${horseName}</h1>`)}/${web.text.includes('Como Guest</span>')}/${web.text.includes('Olga Cert te compartió')}/${web.text.includes(`href="${config.publicBaseUrl}/h/${code}"`)}`);
  check('4.10 página', 'solo carga archivos del bucket', 'true', web.policy.includes(`img-src data: ${config.spaces.publicOrigin}`));
  check('4.10 página', 'la página no escribe', `${accessBefore}/${sharedBefore}`,
    `${await total('SELECT COUNT(*) FROM userhorse WHERE idHorse = ?', [idHorse])}/${(await one('SELECT idUserShared FROM sharehorse WHERE id = ?', [stored.id])).idUserShared}`);
  check('4.10 página', 'código inexistente y mal formado: la misma página 404', '404/404/true',
    await Promise.all([page(`/h/${'A'.repeat(22)}`), page('/h/corto')]).then(([a, b]) => `${a.status}/${b.status}/${a.text.includes('No encontramos este enlace')}`));

  const preview = record('4.11 recibir', 'vista previa', '200', await call('GET', `/share-links/${code}`, undefined, friend.token));
  check('4.11 recibir', 'qué llega', 'Guest/new/Olga/null', `${preview.body.accessType}/${preview.body.outcome}/${preview.body.sharedBy?.firstName}/${preview.body.myAccess}`);
  check('4.11 recibir', 'la vista previa no escribe', '0', await total('SELECT COUNT(*) FROM userhorse WHERE idUser = ?', [friend.id]));
  const accepted = record('4.11 recibir', 'aceptar', '200', await call('POST', `/share-links/${code}/accept`, undefined, friend.token));
  const friendRow = await one('SELECT accessType, isNew, createdBy, firstAccessAt IS NOT NULL AS hasFirst FROM userhorse WHERE idUser = ? AND idHorse = ?', [friend.id, idHorse]);
  check('4.11 recibir', 'acceso nuevo: Guest, isNew 1, createdBy quien generó, firstAccessAt', `new/Guest/1/${owner.id}/1`,
    `${accepted.body.outcome}/${friendRow?.accessType}/${friendRow?.isNew}/${friendRow?.createdBy}/${friendRow?.hasFirst}`);
  check('4.11 recibir', 'idUserShared lo nombra una vez', friend.id, (await one('SELECT idUserShared FROM sharehorse WHERE id = ?', [stored.id])).idUserShared);
  const again = record('4.11 recibir', 'aceptar dos veces', '200', await call('POST', `/share-links/${code}/accept`, undefined, friend.token));
  check('4.11 recibir', 'la segunda da lo mismo y no duplica', `same/1/${friend.id}`,
    `${again.body.outcome}/${await total('SELECT COUNT(*) FROM userhorse WHERE idUser = ? AND idHorse = ?', [friend.id, idHorse])}/${(await one('SELECT idUserShared FROM sharehorse WHERE id = ?', [stored.id])).idUserShared}`);
  const trainerLink = await call('POST', `/horses/${idHorse}/share-links`, { accessType: 'Trainer' }, owner.token);
  const trainerCode = String(trainerLink.body.url ?? '').split('/h/')[1] ?? '';
  const upgraded = record('4.11 recibir', 'un enlace de Trainer sube al Guest', '200', await call('POST', `/share-links/${trainerCode}/accept`, undefined, friend.token));
  check('4.11 recibir', 'sube y firstAccessAt no cambia', `upgrade/Trainer/${accepted.body.access?.firstAccessAt}`,
    `${upgraded.body.outcome}/${upgraded.body.access?.accessType}/${upgraded.body.access?.firstAccessAt}`);
  const notDown = await call('POST', `/share-links/${code}/accept`, undefined, friend.token);
  check('4.11 recibir', 'el de Guest nunca lo baja', 'same/Trainer', `${notDown.body.outcome}/${notDown.body.access?.accessType}`);
  record('4.11 recibir', 'el bloqueado no se desbloquea', '403 ACCESS_BLOCKED', await call('POST', `/share-links/${trainerCode}/accept`, undefined, blocked.token));
  check('4.11 recibir', 'sigue bloqueado', 'Blocked', (await one('SELECT accessType FROM userhorse WHERE idUser = ? AND idHorse = ?', [blocked.id, idHorse])).accessType);
  await db.query('UPDATE sharehorse SET expiresAt = NOW() - INTERVAL 1 MINUTE WHERE id = ?', [stored.id]);
  record('4.11 recibir', 'vencido', '410 SHARE_LINK_EXPIRED', await call('POST', `/share-links/${code}/accept`, undefined, stranger.token));
  const expiredPage = await page(`/h/${code}`);
  check('4.10 página', 'vencido: 410, quién lo compartió y sin el caballo', '410/true/false',
    `${expiredPage.status}/${expiredPage.text.includes('Pídele a Olga Cert')}/${expiredPage.text.includes(horseName)}`);
  record('4.11 recibir', 'código inexistente', '404 SHARE_LINK_NOT_FOUND', await call('GET', `/share-links/${'A'.repeat(22)}`, undefined, stranger.token));

  // Un enlace viejo de la 2.3.1, generado por el Trainer con nivel Owner: da Trainer.
  const legacyRef = randomUUID();
  await db.query("INSERT INTO sharehorse (id, idUser, idHorse, accessType, registerDate) VALUES (?, ?, ?, 'Owner', NOW())", [legacyRef, trainer.id, idHorse]);
  const legacyPreview = record('4.12 viejo', 'vista previa', '200', await call('GET', `/share-links/legacy/${legacyRef}`, undefined, stranger.token));
  check('4.12 viejo', 'nunca más que quien lo generó', 'Trainer/new/null', `${legacyPreview.body.accessType}/${legacyPreview.body.outcome}/${legacyPreview.body.expiresAt}`);
  record('4.12 viejo', 'el enlace nuevo no se abre como viejo', '404 SHARE_LINK_NOT_FOUND', await call('GET', `/share-links/legacy/${stored.id}`, undefined, stranger.token));

  // ---------- 4.1 Sincronización ----------
  await settle();
  const full = record('4.1 sync', 'descarga completa del Owner', '200', await call('GET', '/sync/changes', undefined, owner.token));
  const mineInSync = (full.body.changes ?? []).find((change) => change.id === idHorse);
  check('4.1 sync', 'el caballo viaja con su acceso', 'horse/Owner/Chestnut', `${mineInSync?.kind}/${mineInSync?.access?.accessType}/${mineInSync?.horse?.color}`);
  const page1 = await call('GET', '/sync/changes?limit=1', undefined, blocked.token);
  check('4.1 sync', 'el bloqueado solo recibe id, nombre y media', 'id,media,name', Object.keys(page1.body.changes?.[0]?.horse ?? {}).sort().join(','));
  const cursorGuest = (await call('GET', '/sync/changes', undefined, guest.token)).body.nextCursor;
  record('4.1 sync', 'cursor mal formado', '400 VALIDATION_FAILED', await call('GET', '/sync/changes?cursor=nope', undefined, guest.token));

  // ---------- 4.4 y 4.9 Quitar ----------
  record('4.4 quitar', 'el último Owner no se quita', '409 LAST_OWNER', await call('DELETE', `/horses/${idHorse}/me`, undefined, owner.token));
  const removed = record('4.9 quitar', 'el Owner quita al Guest', '200', await call('DELETE', `/horses/${idHorse}/users/${guest.id}`, undefined, owner.token));
  check('4.9 quitar', 'respuesta y fila', 'true/0', `${removed.body.removed}/${await total('SELECT COUNT(*) FROM userhorse WHERE idUser = ? AND idHorse = ?', [guest.id, idHorse])}`);
  await settle();
  const gone = await call('GET', `/sync/changes?cursor=${cursorGuest}`, undefined, guest.token);
  check('4.1 sync', 'el Guest recibe la baja', 'removed/access', `${gone.body.changes?.[0]?.kind}/${gone.body.changes?.[0]?.reason}`);
  const left = record('4.4 quitar', 'el bloqueado se quita de su lista', '200', await call('DELETE', `/horses/${idHorse}/me`, undefined, blocked.token));
  check('4.4 quitar', 'dos veces es seguro', 'true/false', `${left.body.removed}/${(await call('DELETE', `/horses/${idHorse}/me`, undefined, blocked.token)).body.removed}`);

  // ---------- 4.5 y 4.6 Borrar para todos ----------
  const idWorkout = randomUUID();
  await db.query("INSERT INTO workout (id, idHorse, date, status, registerDate, createdBy, updatedBy) VALUES (?, ?, NOW(), 1, NOW(), ?, ?)", [idWorkout, idHorse, owner.id, owner.id]);
  mine.workouts.push(idWorkout);
  await db.query("INSERT INTO workouttime (id, idWorkout, lap, time, total) VALUES (?, ?, '1', '12.0', '12.0')", [randomUUID(), idWorkout]);
  await db.query('INSERT INTO userhorseworkout (id, idUser, idHorse, idWorkout, registerDate) VALUES (?, ?, ?, ?, NOW())', [randomUUID(), trainer.id, idHorse, idWorkout]);
  record('4.5 impacto', 'el Trainer no lo ve', '403 FORBIDDEN', await call('GET', `/horses/${idHorse}/impact`, undefined, trainer.token));
  const impact = record('4.5 impacto', 'el Owner lo ve', '200', await call('GET', `/horses/${idHorse}/impact`, undefined, owner.token));
  check('4.5 impacto', 'usuarios y trabajos', '3/1', `${impact.body.users}/${impact.body.workouts}`);
  record('4.6 borrar', 'el Trainer no borra', '403 FORBIDDEN', await call('DELETE', `/horses/${idHorse}`, undefined, trainer.token));
  const holders = (await db.query('SELECT idUser FROM userhorse WHERE idHorse = ?', [idHorse]))[0].map((item) => item.idUser).sort();
  const deleted = record('4.6 borrar', 'el Owner borra para todos', '200', await call('DELETE', `/horses/${idHorse}`, undefined, owner.token));
  check('4.6 borrar', 'respuesta', 'true/1/1', `${deleted.body.deleted}/${deleted.body.rows?.workout}/${deleted.body.rows?.horse}`);
  const leftovers = await Promise.all(
    ['horse WHERE id', 'userhorse WHERE idHorse', 'sharehorse WHERE idHorse', 'workout WHERE idHorse', 'userhorseworkout WHERE idHorse'].map((part) =>
      total(`SELECT COUNT(*) FROM ${part} = ?`, [idHorse])),
  );
  check('4.6 borrar', 'no queda nada del caballo', '0,0,0,0,0', leftovers.join(','));
  check('4.6 borrar', 'sin tiempos huérfanos', '0', await total('SELECT COUNT(*) FROM workouttime WHERE idWorkout = ?', [idWorkout]));
  const tombs = (await db.query("SELECT DISTINCT idUser FROM sync_tombstone WHERE entity = 'horse' AND idHorse = ? AND idUser IS NOT NULL", [idHorse]))[0]
    .map((item) => item.idUser)
    .sort();
  check('4.6 borrar', 'una baja por cada usuario que lo tenía', holders.join(','), tombs.join(','));
  check('4.6 borrar', 'la copia JSON del caballo', `Cert ${run}`,
    (await one("SELECT JSON_UNQUOTE(JSON_EXTRACT(payload, '$.name')) AS name FROM sync_tombstone WHERE entity = 'horse' AND idHorse = ? AND idUser IS NULL", [idHorse]))?.name);
  check('4.6 borrar', 'reintentar es seguro', 'false', (await call('DELETE', `/horses/${idHorse}`, undefined, owner.token)).body.deleted);
  await settle();
  const trainerSync = await call('GET', '/sync/changes', undefined, trainer.token);
  check('4.1 sync', 'el Trainer recibe la baja del caballo', 'horse', (trainerSync.body.changes ?? []).find((change) => change.idHorse === idHorse)?.reason);

  // ---------- 7.2 Los triggers (lo que hacen el API actual y el panel) ----------
  const idTrigger = randomUUID();
  mine.horses.push(idTrigger);
  await db.query("INSERT INTO horse (id, name, status, registerDate, createdBy, updatedBy) VALUES (?, ?, 1, NOW(), ?, ?)", [idTrigger, `Cert T ${run}`, owner.id, owner.id]);
  const triggerAccess = await legacyAccess(friend.id, idTrigger, 'Guest');
  if (withTriggers) {
    await db.query("UPDATE horse SET color = 'Grey' WHERE id = ?", [idTrigger]);
    check('7.2 triggers', 'un UPDATE del API actual sube la versión', '2', (await one('SELECT version FROM horse WHERE id = ?', [idTrigger])).version);
    check('7.2 triggers', 'un INSERT sin firstAccessAt lo recibe', '1', (await one('SELECT firstAccessAt IS NOT NULL AS has FROM userhorse WHERE id = ?', [triggerAccess])).has);
    await db.query("UPDATE userhorse SET accessType = 'Blocked' WHERE id = ?", [triggerAccess]);
    const blockedRow = await one('SELECT version, accessChangedAt >= NOW() - INTERVAL 1 MINUTE AS recent FROM userhorse WHERE id = ?', [triggerAccess]);
    check('7.2 triggers', 'cambiar el nivel pone accessChangedAt y sube la versión', '2/1', `${blockedRow.version}/${blockedRow.recent}`);
    await db.query('DELETE FROM userhorse WHERE id = ?', [triggerAccess]);
    check('7.2 triggers', 'un DELETE de acceso deja su baja', '1', await total("SELECT COUNT(*) FROM sync_tombstone WHERE entity = 'userhorse' AND entityId = ?", [triggerAccess]));
    await legacyAccess(stranger.id, idTrigger, 'Trainer');
    await db.query('DELETE FROM horse WHERE id = ?', [idTrigger]);
    check('7.2 triggers', 'un DELETE de caballo deja la copia y la baja de cada usuario', '2',
      await total("SELECT COUNT(*) FROM sync_tombstone WHERE entity = 'horse' AND idHorse = ?", [idTrigger]));
  } else {
    for (const name of ['versión en UPDATE', 'firstAccessAt en INSERT', 'accessChangedAt al cambiar el nivel', 'baja de acceso', 'baja de caballo']) {
      skip('7.2 triggers', name);
    }
    // Sin triggers, el API 2.0 lee el acceso del API actual con COALESCE.
    await settle();
    const coalesced = (await call('GET', '/sync/changes', undefined, friend.token)).body.changes?.find((change) => change.id === idTrigger);
    check('7.2 sin triggers', 'el acceso del API actual sale con firstAccessAt', 'true', Boolean(coalesced?.access?.firstAccessAt));
  }

  const othersAfter = await fingerprints();
  for (const table of Object.keys(othersBefore)) {
    check('Otros usuarios', `${table}: filas/huella sin cambios`, othersBefore[table], othersAfter[table]);
  }
} finally {
  // Limpieza: lo de esta corrida. Con una lista vacía, esa parte no se ejecuta.
  const when = async (list, sql) => {
    if (list.length > 0) await db.query(sql, [list]);
  };
  await when(mine.workouts, 'DELETE FROM workouttime WHERE idWorkout IN (?)');
  await when(mine.workouts, 'DELETE FROM shareworkout WHERE idWorkout IN (?)');
  await when(mine.workouts, 'DELETE FROM userhorseworkout WHERE idWorkout IN (?)');
  await when(mine.workouts, 'DELETE FROM workout WHERE id IN (?)');
  await when(mine.horses, 'DELETE FROM userhorseworkout WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM sharehorse WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM userhorse WHERE idHorse IN (?)');
  await when(mine.horses, 'DELETE FROM horse WHERE id IN (?)');
  await when(mine.users, 'DELETE FROM sync_tombstone WHERE idUser IN (?)');
  await when(mine.horses, 'DELETE FROM sync_tombstone WHERE idHorse IN (?)');
  await db.query("DELETE FROM user WHERE email LIKE ? AND email LIKE '%@example.invalid'", [`cert-${run}-%`]);
  const leftUsers = await total("SELECT COUNT(*) FROM user WHERE email LIKE 'cert-%@example.invalid'");
  console.log(`Limpieza: cuentas cert-* que quedan: ${leftUsers}.`);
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
