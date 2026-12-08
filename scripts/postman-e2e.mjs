// Corre la colección de Postman de punta a punta, en orden y tal como está escrita, contra echronometer_test.
// Ejecuta los mismos scripts de Postman (pre-request y test) con un `pm` mínimo, así que prueba lo que verá Luis.
// Regla de Luis (6-Nov-2026, eAuction): Postman no se entrega sin probarlo de punta a punta.
//
//   npm run build && node --env-file=.env scripts/postman-e2e.mjs           corre la colección y borra su cuenta al final
//   node --env-file=.env scripts/postman-e2e.mjs --clean                     borra las cuentas qa-…@example.invalid que
//                                                                            dejen las corridas hechas a mano en Postman
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import pino from 'pino';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';

const TEST_DB = 'echronometer_test';
const QA_EMAILS = "email LIKE 'qa-%@example.invalid'";

const config = loadConfig();
if (config.db.name !== TEST_DB) throw new Error(`Refusing to run against ${config.db.name}`);
if (config.mail.enabled) throw new Error('Refusing to run with real mail enabled');
const db = createDb(config.db);
const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);

if (process.argv.includes('--clean')) {
  // Lo que cuelga de `user` se va en cascada (migración 001).
  const [result] = await db.query(`DELETE FROM user WHERE ${QA_EMAILS}`);
  console.log(`Cuentas qa-…@example.invalid borradas: ${result.affectedRows}`);
  await db.end();
  process.exit(0);
}

const collection = JSON.parse(
  readFileSync(new URL('../postman/equitime-chronometer-api-v2.postman_collection.json', import.meta.url), 'utf8'),
);
const app = createApp({ logger: pino({ level: 'silent' }), db, config });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));

const environment = { baseUrl: `http://127.0.0.1:${server.address().port}`, password: 'Qa-E2e-Secret-1', deviceId: 'postman-device-1' };
const collectionVars = Object.fromEntries(collection.variable.map((variable) => [variable.key, variable.value]));
const resolve = (key) => (key in collectionVars && collectionVars[key] !== '' ? collectionVars[key] : environment[key]);
const fill = (text) => text.replace(/\{\{(\w+)\}\}/g, (_, key) => resolve(key) ?? `{{${key}}}`);

// El `pm` justo para los scripts de la colección: variables, la respuesta y pm.test con su status.
function runScript(lines, response) {
  const failures = [];
  const pm = {
    collectionVariables: { get: (k) => collectionVars[k], set: (k, v) => { collectionVars[k] = v; } },
    environment: { get: (k) => environment[k], set: (k, v) => { environment[k] = v; } },
    response: response && {
      code: response.status,
      json: () => response.json,
      to: { have: { status: (code) => { if (response.status !== code) throw new Error(`status ${response.status}`); } } },
    },
    test: (name, fn) => { try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); } },
  };
  vm.runInNewContext(lines.join('\n'), { pm });
  return failures;
}
const scriptOf = (item, listen) => item.event?.find((event) => event.listen === listen)?.script.exec;

let failed = 0;
try {
  for (const item of collection.item) {
    const pre = scriptOf(item, 'prerequest');
    if (pre) runScript(pre);
    const url = fill(item.request.url);
    const payload = item.request.body ? fill(item.request.body.raw) : undefined;
    // Las cabeceras también llevan variables: el token de «Más» (02-MAS).
    const headers = Object.fromEntries((item.request.header ?? []).map((h) => [h.key, fill(h.value)]));
    if (`${url}${payload ?? ''}${Object.values(headers).join('')}`.includes('{{')) throw new Error(`${item.name}: variable sin valor`);
    const res = await fetch(url, {
      method: item.request.method,
      headers,
      body: payload,
    });
    const json = (res.headers.get('content-type') ?? '').includes('json') ? await res.json() : null;
    const failures = runScript(scriptOf(item, 'test') ?? [], { status: res.status, json });
    if (failures.length) failed++;
    const detail = failures.length ? `  ✗ ${failures.join('; ')} ${JSON.stringify(json).slice(0, 160)}` : '';
    console.log(`${failures.length ? '✗' : '✓'} ${item.name} → ${res.status}${json?.error ? ` ${json.error.code}` : ''}${detail}`);
  }
} finally {
  const [result] = await db.query('DELETE FROM user WHERE email = ? OR email = ?', [collectionVars.email, `otro-${collectionVars.email}`]);
  console.log(`Limpieza: cuenta de la corrida borrada (${result.affectedRows}).`);
  server.close();
  await db.end();
}
console.log(failed ? `${failed} peticiones fallaron` : `${collection.item.length}/${collection.item.length} peticiones correctas`);
process.exit(failed ? 1 : 0);
