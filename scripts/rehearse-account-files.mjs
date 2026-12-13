// Ensayo del borrado de archivos (02-MAS, 3.8; 13-Dic): qué se borraría si cada cuenta borrara la suya. Solo cuenta.
//
// Uso:  npm run build && node scripts/rehearse-account-files.mjs
//
// - Corre el borrado de verdad, el mismo código del API, y lo deshace: cada cuenta en su transacción, con ROLLBACK al final.
// - No habla con el bucket. Muestra totales y tamaños, nunca nombres ni correos.
// - Solo contra echronometer_test: con los bloqueos que abre no va contra producción.
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';
import { MeRepository } from '../dist/modules/me/me.repository.js';

process.loadEnvFile('.env');
const config = loadConfig();
if (config.db.name !== 'echronometer_test') throw new Error(`Refusing to rehearse against ${config.db.name}`);
const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== 'echronometer_test') throw new Error(`Connected to ${current}`);

const TABLES = ['user', 'horse', 'workout', 'workouttime', 'userhorse', 'userhorseworkout', 'sharehorse', 'shareworkout', 'workoutstream', 'sync_tombstone', 'livefile', 'galleryrating'];
const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, Number((await db.query(`SELECT COUNT(*) AS n FROM ${t}`))[0][0].n)])));

class Undo extends Error {}
const repository = new MeRepository(db);
const before = await counts();
// Las cuentas que pueden tener archivos: con foto, caballos, trabajos, enlaces o transmisiones.
const [users] = await db.query(
  `SELECT id, email FROM user u WHERE profileMedia IS NOT NULL
      OR EXISTS (SELECT 1 FROM workout w WHERE w.createdBy = u.id) OR EXISTS (SELECT 1 FROM horse h WHERE h.createdBy = u.id)
      OR EXISTS (SELECT 1 FROM workoutstream s WHERE s.createdBy = u.id) OR EXISTS (SELECT 1 FROM shareworkout x WHERE x.idUser = u.id)
      OR EXISTS (SELECT 1 FROM live l WHERE l.createdBy = u.id)`,
);
const rows = [];
let failed = 0;
for (const user of users) {
  const started = Date.now();
  try {
    await repository.deleteAccount(user.id, user.email, config.spaces.publicOrigin, async (files) => {
      rows.push({ delete: files.keys.length, shared: files.shared.length, unknown: files.unknown.length, names: files.unknown, ms: Date.now() - started });
      throw new Undo();
    });
  } catch (error) {
    if (!(error instanceof Undo)) { failed += 1; console.log(`Falló una cuenta: ${error.code ?? error.message}`); }
  }
}
const after = await counts();
const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
console.log(JSON.stringify({
  cuentas: users.length, fallaron: failed, conArchivos: rows.filter((r) => r.delete + r.shared > 0).length,
  seBorrarian: sum('delete'), seQuedanPorqueOtraFilaLosNombra: sum('shared'), sinFormaDeArchivo: sum('unknown'),
  lasCincoQueMasBorran: rows.map((r) => r.delete).sort((a, b) => b - a).slice(0, 5),
  lasCincoQueMasConservan: rows.map((r) => r.shared).sort((a, b) => b - a).slice(0, 5),
  segundosLaMasLenta: Math.max(...rows.map((r) => r.ms)) / 1000,
  baseIgual: JSON.stringify(before) === JSON.stringify(after),
}, null, 1));
// Formas no reconocidas, sin el nombre: solo su largo y su extensión.
console.log('Sin forma de archivo:', JSON.stringify([...new Set(rows.flatMap((r) => r.names).map((n) => `${n.includes('/') ? 'carpeta ' : ''}${n.length} letras ${n.slice(n.lastIndexOf('.')).slice(0, 6)}`))].slice(0, 20)));
await db.end();
