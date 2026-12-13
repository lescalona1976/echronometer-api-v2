// Certificación de las páginas públicas del API 2.0 (portada, privacidad, términos y borrar cuenta), 8-Dic-2026.
// Sirve cada página desde el código compilado (`dist/`), sin base ni red, y comprueba lo que la maqueta aprobada promete.
// Con un directorio de salida, guarda cada página para verla en el navegador. Uso: node scripts/certify-pages.mjs [salida]
import { mkdirSync, writeFileSync } from 'node:fs';
import { pino } from 'pino';
import request from 'supertest';
import { createApp } from '../dist/app.js';

const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const BASE = 'https://api.echronometer.gelfensteinfarm.com/v2';
const config = {
  env: 'test', host: '127.0.0.1', port: 0, logLevel: 'silent', db: {},
  jwt: { secret: 'certify-pages-secret-at-least-32-chars', ttlSeconds: 60, refreshTtlDays: 1 },
  emailCodeSecret: 'certify-pages-email-secret-at-least-32', accessLogEnabled: false,
  geo: { apiKey: null, testIp: null }, push: { enabled: false, serviceAccountPath: '' },
  mail: { enabled: false, host: '', port: 465, user: '', password: '', from: '', signupBcc: '', supportBcc: '', logCodes: false },
  files: { uploadPrefix: 'app/' }, publicBaseUrl: BASE,
  // Sin llave: las páginas no tocan el almacenamiento de archivos ni el clima.
  spaces: { endpoint: 'https://example.invalid', bucket: 'none', key: '', secret: '', deleteEnabled: false, accountDeleteEnabled: false, deletablePrefix: 'app/qa-v2/', publicOrigin: 'https://none.example.invalid' }, weather: { apiKey: null },
};
// La base es un objeto vacío: si alguna página la tocara, fallaría.
const app = createApp({ logger: pino({ level: 'silent' }), db: {}, config });

let ok = 0;
let bad = 0;
const check = (label, pass) => {
  if (pass) ok += 1;
  else bad += 1;
  console.log(`${pass ? 'OK ' : 'MAL'} ${label}`);
};

const PAGES = [
  ['portada', '/', 'Bienvenido a EQUITIME CHRONOMETER', 'Welcome to EQUITIME CHRONOMETER'],
  ['privacidad', '/privacypolicy', 'Trabajos y caballos compartidos', 'Shared Workouts and Horses'],
  ['terminos', '/termsandconditions', 'Cronometraje e información', 'Timing and Information'],
  ['borrar', '/deleteaccount', 'Entra en «Más»', 'Go to “More”'],
];
for (const [name, path, es, en] of PAGES) {
  for (const [lang, header, text] of [['es', 'es-CR,es;q=0.9,en;q=0.8', es], ['en', 'en-US,en;q=0.9', en]]) {
    const started = performance.now();
    const res = await request(app).get(path).set('Accept-Language', header);
    const ms = (performance.now() - started).toFixed(1);
    const html = res.text;
    const visible = html.replace(/data:[^"]+/g, '');
    const nonce = /'nonce-([^']+)'/.exec(res.headers['content-security-policy'] ?? '')?.[1];
    const tag = `${path} ${lang}`;
    check(`${tag}: 200 en ${ms} ms, ${(html.length / 1024).toFixed(1)} KB`, res.status === 200);
    check(`${tag}: idioma y texto propio`, html.includes(`<html lang="${lang}">`) && html.includes(text));
    check(`${tag}: marca, logo, favicon e insignias`, html.includes('<b>EQUITIME CHRONOMETER</b>') && html.includes('rel="icon"') && html.includes('id6444242846') && html.includes('com.stelliscorp.eworkout'));
    check(`${tag}: sin caché, sin indexar, sin referer, sin cookies`, res.headers['cache-control'] === 'no-store' && res.headers['x-robots-tag'] === 'noindex, nofollow' && res.headers['referrer-policy'] === 'no-referrer' && !res.headers['set-cookie']);
    check(`${tag}: política de contenido con nonce propio`, Boolean(nonce) && html.includes(`<style nonce="${nonce}">`) && html.includes(`<script nonce="${nonce}">`));
    check(`${tag}: nada de eAuction ni de Stellis Solutions`, !/auction|subasta|dossier|Deepgram|Stellis Solutions|stelliscorp\.com/i.test(visible));
    check(`${tag}: correo de soporte de Gelfenstein Farm`, name === 'privacidad' || name === 'terminos' ? html.includes('support@gelfensteinfarm.com') : html.includes('<code>support@gelfensteinfarm.com</code>'));
    if (name === 'privacidad' || name === 'terminos') check(`${tag}: vigente desde el 13-Dic`, html.includes(lang === 'es' ? '13 de diciembre de 2026' : 'December 13, 2026') && !/draft for|draft of|borrador/i.test(visible));
    if (out) writeFileSync(`${out}/${name}_${lang}.html`, html);
  }
}
const missing = await request(app).get('/nothing-here');
check('lo desconocido sigue respondiendo el 404 de siempre', missing.status === 404 && missing.body?.error?.code === 'NOT_FOUND');
// El enlace de un trabajo con un código mal copiado no toca la base; el de verdad se certifica en certify-workouts.mjs.
for (const [lang, text] of [['es', 'No encontramos este trabajo'], ['en', 'We couldn&#39;t find this workout']]) {
  const res = await request(app).get('/w/ejemplo').set('Accept-Language', lang);
  check(`/w/ejemplo ${lang}: 404 con su página`, res.status === 404 && res.text.replace(/'/g, '&#39;').includes(text));
}
const logo = await request(app).get('/share-logo.png');
check('/share-logo.png: el logo de la vista previa', logo.status === 200 && logo.headers['content-type'] === 'image/png' && logo.body.length > 1000);
const health = await request(app).get('/health');
check('/health sigue igual', health.status === 200);

console.log(`\n${ok}/${ok + bad}`);
process.exit(bad ? 1 : 0);
