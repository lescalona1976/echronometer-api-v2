// Consultas y migraciones contra la base de copia (`echronometer_test`), por el túnel (scripts/tunnel.sh).
// Se niega a tocar cualquier otra base: producción solo se escribe con script auditado y el sí de Luis.
//
//   node --env-file=.env scripts/test-db.mjs query "SELECT ..." ["SELECT ..."]
//   node --env-file=.env scripts/test-db.mjs migrate migrations/001_access.sql
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';

const TEST_DB = 'echronometer_test';
const [command, ...args] = process.argv.slice(2);

if (process.env.DB_NAME !== TEST_DB) throw new Error(`Only ${TEST_DB} is allowed here`);

const connection = await mysql.createConnection({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: TEST_DB,
  multipleStatements: false,
});

try {
  const [[{ name }]] = await connection.query('SELECT DATABASE() AS name');
  if (name !== TEST_DB) throw new Error(`Connected to ${name}, not ${TEST_DB}`);

  if (command === 'query') {
    for (const sql of args) {
      const [rows] = await connection.query(sql);
      console.log(JSON.stringify(rows));
    }
  } else if (command === 'migrate') {
    // Una sentencia por vez (sin multipleStatements): se separan por «;» al final de línea, fuera de los comentarios.
    const text = readFileSync(args[0], 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');
    const statements = text.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
    for (const sql of statements) {
      await connection.query(sql);
      console.log(`OK: ${sql.split('\n')[0].slice(0, 90)}`);
    }
    console.log(`${statements.length} sentencias aplicadas en ${TEST_DB}.`);
  } else {
    throw new Error('Usage: query "<sql>"... | migrate <file>');
  }
} finally {
  await connection.end();
}
