// Ensayo en seco y verificación de la migración 005 y de la 005b (docs/api_v2/08-AVISOS.md, § 3) contra echronometer_test.
//
//   node --env-file=.env scripts/check-005.mjs dry-run        → solo lee: si se puede aplicar la 005 y la huella de la tabla
//   node --env-file=.env scripts/check-005.mjs verify         → después de la 005: la columna, los índices y que nada más cambió
//   node --env-file=.env scripts/check-005.mjs read-dry-run   → antes de la 005b: cuántas filas pasarían a leídas
//   node --env-file=.env scripts/check-005.mjs read-verify    → después de la 005b: ninguna anterior al corte sin leer
//
// Se niega a tocar cualquier otra base. No escribe nada. Sale con 0 si todo está bien y con 1 si algo falla.
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';

const TEST_DB = 'echronometer_test';
const MODES = ['dry-run', 'verify', 'read-dry-run', 'read-verify'];
const [mode] = process.argv.slice(2);
if (!MODES.includes(mode)) throw new Error(`Usage: check-005.mjs ${MODES.join(' | ')}`);
if (process.env.DB_NAME !== TEST_DB) throw new Error(`Only ${TEST_DB} is allowed here`);
// El corte de la 005b, leído de su archivo: el mismo que se aplica.
const cutoff = readFileSync(new URL('../migrations/005b_notifications_old_read.sql', import.meta.url), 'utf8').match(/registerDate < '([^']+)'/)[1];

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
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'notification' AND COLUMN_NAME = ?`,
    [TEST_DB, name],
  );
const index = async (name) =>
  (await connection.query(
    `SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'notification' AND INDEX_NAME = ?`,
    [TEST_DB, name],
  ))[0][0]?.cols ?? null;
// La huella de lo que no debe moverse con la 005: las columnas del API 1 en cada fila, el estado incluido.
const print = async () => {
  const p = await one(
    'SELECT COUNT(*) AS n, BIT_XOR(CRC32(CONCAT_WS("|", id, idUser, idNotification, title, body, payload, registerDate, lastAccessDate, status))) AS crc FROM notification',
  );
  return `${p.n}/${p.crc}`;
};
// Con la 005b solo cambia `status`: la huella sin él no se mueve.
const printNoStatus = async () => {
  const p = await one(
    'SELECT COUNT(*) AS n, BIT_XOR(CRC32(CONCAT_WS("|", id, idUser, idNotification, title, body, payload, registerDate, lastAccessDate))) AS crc FROM notification',
  );
  return `${p.n}/${p.crc}`;
};

try {
  const [[{ name }]] = await connection.query('SELECT DATABASE() AS name');
  if (name !== TEST_DB) throw new Error(`Connected to ${name}, not ${TEST_DB}`);
  info('MySQL', (await one('SELECT VERSION() AS v')).v);

  if (mode === 'dry-run') {
    check('notification.archivedAt no existe todavía', 'false', Boolean(await column('archivedAt')));
    check('índice idx_notification_user_date no existe', 'null', await index('idx_notification_user_date'));
    check('índice idx_notification_user_key no existe', 'null', await index('idx_notification_user_key'));
    check('notification no tiene triggers', '0', await total("SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = 'notification'", [TEST_DB]));
    const grants = (await connection.query('SHOW GRANTS FOR CURRENT_USER()'))[0].map((row) => Object.values(row)[0]).join(' ');
    const onDb = new RegExp(`ON \`?${TEST_DB}\`?\\.\\*`).test(grants) || /ON \*\.\*/.test(grants);
    check(`permiso ALTER sobre ${TEST_DB}`, 'true', onDb && (/GRANT ALL PRIVILEGES/.test(grants) || /\bALTER\b/.test(grants)));
    info('notification: filas', await total('SELECT COUNT(*) FROM notification'));
    info('huella notification (comparar con verify)', await print());
  } else if (mode === 'verify') {
    const found = await column('archivedAt');
    check('notification.archivedAt: tipo, vacío permitido y sin valor por defecto', 'datetime|YES|null',
      found ? `${found.type}|${found.nullable}|${found.def}` : 'falta');
    check('archivedAt nace vacía en todas las filas', '0', await total('SELECT COUNT(*) FROM notification WHERE archivedAt IS NOT NULL'));
    check('índice (idUser, registerDate)', 'idUser,registerDate', await index('idx_notification_user_date'));
    check('índice (idUser, idNotification)', 'idUser,idNotification', await index('idx_notification_user_key'));
    info('huella notification (igual que en dry-run)', await print());
  } else if (mode === 'read-dry-run') {
    info('corte de la 005b (hora del servidor)', cutoff);
    info('pasarían a leídas', await total('SELECT COUNT(*) FROM notification WHERE status = 0 AND registerDate < ?', [cutoff]));
    info('quedan sin leer (después del corte)', await total('SELECT COUNT(*) FROM notification WHERE status = 0 AND registerDate >= ?', [cutoff]));
    info('huella sin status (comparar con read-verify)', await printNoStatus());
  } else {
    check('ninguna anterior al corte sigue sin leer', '0', await total('SELECT COUNT(*) FROM notification WHERE status = 0 AND registerDate < ?', [cutoff]));
    info('sin leer después del corte', await total('SELECT COUNT(*) FROM notification WHERE status = 0 AND registerDate >= ?', [cutoff]));
    info('huella sin status (igual que en read-dry-run)', await printNoStatus());
  }
} finally {
  await connection.end();
}

const failed = results.filter((result) => !result.ok);
console.log(`check-005 ${mode} en ${TEST_DB}`);
console.log('| Caso | Esperado | Obtenido | |');
console.log('|---|---|---|---|');
for (const result of results) console.log(`| ${result.name} | ${result.expected} | ${result.got} | ${result.ok ? '✓' : '✗'} |`);
console.log(`\n${results.length - failed.length}/${results.length} correctos.`);
process.exit(failed.length === 0 ? 0 : 1);
