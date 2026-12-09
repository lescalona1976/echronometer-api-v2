// Ensayo en seco y verificación de la migración 004 (docs/api_v2/04-TRABAJOS.md, sección 7.5) contra echronometer_test.
//
//   node --env-file=.env scripts/check-004.mjs dry-run   → solo lee: si se puede aplicar y qué hay
//   node --env-file=.env scripts/check-004.mjs verify    → después de aplicar: la columna y que nada más cambió
//
// Se niega a tocar cualquier otra base. No escribe nada: ni en dry-run ni en verify.
// Sale con 0 si todo está bien y con 1 si algo falla, para poder encadenarlo antes de `test-db.mjs migrate`.
import mysql from 'mysql2/promise';

const TEST_DB = 'echronometer_test';
const [mode] = process.argv.slice(2);
if (mode !== 'dry-run' && mode !== 'verify') throw new Error('Usage: check-004.mjs dry-run | verify');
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
  results.push({ name, expected: String(expected), got: String(actual), ok: String(actual) === String(expected) });
}
function info(name, value) {
  results.push({ name, expected: '—', got: String(value), ok: true });
}
const one = async (sql, values = []) => (await connection.query(sql, values))[0][0];
const total = async (sql, values = []) => Number(Object.values(await one(sql, values))[0]);

const column = (name) =>
  one(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS def
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'workout' AND COLUMN_NAME = ?`,
    [TEST_DB, name],
  );
// La huella de lo que no debe moverse: las columnas del API actual, la versión y la hora del cursor de cada trabajo.
const print = async () => {
  const p = await one(
    'SELECT COUNT(*) AS n, BIT_XOR(CRC32(CONCAT_WS("|", id, lastAccessDate, registerDate, date, version, updatedAt))) AS crc FROM workout',
  );
  return `${p.n}/${p.crc}`;
};

try {
  const [[{ name }]] = await connection.query('SELECT DATABASE() AS name');
  if (name !== TEST_DB) throw new Error(`Connected to ${name}, not ${TEST_DB}`);
  info('MySQL', (await one('SELECT VERSION() AS v')).v);

  if (mode === 'dry-run') {
    // La 003 aplicada (version y updatedAt) y la 004 todavía no.
    check('workout.version (de la 003) existe', 'true', Boolean(await column('version')));
    check('workout.updatedAt (de la 003) existe', 'true', Boolean(await column('updatedAt')));
    check('workout.utcOffset no existe todavía', 'false', Boolean(await column('utcOffset')));

    const grants = (await connection.query('SHOW GRANTS FOR CURRENT_USER()'))[0].map((row) => Object.values(row)[0]).join(' ');
    const onDb = new RegExp(`ON \`?${TEST_DB}\`?\\.\\*`).test(grants) || /ON \*\.\*/.test(grants);
    check(`permiso ALTER sobre ${TEST_DB}`, 'true', onDb && (/GRANT ALL PRIVILEGES/.test(grants) || /\bALTER\b/.test(grants)));

    info('workout: filas', await total('SELECT COUNT(*) FROM workout'));
    info('huella workout, con version y updatedAt (comparar con verify)', await print());
  } else {
    const found = await column('utcOffset');
    check('workout.utcOffset: tipo, vacío permitido y sin valor por defecto', 'smallint|YES|null',
      found ? `${found.type}|${found.nullable}|${found.def}` : 'falta');
    check('workout.utcOffset: filas con valor (nace vacía)', '0', await total('SELECT COUNT(*) FROM workout WHERE utcOffset IS NOT NULL'));
    info('huella workout, con version y updatedAt (igual que en dry-run)', await print());
  }
} finally {
  await connection.end();
}

const failed = results.filter((result) => !result.ok);
console.log(`check-004 ${mode} en ${TEST_DB}`);
console.log('| Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|');
for (const result of results) console.log(`| ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
