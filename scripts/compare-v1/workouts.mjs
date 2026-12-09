// Trabajos: el API 1 frente al API 2.0 (docs/api_v2/04-TRABAJOS.md; precedente: api_eauction_v2/scripts/compare-v1/workouts.mjs).
//
//   1. scripts/tunnel.sh (o un túnel propio al 33306)
//   2. V1_JWT_KEY=<32+> node scripts/compare-v1/run-v1.mjs ~/Development/APIs/compare/api_echronometer_v1   (puerto 4901)
//   3. V1_JWT_KEY=<la misma> node scripts/compare-v1/workouts.mjs v1
//
// Modo `v1`: la línea de base. Comprueba en la práctica las reglas del API 1 que el 04 cita (quién crea, quién ve, quién borra,
// qué guarda) y mide sus tiempos: mediana de 5. Los tiempos llevan la latencia del túnel.
// - Solo echronometer_test. Cuentas `cert-…@example.invalid`, creadas en la base (el login del API 1 rechaza `.invalid`): sus
//   tokens se firman con la llave de la copia local, que es lo único que mira su middleware (checkauth.js:93-98).
// - La lectura pesada usa, solo leyendo, el usuario con más trabajos visibles: su token se firma igual, en la copia local.
// - Todo lo creado se borra al final, también las bajas que anotaron los triggers.
import { createHmac, randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { V1, call, median } from './lib.mjs';

const require = createRequire(`${process.cwd()}/package.json`);
const mysql = require('mysql2/promise');
process.loadEnvFile('.env');
const e = process.env;
const TEST_DB = 'echronometer_test';
if (e.DB_NAME !== TEST_DB) throw new Error(`Only ${TEST_DB} is allowed here`);
const KEY = e.V1_JWT_KEY;
if (!KEY || KEY.length < 32) throw new Error('Set V1_JWT_KEY, the same one run-v1.mjs uses');
const [mode] = process.argv.slice(2);
if (mode !== 'v1') throw new Error('Usage: workouts.mjs v1');

const db = await mysql.createConnection({ host: e.DB_HOST, port: +e.DB_PORT, user: e.DB_USER, password: e.DB_PASSWORD, database: TEST_DB, dateStrings: true });
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}`);
const one = async (sql, v = []) => (await db.query(sql, v))[0][0];
const all = async (sql, v = []) => (await db.query(sql, v))[0];
const total = async (sql, v = []) => Number(Object.values(await one(sql, v))[0]);

// El token del API 1: HS256 con la llave de la copia, con el id del usuario (lo que lee checkauth).
const b64 = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
function token(id) {
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ id, iat: now, exp: now + 3600 })}`;
  return `${head}.${createHmac('sha256', KEY).update(head).digest('base64url')}`;
}

const results = [];
const check = (section, name, expected, actual) =>
  results.push({ section, name, expected: String(expected), got: String(actual), ok: String(expected) === String(actual) });
const info = (section, name, value) => results.push({ section, name, expected: '—', got: String(value), ok: true });

const run = randomUUID().slice(0, 8);
const mine = { users: [], horses: [], workouts: [] };
const md5 = (v) => createHash('md5').update(v).digest('hex');
async function user(label) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO user (id, firstName, lastName, email, password, password_type, phoneNumber, language, emailVerified, status)
     VALUES (?, ?, 'Cert', ?, ?, 'md5', '555', 'es', 1, 1)`,
    [id, label, `cert-${run}-${label}@example.invalid`, md5(randomUUID())],
  );
  mine.users.push(id);
  return { id, t: token(id) };
}
async function access(idUser, idHorse, accessType, daysAgo = 0) {
  await db.query(
    `INSERT INTO userhorse (id, idUser, idHorse, accessType, isNew, isFavorite, registerDate, createdBy)
     VALUES (?, ?, ?, ?, 0, 0, NOW() - INTERVAL ? DAY, ?)`,
    [randomUUID(), idUser, idHorse, accessType, daysAgo, idUser],
  );
}
// La fecha del trabajo como la manda la 2.3.1: hora local sin zona.
const localDate = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 19);
const clock = (cs) => { const p = (n) => String(n).padStart(2, '0'); const s = Math.floor(cs / 100); return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}.${p(cs % 100)}`; };
function body(id, idHorse, daysAgo, totals = [1300, 2560, 3810]) {
  return {
    id, idHorse, date: localDate(daysAgo), trainer: 'Cert', jockey: '', racecourse: '', surface: 'Dirt', distance: '05 Furlongs',
    workoutType: 'Breezing', workoutTime: clock(totals.at(-1)), trackCondition: 'good', customColor: '',
    media: [{ filename: 'https://example.invalid/a.jpg', type: 'image/jpeg', visibility: 'public', uploadedAt: new Date().toISOString(), description: '' },
            { filename: 'https://example.invalid/b.m4a', type: 'audio/mp4', visibility: 'private', uploadedAt: new Date().toISOString(), description: '' }],
    isCalendar: 0, comments: 'cert privado', isVisibleComments: 0,
    times: totals.map((t, i) => ({ lap: String(i + 1).padStart(2, '0'), time: clock(t - (i ? totals[i - 1] : 0)), total: clock(t) })),
  };
}
const ids = async (u, idHorse) => {
  const r = await call(V1, '/api/workout/', { method: 'GET', token: u.t, query: { idHorse, pageSize: 100, pageNumber: 1 } });
  return (r.json?.data ?? []).map((w) => w.id).sort();
};
const timed = async (fn) => { const ms = []; for (let i = 0; i < 5; i++) ms.push((await fn(i)).ms); return Math.round(median(ms)); };

try {
  const withTriggers = (await total("SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME LIKE 'trg_workout%'", [TEST_DB])) >= 3;
  info('0', 'triggers de la 003b', withTriggers ? 'presentes' : 'ausentes');
  const O = await user('owner'), T = await user('trainer'), G = await user('guest'), B = await user('blocked'), X = await user('outsider');
  const H = randomUUID();
  await db.query("INSERT INTO horse (id, name, gender, status, createdBy, updatedBy) VALUES (?, ?, 'colt', 1, ?, ?)", [H, `Cert ${run}`, O.id, O.id]);
  mine.horses.push(H);
  await access(O.id, H, 'Owner', 60);
  await access(T.id, H, 'Trainer', 60);
  await access(G.id, H, 'Guest', 5);
  await access(B.id, H, 'Blocked', 10);

  // 4.2 Crear: el Trainer, con 3 lapsos y 2 archivos. Qué guarda el API 1.
  const w1 = randomUUID(); mine.workouts.push(w1);
  const c1 = await call(V1, '/api/workout/', { token: T.t, body: body(w1, H, 30) });
  check('4.2 crear', 'Trainer crea (30 días atrás)', 201, c1.status);
  const laps = await all('SELECT lap, time, total, speed FROM workouttime WHERE idWorkout = ? ORDER BY lap', [w1]);
  check('4.2 crear', 'lapsos guardados como "01" y HH:MM:SS.CC', '01 00:00:13.00 00:00:13.00|02 00:00:12.60 00:00:25.60|03 00:00:12.50 00:00:38.10',
    laps.map((l) => `${l.lap} ${l.time} ${l.total}`).join('|'));
  // calculate_lap_speed_mph redondea en DECIMAL: round(200/1609.34, 6) / round(s/3600, 6) = 0.124275 / 0.003611.
  check('4.2 crear', 'velocidad del trigger, 200 m en 13,00 s (mph)', '34.416', laps[0]?.speed);
  check('4.2 crear', 'filas userhorseworkout: 4 accesos + el creador repetido (origen de las 195 repetidas)', 5, await total('SELECT COUNT(*) FROM userhorseworkout WHERE idWorkout = ?', [w1]));
  if (withTriggers) info('4.2 crear', 'version tras el alta con 3 lapsos (cada lapso la sube)', (await one('SELECT version FROM workout WHERE id = ?', [w1])).version);

  // 4.2 Crear sin acceso al caballo: el API 1 lo deja (04, § 2).
  const wx = randomUUID(); mine.workouts.push(wx);
  check('4.2 crear', 'alguien sin acceso crea en el caballo (fallo del API 1)', 201, (await call(V1, '/api/workout/', { token: X.t, body: body(wx, H, 2) })).status);
  // El Guest crea: el API 1 también lo deja.
  const wg = randomUUID(); mine.workouts.push(wg);
  check('4.2 crear', 'el Guest crea (el API 1 lo deja)', 201, (await call(V1, '/api/workout/', { token: G.t, body: body(wg, H, 1) })).status);
  // Uno reciente del Owner, para la ventana del bloqueado.
  const wo = randomUUID(); mine.workouts.push(wo);
  await call(V1, '/api/workout/', { token: O.t, body: body(wo, H, 1) });

  // § 3 La ventana. El Guest entró hace 5 días y ve el de hace 30 (fallo); el bloqueado (hace 10) no ve los recientes.
  const seenG = await ids(G, H), seenB = await ids(B, H);
  check('3 ventana', 'Guest ve el trabajo anterior a su acceso (fallo del API 1)', true, seenG.includes(w1));
  check('3 ventana', 'bloqueado ve el anterior a su bloqueo', true, seenB.includes(w1));
  check('3 ventana', 'bloqueado ve el posterior del Owner: el reparto le dio fila (fallo del API 1)', true, seenB.includes(wo));
  check('3 ventana', 'bloqueado ve el posterior que él no creó pero tiene fila userhorseworkout', true, seenB.includes(wx));
  const listed = (await call(V1, '/api/workout/', { method: 'GET', token: G.t, query: { idHorse: H } })).json?.data?.find((w) => w.id === w1);
  check('3 ventana', 'el comentario privado del Trainer le llega al Guest (fallo del API 1)', 'cert privado', listed?.comments);
  check('3 ventana', 'el archivo privado le llega al Guest (fallo del API 1)', 2, listed?.media?.length);

  // 4.2 Editar: el Owner edita el del Trainer; sin `media` en el cuerpo, el API 1 la borra.
  const u1 = await call(V1, `/api/workout/${w1}`, { method: 'PUT', token: O.t, body: { ...body(w1, H, 30), media: undefined, trainer: 'Editado' } });
  check('4.2 editar', 'Owner edita el del Trainer', 200, u1.status);
  check('4.2 editar', 'media tras un PUT sin media (el reemplazo total la borra)', 'null', (await one('SELECT media FROM workout WHERE id = ?', [w1])).media);
  check('4.2 editar', 'Guest edita', 403, (await call(V1, `/api/workout/${w1}`, { method: 'PUT', token: G.t, body: body(w1, H, 30) })).status);
  check('4.2 editar', 'lapsos tras un PUT con otros lapsos (los ignora)', 3, await total('SELECT COUNT(*) FROM workouttime WHERE idWorkout = ?', [w1]));

  // 4.3 Marcas.
  check('4.3 marcas', 'Guest marca favorito', 200, (await call(V1, `/api/workout/${w1}/status`, { token: G.t, body: { isFavorite: true } })).status);
  check('4.3 marcas', 'bloqueado marca favorito (el API 1 lo deja)', 200, (await call(V1, `/api/workout/${w1}/status`, { token: B.t, body: { isFavorite: true } })).status);

  // 4.2 Asignar caballo a uno sin caballo: el bloqueado puede (fallo).
  const wn = randomUUID(); mine.workouts.push(wn);
  await call(V1, '/api/workout/', { token: B.t, body: body(wn, '', 1) });
  check('4.2 asignar', 'bloqueado asigna el caballo a su trabajo sin caballo (fallo del API 1)', 200, (await call(V1, `/api/workout/${wn}/horse`, { token: B.t, body: { idHorse: H } })).status);

  // 4.7 Enlace: el id lo pone el teléfono; el GET público devuelve todos los archivos.
  const ref = randomUUID();
  const s1 = await call(V1, `/api/workout/${wo}/shared-link`, { token: O.t, body: { referenceId: ref, sharePhoto: true, shareVideo: true, shareAudio: true } });
  check('4.7 enlace', 'Owner genera enlace', true, s1.status === 200 || s1.status === 201);
  check('4.7 enlace', 'Guest genera enlace', 403,
    (await call(V1, `/api/workout/${wo}/shared-link`, { token: G.t, body: { referenceId: randomUUID(), sharePhoto: true } })).status);
  const pub = await call(V1, '/api/workout/share', { method: 'GET', query: { ref } });
  info('4.7 enlace', 'GET /share?ref: estado y tipo de respuesta', `${pub.status} ${typeof pub.json === 'string' ? 'HTML' : 'JSON'}`);
  info('4.7 enlace', 'el archivo privado sale en la página pública', typeof pub.json === 'string' ? pub.json.includes('b.m4a') : JSON.stringify(pub.json).includes('b.m4a'));

  // 4.5 Borrar: el Guest «borra» y solo se lo quita a sí mismo; el creador borra de verdad.
  const dG = await call(V1, `/api/workout/${w1}`, { method: 'DELETE', token: G.t });
  check('4.5 borrar', 'Guest borra el del Trainer', 403, dG.status);
  check('4.5 borrar', '… y el trabajo sigue en la base', 1, await total('SELECT COUNT(*) FROM workout WHERE id = ?', [w1]));
  check('4.5 borrar', 'Owner borra el del Trainer (no es el creador): el trabajo sigue', 1,
    (await call(V1, `/api/workout/${w1}`, { method: 'DELETE', token: O.t }), await total('SELECT COUNT(*) FROM workout WHERE id = ?', [w1])));
  check('4.5 borrar', 'el creador (Trainer) borra: ya no está', 0,
    (await call(V1, `/api/workout/${w1}`, { method: 'DELETE', token: T.t }), await total('SELECT COUNT(*) FROM workout WHERE id = ?', [w1])));
  if (withTriggers) {
    const tomb = await one("SELECT COUNT(*) n, SUM(payload IS NOT NULL) copias, MAX(IF(JSON_TYPE(payload->'$.laps') = 'NULL', NULL, JSON_LENGTH(payload->'$.laps'))) laps FROM sync_tombstone WHERE entity = 'workout' AND entityId = ?", [w1]);
    // El API 1 borra los lapsos antes que el trabajo (deleteWorkout, línea 1202): la copia sale sin ellos.
    check('4.5 borrar', 'baja del trigger: copia, sin lapsos (el API 1 los borró antes)', '1 copia, lapsos null', `${tomb.copias} copia, lapsos ${tomb.laps ?? 'null'}`);
    info('4.5 borrar', 'filas de baja por usuario (los del caballo y el creador)', Number(tomb.n) - 1);
  }

  // Tiempos, mediana de 5 (ms, con el túnel).
  const tCreate = await timed(async () => { const id = randomUUID(); mine.workouts.push(id); return call(V1, '/api/workout/', { token: O.t, body: body(id, H, 3) }); });
  info('tiempos', 'crear con 3 lapsos (POST /api/workout/)', `${tCreate} ms`);
  info('tiempos', 'editar (PUT /:id)', `${await timed(() => call(V1, `/api/workout/${wo}`, { method: 'PUT', token: O.t, body: body(wo, H, 1) }))} ms`);
  info('tiempos', 'favorito (POST /:id/status)', `${await timed((i) => call(V1, `/api/workout/${wo}/status`, { token: O.t, body: { isFavorite: i % 2 === 0 } }))} ms`);
  const tDel = await timed(async () => { const id = randomUUID(); mine.workouts.push(id); await call(V1, '/api/workout/', { token: O.t, body: body(id, H, 3) }); return call(V1, `/api/workout/${id}`, { method: 'DELETE', token: O.t }); });
  info('tiempos', 'borrar (DELETE /:id)', `${tDel} ms`);

  // La descarga completa del que más trabajos ve, como la hace la 2.3.1 (páginas de 100 hasta el total). Solo lee.
  const heavy = await one(`SELECT u.id, COUNT(DISTINCT w.id) n FROM user u JOIN userhorse uh ON uh.idUser = u.id JOIN workout w ON w.idHorse = uh.idHorse AND w.status = 1
                           WHERE u.status = 1 AND u.email NOT LIKE 'cert-%' GROUP BY u.id ORDER BY n DESC LIMIT 1`);
  const ht = token(heavy.id);
  const download = async () => {
    let page = 1, pages = 1, ms = 0, got = 0, bytes = 0;
    do {
      const r = await call(V1, '/api/workout/', { method: 'GET', token: ht, query: { pageNumber: page, pageSize: 100 } });
      ms += r.ms; bytes += r.bytes; got += r.json?.data?.length ?? 0; pages = Math.ceil((r.json?.total ?? 0) / 100); page++;
    } while (page <= pages);
    return { ms, got, pages, bytes };
  };
  const runs = []; for (let i = 0; i < 5; i++) runs.push(await download());
  info('tiempos', 'descarga completa del que más ve (páginas de 100)', `${runs[0].got} trabajos, ${runs[0].pages} páginas, ${Math.round(runs[0].bytes / 1024)} KB, mediana ${Math.round(median(runs.map((r) => r.ms)))} ms`);
  info('tiempos', 'una página de 100 (GET /api/workout/)', `${await timed(() => call(V1, '/api/workout/', { method: 'GET', token: ht, query: { pageNumber: 1, pageSize: 100 } }))} ms`);
} finally {
  // Limpieza: lo de esta corrida y las bajas que anotó.
  if (mine.workouts.length) {
    await db.query('DELETE FROM shareworkout WHERE idWorkout IN (?)', [mine.workouts]);
    await db.query('DELETE FROM userhorseworkout WHERE idWorkout IN (?)', [mine.workouts]);
    await db.query('DELETE FROM workout WHERE id IN (?)', [mine.workouts]);
  }
  if (mine.horses.length) {
    await db.query('DELETE FROM userhorse WHERE idHorse IN (?)', [mine.horses]);
    await db.query('DELETE FROM horse WHERE id IN (?)', [mine.horses]);
  }
  if (mine.users.length) {
    await db.query('DELETE FROM userhorseworkout WHERE idUser IN (?)', [mine.users]);
    await db.query('DELETE FROM user WHERE id IN (?)', [mine.users]);
  }
  const ent = [...mine.workouts, ...mine.horses];
  if (ent.length) await db.query('DELETE FROM sync_tombstone WHERE entityId IN (?) OR idHorse IN (?)', [ent, mine.horses.length ? mine.horses : ['-']]);
  await db.query("DELETE FROM sync_tombstone WHERE entity = 'userhorse' AND idUser IN (?)", [mine.users.length ? mine.users : ['-']]);
  info('limpieza', 'cuentas cert de esta corrida que quedan', await total('SELECT COUNT(*) FROM user WHERE email LIKE ?', [`cert-${run}-%`]));
  await db.end();
}

const failed = results.filter((r) => !r.ok);
console.log(`compare-v1 workouts ${mode} en ${TEST_DB}`);
console.log('| Sección | Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|---|');
for (const r of results) console.log(`| ${r.section} | ${r.name} | ${r.expected} | ${r.got} | ${r.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} correctos.`);
process.exit(failed.length ? 1 : 0);
