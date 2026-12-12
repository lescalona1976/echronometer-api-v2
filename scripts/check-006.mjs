// Ensayo en seco y verificación de la migración 006 (docs/api_v2/09-EN_VIVO.md, § 3) contra echronometer_test.
//
//   node --env-file=.env scripts/check-006.mjs dry-run   → solo lee: si se puede aplicar, y la forma de las tablas que ya existen
//   node --env-file=.env scripts/check-006.mjs verify    → después: las cuatro tablas, sus llaves, y que nada más cambió
//
// Se niega a tocar cualquier otra base. No escribe nada. Sale con 0 si todo está bien y con 1 si algo falla.
import { createHash } from 'node:crypto';
import mysql from 'mysql2/promise';

const TEST_DB = 'echronometer_test';
const NEW = ['live', 'livefile', 'livehorse', 'liveviewer'];
const [mode] = process.argv.slice(2);
if (!['dry-run', 'verify'].includes(mode)) throw new Error('Usage: check-006.mjs dry-run | verify');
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
  const tables = (await all('SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (?) ORDER BY t', [TEST_DB, NEW])).map((row) => row.t);

  if (mode === 'dry-run') {
    check('las tablas nuevas no existen todavía', '', tables.join());
    const ids = await all("SELECT TABLE_NAME AS t, CONCAT_WS('|', COLUMN_TYPE, COLUMN_KEY, COLLATION_NAME) AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('user', 'horse') AND COLUMN_NAME = 'id' ORDER BY t", [TEST_DB]);
    for (const row of ids) check(`${row.t}.id sirve para la llave foránea`, 'varchar(36)|PRI|utf8mb4_0900_ai_ci', row.d);
    const grants = (await all('SHOW GRANTS FOR CURRENT_USER()')).map((row) => Object.values(row)[0]).join(' ');
    const here = new RegExp(`ON \`?${TEST_DB}\`?\\.\\*`).test(grants) || /ON \*\.\*/.test(grants);
    check('permisos CREATE y REFERENCES', 'true', here && (/GRANT ALL PRIVILEGES/.test(grants) || (/\bCREATE\b/.test(grants) && /\bREFERENCES\b/.test(grants))));
  } else {
    check('las cuatro tablas', NEW.join(), tables.join());
    const keys = await all(
      "SELECT CONCAT(CONSTRAINT_NAME, '→', REFERENCED_TABLE_NAME, ' ', DELETE_RULE) AS k FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME IN (?) ORDER BY k",
      [TEST_DB, NEW],
    );
    check(
      'las llaves foráneas, en cascada',
      ['fk_live_user→user', 'fk_livefile_live→live', 'fk_livehorse_horse→horse', 'fk_livehorse_live→live', 'fk_liveviewer_live→live', 'fk_liveviewer_user→user'].map((key) => `${key} CASCADE`).join(),
      keys.map((row) => row.k).join(),
    );
    for (const table of NEW) check(`${table}: vacía`, 0, (await all(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);
  }
  // La forma de todo lo demás: igual antes y después.
  const columns = await all(
    'SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS y, IS_NULLABLE AS n, COLUMN_KEY AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME NOT IN (?) ORDER BY t, ORDINAL_POSITION',
    [TEST_DB, NEW],
  );
  info('huella de las demás tablas (igual en dry-run y verify)', `${columns.length} columnas / ${createHash('md5').update(JSON.stringify(columns)).digest('hex').slice(0, 12)}`);
} finally {
  await connection.end();
}

const failed = results.filter((result) => !result.ok);
console.log(`check-006 ${mode} en ${TEST_DB}`);
console.log('| Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|');
for (const result of results) console.log(`| ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
