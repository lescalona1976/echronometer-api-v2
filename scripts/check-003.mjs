// Ensayo en seco y verificación de la migración 003 (docs/api_v2/04-TRABAJOS.md, sección 7) contra echronometer_test.
//
//   node --env-file=.env scripts/check-003.mjs dry-run   → solo lee: si se puede aplicar y qué cambiaría
//   node --env-file=.env scripts/check-003.mjs verify    → después de aplicar: cada pieza, una por una
//
// Se niega a tocar cualquier otra base. No escribe nada: ni en dry-run ni en verify.
// Sale con 0 si todo está bien y con 1 si algo falla, para poder encadenarlo antes de `test-db.mjs migrate`.
import mysql from 'mysql2/promise';

const TEST_DB = 'echronometer_test';
const [mode] = process.argv.slice(2);
if (mode !== 'dry-run' && mode !== 'verify') throw new Error('Usage: check-003.mjs dry-run | verify');
if (process.env.DB_NAME !== TEST_DB) throw new Error(`Only ${TEST_DB} is allowed here`);

const connection = await mysql.createConnection({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: TEST_DB,
  multipleStatements: false,
  dateStrings: true,
});

const results = [];
function check(name, expected, actual) {
  const ok = String(actual) === String(expected);
  results.push({ name, expected: String(expected), got: String(actual), ok });
}
function info(name, value) {
  results.push({ name, expected: '—', got: String(value), ok: true });
}
const one = async (sql, values = []) => (await connection.query(sql, values))[0][0];
const total = async (sql, values = []) => Number(Object.values(await one(sql, values))[0]);

// Las piezas de la 003: columnas, índices, tabla y llaves.
const COLUMNS = [
  ['workout', 'updatedAt'],
  ['workout', 'version'],
  ['userhorseworkout', 'updatedAt'],
  ['shareworkout', 'tokenHash'],
  ['shareworkout', 'updatedAt'],
];
const INDEXES = [
  ['workout', 'idx_workout_updated', 1],
  ['workout', 'idx_workout_creator_updated', 1],
  ['userhorseworkout', 'idx_uhw_user_workout', 1],
  ['shareworkout', 'uk_shareworkout_token', 0],
  ['shareworkout', 'idx_shareworkout_reuse', 1],
];
const TRIGGERS = [
  'trg_workout_version',
  'trg_workouttime_touch_insert',
  'trg_workouttime_touch_update',
  'trg_workout_tombstone',
  'trg_workout_horse_change',
];

async function column(table, name) {
  return one(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS def, EXTRA AS extra
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [TEST_DB, table, name],
  );
}
async function index(table, name) {
  return one(
    `SELECT NON_UNIQUE AS nonUnique, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?
      GROUP BY NON_UNIQUE`,
    [TEST_DB, table, name],
  );
}
const tableExists = async (name) =>
  (await total('SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [TEST_DB, name])) > 0;
const collation = async (table, name) =>
  (await one(
    'SELECT CONCAT(COLUMN_TYPE, " ", COLLATION_NAME) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [TEST_DB, table, name],
  ))?.c;
// Las huellas de las columnas que el API actual usa y que la 003 no debe pisar: `lastAccessDate` tiene ON UPDATE.
const prints = async () => ({
  workout: await one('SELECT COUNT(*) AS n, BIT_XOR(CRC32(CONCAT_WS("|", id, lastAccessDate, registerDate, date))) AS crc FROM workout'),
  uhw: await one('SELECT COUNT(*) AS n, BIT_XOR(CRC32(CONCAT_WS("|", id, registerDate, isFavorite, isNew))) AS crc FROM userhorseworkout'),
  share: await one('SELECT COUNT(*) AS n, BIT_XOR(CRC32(CONCAT_WS("|", id, registerDate))) AS crc FROM shareworkout'),
});
const printText = (p) => `${p.workout.n}/${p.workout.crc} · ${p.uhw.n}/${p.uhw.crc} · ${p.share.n}/${p.share.crc}`;

try {
  const [[{ name }]] = await connection.query('SELECT DATABASE() AS name');
  if (name !== TEST_DB) throw new Error(`Connected to ${name}, not ${TEST_DB}`);
  info('MySQL', (await one('SELECT VERSION() AS v')).v);

  if (mode === 'dry-run') {
    // La 002 aplicada: la 003 usa sync_tombstone.
    check('tabla sync_tombstone (de la 002) existe', 'true', await tableExists('sync_tombstone'));

    // Que la 003 no esté aplicada ya, ni a medias.
    for (const [table, name] of COLUMNS) check(`${table}.${name} no existe todavía`, 'false', Boolean(await column(table, name)));
    for (const [table, name] of INDEXES) check(`índice ${table}.${name} no existe todavía`, 'false', Boolean(await index(table, name)));
    check('tabla workoutcomment no existe todavía', 'false', await tableExists('workoutcomment'));

    // Las llaves de workoutcomment necesitan el mismo tipo y la misma intercalación que workout.id y user.id.
    check('workout.id: tipo e intercalación', 'varchar(36) utf8mb4_0900_ai_ci', await collation('workout', 'id'));
    check('user.id: tipo e intercalación', 'varchar(36) utf8mb4_0900_ai_ci', await collation('user', 'id'));
    check('workout.id: es la llave primaria', '1',
      await total("SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'workout' AND INDEX_NAME = 'PRIMARY' AND COLUMN_NAME = 'id'", [TEST_DB]));

    // Permisos del usuario de la copia: ALTER, CREATE, INDEX y REFERENCES (las llaves) sobre la base.
    const grants = (await connection.query('SHOW GRANTS FOR CURRENT_USER()'))[0].map((row) => Object.values(row)[0]).join(' ');
    const onDb = new RegExp(`ON \`?${TEST_DB}\`?\\.\\*`).test(grants) || /ON \*\.\*/.test(grants);
    const all = /GRANT ALL PRIVILEGES/.test(grants);
    for (const privilege of ['ALTER', 'CREATE', 'INDEX', 'REFERENCES']) {
      check(`permiso ${privilege} sobre ${TEST_DB}`, 'true', onDb && (all || new RegExp(`\\b${privilege}\\b`).test(grants)));
    }
    info('permiso para triggers (SUPER o binlog confiado): 003b la corre root',
      /\bSUPER\b/.test(grants) || (await one('SELECT @@log_bin_trust_function_creators AS v')).v === 1);

    // Lo que hay, para el documento y para comparar con verify.
    info('workout: filas', await total('SELECT COUNT(*) FROM workout'));
    info('userhorseworkout: filas / repetidas de (idUser, idWorkout)',
      `${await total('SELECT COUNT(*) FROM userhorseworkout')} / ${await total('SELECT COUNT(*) - COUNT(DISTINCT idUser, idWorkout) FROM userhorseworkout')}`);
    info('shareworkout: filas (enlaces viejos, tokenHash NULL)', await total('SELECT COUNT(*) FROM shareworkout'));
    info('workouttime: filas (no cambia)', await total('SELECT COUNT(*) FROM workouttime'));
    info('huellas workout · userhorseworkout · shareworkout (comparar con verify)', printText(await prints()));
    info('triggers existentes en workout, workouttime y userhorseworkout', (await connection.query(
      "SELECT GROUP_CONCAT(TRIGGER_NAME ORDER BY TRIGGER_NAME) AS t FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE IN ('workout', 'workouttime', 'userhorseworkout')",
      [TEST_DB],
    ))[0][0].t ?? 'ninguno');
  } else {
    // Cada columna, con su tipo y su valor por defecto.
    const expected = {
      'workout.updatedAt': 'datetime(3)|NO|DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)',
      'workout.version': 'int|NO|',
      'userhorseworkout.updatedAt': 'datetime(3)|NO|DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)',
      'shareworkout.tokenHash': 'char(64)|YES|',
      'shareworkout.updatedAt': 'datetime(3)|NO|DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)',
    };
    for (const [table, name] of COLUMNS) {
      const found = await column(table, name);
      check(`${table}.${name}`, expected[`${table}.${name}`], found ? `${found.type}|${found.nullable}|${found.extra}` : 'falta');
    }
    check('workout.version: valor por defecto 1', '1', (await column('workout', 'version'))?.def);
    const columnsByIndex = {
      idx_workout_updated: 'updatedAt,id',
      idx_workout_creator_updated: 'createdBy,updatedAt,id',
      idx_uhw_user_workout: 'idUser,idWorkout',
      uk_shareworkout_token: 'tokenHash',
      idx_shareworkout_reuse: 'idWorkout,idUser',
    };
    for (const [table, name, nonUnique] of INDEXES) {
      const found = await index(table, name);
      check(`índice ${table}.${name}`, `${columnsByIndex[name]}|${nonUnique}`, found ? `${found.columns}|${found.nonUnique}` : 'falta');
    }

    check('tabla workoutcomment', 'true', await tableExists('workoutcomment'));
    check('workoutcomment: columnas', 'id,idWorkout,idUser,comments,isVisibleComments,registerDate,updatedAt',
      (await one(
        'SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY ORDINAL_POSITION) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        [TEST_DB, 'workoutcomment'],
      )).c);
    check('workoutcomment: regla única (idWorkout, idUser)', 'idWorkout,idUser|0',
      await index('workoutcomment', 'uk_workoutcomment_workout_user').then((found) => (found ? `${found.columns}|${found.nonUnique}` : 'falta')));
    check('workoutcomment: llaves en cascada', 'fk_workoutcomment_user→user CASCADE, fk_workoutcomment_workout→workout CASCADE',
      (await one(
        `SELECT GROUP_CONCAT(CONCAT(CONSTRAINT_NAME, '→', REFERENCED_TABLE_NAME, ' ', DELETE_RULE) ORDER BY CONSTRAINT_NAME SEPARATOR ', ') AS f
           FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = 'workoutcomment'`,
        [TEST_DB],
      )).f);
    check('workoutcomment: filas (nace vacía)', '0', await total('SELECT COUNT(*) FROM workoutcomment'));

    // Nada se rellenó ni se pisó.
    check('workout: versión distinta de 1', '0', await total('SELECT COUNT(*) FROM workout WHERE version <> 1'));
    check('shareworkout: con tokenHash (aún ninguno del API 2.0)', '0', await total('SELECT COUNT(*) FROM shareworkout WHERE tokenHash IS NOT NULL'));
    info('huellas workout · userhorseworkout · shareworkout (iguales que en dry-run)', printText(await prints()));

    // Los triggers (003b): aparte, los corre root.
    const present = (await connection.query(
      'SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME IN (?)',
      [TEST_DB, TRIGGERS],
    ))[0].map((row) => row.name);
    info('triggers de la 003b presentes', present.length === 0 ? 'ninguno (falta correr 003b con root)' : present.sort().join(', '));
  }
} finally {
  await connection.end();
}

const failed = results.filter((result) => !result.ok);
console.log(`check-003 ${mode} en ${TEST_DB}`);
console.log('| Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|');
for (const result of results) console.log(`| ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
