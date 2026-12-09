// Certificación de la ayuda «?» (06-AYUDA, 9-Dic-2026): `GET /help` del API 2.0 contra `echronometer_test` (la misma tabla
// que producción), comparado fila por fila con la tabla y con el API 1 (`/api/help/fetchallhelp`), y cada video pedido de
// verdad al servidor. Solo lee. Uso: node scripts/certify-help.mjs
import { pino } from 'pino';
import request from 'supertest';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';

const TEST_DB = 'echronometer_test';
const API1 = 'https://api.echronometer.gelfensteinfarm.com/api/help/fetchallhelp';

process.loadEnvFile('.env');
const config = loadConfig();
if (config.db.name !== TEST_DB) throw new Error(`Refusing to certify against ${config.db.name}`);
const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);
const app = createApp({ logger: pino({ level: 'silent' }), db, config });

let ok = 0;
let bad = 0;
const check = (label, pass) => {
  if (pass) ok += 1;
  else bad += 1;
  console.log(`${pass ? 'OK ' : 'MAL'} ${label}`);
};

try {
  const [table] = await db.query('SELECT id, position, fileEs, fileEn FROM help ORDER BY position, id');
  const times = [];
  let res;
  for (let i = 0; i < 5; i += 1) {
    const started = performance.now();
    res = await request(app).get('/help');
    times.push(performance.now() - started);
  }
  const help = res.body.help ?? [];
  const bytes = Buffer.byteLength(JSON.stringify(res.body));
  check(`200 sin sesión, ${bytes} bytes, de ${Math.min(...times).toFixed(1)} a ${Math.max(...times).toFixed(1)} ms (5 llamadas)`, res.status === 200);
  check('Cache-Control: public, max-age=300', res.headers['cache-control'] === 'public, max-age=300');
  check(`videoBaseUrl = ${res.body.videoBaseUrl}`, res.body.videoBaseUrl === config.helpVideosBaseUrl);
  check(`la tabla tiene ${table.length} filas; el API devuelve ${help.length} (una menos: la 12)`, table.length === 16 && help.length === 15);
  check('la fila 12, repetida de la 11, no sale; la 11 sí', !help.some((item) => item.id === 12) && help.some((item) => item.id === 11));
  check('la fila id 0 (Inicia sesión) sale', help.some((item) => item.id === 0 && item.fileEs === '0_singin_es.mp4'));
  const order = help.map((item) => item.position);
  check('en orden de posición', order.every((value, i) => i === 0 || order[i - 1] <= value));
  const keys = ['id', 'position', 'titleEs', 'titleEn', 'descriptionEs', 'descriptionEn', 'fileEs', 'fileEn'];
  check('cada fila con las 8 columnas, con sus nombres, y textos (no null)', help.every((item) => JSON.stringify(Object.keys(item)) === JSON.stringify(keys) && keys.slice(2).every((key) => typeof item[key] === 'string')));
  const byId = new Map(table.map((row) => [row.id, row]));
  check('cada archivo es el de su fila en la tabla', help.every((item) => byId.get(item.id)?.fileEs === item.fileEs && byId.get(item.id)?.fileEn === item.fileEn));

  // El API 1 en producción: las mismas filas, salvo la 12.
  const started = performance.now();
  const v1 = await (await fetch(API1)).json();
  const v1ms = performance.now() - started;
  const v1Rows = (v1.data ?? []).filter((row) => row.id !== 12);
  check(`API 1: ${v1.total} filas en ${v1ms.toFixed(0)} ms; las mismas 15 sin la 12, campo por campo`, v1Rows.length === help.length && v1Rows.every((row, i) => keys.every((key) => (row[key] ?? '') === help[i][key])));

  // Cada video, pedido al servidor (los primeros bytes).
  const missing = [];
  for (const item of help) {
    for (const file of [item.fileEs, item.fileEn]) {
      const video = await fetch(`${res.body.videoBaseUrl}/${file}`, { headers: { Range: 'bytes=0-15' } });
      if (video.status !== 206 && video.status !== 200) missing.push(`${file} (${video.status})`);
      await video.body?.cancel();
    }
  }
  check(`videos: ${help.length * 2 - missing.length} de ${help.length * 2} responden; faltan solo los del 6: ${missing.join(', ')}`, missing.length === 2 && missing.every((name) => name.startsWith('6_workout_list_')));

  const unknown = await request(app).get('/help/anything');
  check('/help/<otra cosa> es el 404 de siempre', unknown.status === 404 && unknown.body?.error?.code === 'NOT_FOUND');
} finally {
  await db.end();
}

console.log(`\n${ok}/${ok + bad}`);
process.exit(bad ? 1 : 0);
