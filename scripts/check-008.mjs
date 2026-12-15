// Ensayo en seco y verificación de la migración 008 (docs/api_v2/04-TRABAJOS.md, 4.7b) contra echronometer_test.
//
//   node --env-file=.env scripts/check-008.mjs dry-run   → solo lee: si se puede aplicar
//   node --env-file=.env scripts/check-008.mjs verify    → después: la tabla, sus llaves y su colación, vacía, y que nada más cambió
//
// Se niega a tocar cualquier otra base. No escribe nada. Sale con 0 si todo está bien y con 1 si algo falla. Molde: check-006.mjs.
import { createHash } from 'node:crypto';
import mysql from 'mysql2/promise';

const TEST_DB = 'echronometer_test';
const TABLE = 'workout_received';
const [mode] = process.argv.slice(2);
if (!['dry-run', 'verify'].includes(mode)) throw new Error('Usage: check-008.mjs dry-run | verify');
if (process.env.DB_NAME !== TEST_DB) throw new Error(`Only ${TEST_DB} is allowed here`);

const connection = await mysql.createConnection({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: TEST_DB,
  multipleStatements: false,
});
const results = [];
const check = (name, expected, got) => results.push({ name, expected: String(expected), got: String(got), ok: String(got) === String(expected) });
const info = (name, value) => results.push({ name, expected: '—', got: String(value), ok: true });
const all = async (sql, values = []) => (await connection.query(sql, values))[0];

try {
  const [{ name }] = await all('SELECT DATABASE() AS name');
  if (name !== TEST_DB) throw new Error(`Connected to ${name}, not ${TEST_DB}`);
  info('MySQL', (await all('SELECT VERSION() AS v'))[0].v);
  const exists = (await all('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [TEST_DB, TABLE]))[0].n;

  if (mode === 'dry-run') {
    check('la tabla nueva no existe todavía', 0, exists);
    const ids = await all(
      "SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME, ' ', COLUMN_TYPE, ' ', COLLATION_NAME) AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'shareworkout' AND COLUMN_NAME IN ('id', 'idWorkout') ORDER BY COLUMN_NAME",
      [TEST_DB],
    );
    check('shareworkout: la forma con la que se une', 'shareworkout.id varchar(36) utf8mb4_0900_ai_ci,shareworkout.idWorkout varchar(36) utf8mb4_0900_ai_ci', ids.map((row) => row.d).join());
  } else {
    check('la tabla existe', 1, exists);
    const columns = await all(
      "SELECT CONCAT(COLUMN_NAME, ' ', COLUMN_TYPE, ' ', IS_NULLABLE, ' ', COALESCE(COLLATION_NAME, '-')) AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
      [TEST_DB, TABLE],
    );
    check(
      'sus columnas',
      ['idUser varchar(36) NO utf8mb4_0900_ai_ci', 'idShare varchar(36) NO utf8mb4_0900_ai_ci', 'idWorkout varchar(36) NO utf8mb4_0900_ai_ci', 'isFavorite tinyint NO -', 'createdAt datetime(3) NO -', 'updatedAt datetime(3) NO -'].join(),
      columns.map((row) => row.d).join(),
    );
    const keys = await all(
      "SELECT CONCAT(INDEX_NAME, ':', GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX)) AS k FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? GROUP BY INDEX_NAME ORDER BY INDEX_NAME",
      [TEST_DB, TABLE],
    );
    // El orden de MySQL entre mayúsculas y minúsculas depende de la colación: se ordena aquí.
    check('la clave y los índices', 'PRIMARY:idUser,idShare|idx_received_user_workout:idUser,idWorkout|idx_received_workout:idWorkout', keys.map((row) => row.k).sort().join('|'));
    check('vacía', 0, (await all(`SELECT COUNT(*) AS n FROM ${TABLE}`))[0].n);
  }
  // La forma de todo lo demás: igual antes y después.
  const others = await all(
    'SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS y, IS_NULLABLE AS n, COLUMN_KEY AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME <> ? ORDER BY t, ORDINAL_POSITION',
    [TEST_DB, TABLE],
  );
  info('huella de las demás tablas (igual en dry-run y verify)', `${others.length} columnas / ${createHash('md5').update(JSON.stringify(others)).digest('hex').slice(0, 12)}`);
} finally {
  await connection.end();
}

const failed = results.filter((result) => !result.ok);
console.log(`check-008 ${mode} en ${TEST_DB}`);
console.log('| Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|');
for (const result of results) console.log(`| ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
