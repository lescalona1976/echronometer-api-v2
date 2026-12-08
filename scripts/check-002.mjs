// Ensayo en seco y verificación de la migración 002 (docs/api_v2/03-CABALLOS.md, sección 7) contra echronometer_test.
//
//   node --env-file=.env scripts/check-002.mjs dry-run   → solo lee: si se puede aplicar y qué cambiaría
//   node --env-file=.env scripts/check-002.mjs verify    → después de aplicar: cada pieza, una por una
//
// Se niega a tocar cualquier otra base. No escribe nada: ni en dry-run ni en verify.
// Sale con 0 si todo está bien y con 1 si algo falla, para poder encadenarlo antes de `test-db.mjs migrate`.
import mysql from 'mysql2/promise';

const TEST_DB = 'echronometer_test';
const [mode] = process.argv.slice(2);
if (mode !== 'dry-run' && mode !== 'verify') throw new Error('Usage: check-002.mjs dry-run | verify');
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

// Las piezas de la 002: columnas, índices y tabla.
const COLUMNS = [
  ['horse', 'updatedAt'],
  ['horse', 'version'],
  ['userhorse', 'updatedAt'],
  ['userhorse', 'version'],
  ['userhorse', 'firstAccessAt'],
  ['userhorse', 'accessChangedAt'],
  ['sharehorse', 'tokenHash'],
  ['sharehorse', 'expiresAt'],
  ['sharehorse', 'updatedAt'],
];
const INDEXES = [
  ['horse', 'idx_horse_updated', 1],
  ['userhorse', 'idx_userhorse_user_updated', 1],
  ['userhorse', 'uk_userhorse_user_horse', 0],
  ['sharehorse', 'uk_sharehorse_token', 0],
];
const TRIGGERS = ['trg_horse_version', 'trg_userhorse_version', 'trg_userhorse_first_access', 'trg_userhorse_tombstone', 'trg_horse_tombstone'];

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
// La huella de `registerDate` de los accesos: si la migración la pisara, cambiaría.
const registerDatePrint = async () =>
  (await one('SELECT COUNT(*) AS n, BIT_XOR(CRC32(CONCAT_WS("|", id, registerDate))) AS crc FROM userhorse'));

try {
  const [[{ name }]] = await connection.query('SELECT DATABASE() AS name');
  if (name !== TEST_DB) throw new Error(`Connected to ${name}, not ${TEST_DB}`);
  info('MySQL', (await one('SELECT VERSION() AS v')).v);

  if (mode === 'dry-run') {
    // Que no esté aplicada ya, ni a medias.
    for (const [table, name] of COLUMNS) check(`${table}.${name} no existe todavía`, 'false', Boolean(await column(table, name)));
    for (const [table, name] of INDEXES) check(`índice ${table}.${name} no existe todavía`, 'false', Boolean(await index(table, name)));
    check('tabla sync_tombstone no existe todavía', 'false', await tableExists('sync_tombstone'));

    // La regla única: sin duplicados, o el ALTER falla.
    check('userhorse: duplicados (idUser, idHorse)', '0',
      await total('SELECT COUNT(*) FROM (SELECT idUser, idHorse FROM userhorse GROUP BY idUser, idHorse HAVING COUNT(*) > 1) d'));
    check('userhorse: filas sin registerDate', '0', await total('SELECT COUNT(*) FROM userhorse WHERE registerDate IS NULL'));

    // Permisos del usuario de la copia: ALTER, CREATE, INDEX y UPDATE sobre la base.
    const grants = (await connection.query('SHOW GRANTS FOR CURRENT_USER()'))[0].map((row) => Object.values(row)[0]).join(' ');
    const onDb = new RegExp(`ON \`?${TEST_DB}\`?\\.\\*`).test(grants) || /ON \*\.\*/.test(grants);
    const all = /GRANT ALL PRIVILEGES/.test(grants);
    for (const privilege of ['ALTER', 'CREATE', 'INDEX', 'UPDATE']) {
      check(`permiso ${privilege} sobre ${TEST_DB}`, 'true', onDb && (all || new RegExp(`\\b${privilege}\\b`).test(grants)));
    }
    info('permiso para triggers (SUPER o binlog confiado): 002b la corre root',
      /\bSUPER\b/.test(grants) || (await one('SELECT @@log_bin_trust_function_creators AS v')).v === 1);

    // Qué tocaría el relleno y cuánto pesan las tablas.
    info('userhorse: filas que recibe firstAccessAt', await total('SELECT COUNT(*) FROM userhorse'));
    info('userhorse: bloqueados que reciben accessChangedAt',
      await total("SELECT COUNT(*) FROM userhorse WHERE accessType IN ('Blocked', 'Suspended')"));
    info('horse: filas', await total('SELECT COUNT(*) FROM horse'));
    info('sharehorse: filas (enlaces viejos, tokenHash NULL)', await total('SELECT COUNT(*) FROM sharehorse'));
    const print = await registerDatePrint();
    info('userhorse.registerDate: filas/huella (comparar con verify)', `${print.n}/${print.crc}`);
    info('triggers existentes en horse y userhorse', (await connection.query(
      "SELECT GROUP_CONCAT(TRIGGER_NAME) AS t FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE IN ('horse', 'userhorse')",
      [TEST_DB],
    ))[0][0].t ?? 'ninguno');
  } else {
    // Cada columna, con su tipo y su valor por defecto.
    const expected = {
      'horse.updatedAt': 'datetime(3)|NO|DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)',
      'horse.version': 'int|NO|',
      'userhorse.updatedAt': 'datetime(3)|NO|DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)',
      'userhorse.version': 'int|NO|',
      'userhorse.firstAccessAt': 'datetime|YES|',
      'userhorse.accessChangedAt': 'datetime|YES|',
      'sharehorse.tokenHash': 'char(64)|YES|',
      'sharehorse.expiresAt': 'datetime|YES|',
      'sharehorse.updatedAt': 'datetime(3)|NO|DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)',
    };
    for (const [table, name] of COLUMNS) {
      const found = await column(table, name);
      check(`${table}.${name}`, expected[`${table}.${name}`], found ? `${found.type}|${found.nullable}|${found.extra}` : 'falta');
    }
    check('horse.version: valor por defecto 1', '1', (await column('horse', 'version'))?.def);
    const columnsByIndex = {
      idx_horse_updated: 'updatedAt,id',
      idx_userhorse_user_updated: 'idUser,updatedAt,id',
      uk_userhorse_user_horse: 'idUser,idHorse',
      uk_sharehorse_token: 'tokenHash',
    };
    for (const [table, name, nonUnique] of INDEXES) {
      const found = await index(table, name);
      check(`índice ${table}.${name}`, `${columnsByIndex[name]}|${nonUnique}`, found ? `${found.columns}|${found.nonUnique}` : 'falta');
    }
    check('tabla sync_tombstone', 'true', await tableExists('sync_tombstone'));
    check('sync_tombstone: columnas', 'id,entity,entityId,idUser,idHorse,deletedAt,payload',
      (await one(
        'SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY ORDINAL_POSITION) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        [TEST_DB, 'sync_tombstone'],
      )).c);

    // El relleno: todos con firstAccessAt; sin pisar registerDate (si lo hubiera pisado, ya no serían iguales).
    check('userhorse: sin firstAccessAt', '0', await total('SELECT COUNT(*) FROM userhorse WHERE firstAccessAt IS NULL'));
    check('userhorse: firstAccessAt distinto de registerDate (registerDate pisada)', '0',
      await total('SELECT COUNT(*) FROM userhorse WHERE firstAccessAt <> registerDate'));
    check('userhorse: bloqueados sin accessChangedAt', '0',
      await total("SELECT COUNT(*) FROM userhorse WHERE accessType IN ('Blocked', 'Suspended') AND accessChangedAt IS NULL"));
    check('userhorse: no bloqueados con accessChangedAt', '0',
      await total("SELECT COUNT(*) FROM userhorse WHERE accessType NOT IN ('Blocked', 'Suspended') AND accessChangedAt IS NOT NULL"));
    check('horse: versión distinta de 1', '0', await total('SELECT COUNT(*) FROM horse WHERE version <> 1'));
    check('sharehorse: con tokenHash (aún ninguno del API 2.0)', '0', await total('SELECT COUNT(*) FROM sharehorse WHERE tokenHash IS NOT NULL'));
    const print = await registerDatePrint();
    info('userhorse.registerDate: filas/huella (igual que en dry-run)', `${print.n}/${print.crc}`);

    // Los triggers (002b): aparte, los corre root.
    const present = (await connection.query(
      'SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME IN (?)',
      [TEST_DB, TRIGGERS],
    ))[0].map((row) => row.name);
    info('triggers de la 002b presentes', present.length === 0 ? 'ninguno (falta correr 002b con root)' : present.sort().join(', '));
  }
} finally {
  await connection.end();
}

const failed = results.filter((result) => !result.ok);
console.log(`check-002 ${mode} en ${TEST_DB}`);
console.log('| Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|');
for (const result of results) console.log(`| ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
