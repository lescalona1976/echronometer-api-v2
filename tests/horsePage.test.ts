import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core/errors.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import type { PublicHorseShare } from '../src/modules/horses/horses.service.js';
import { expiryText, horsePage } from '../src/modules/public/horsePage.js';
import { publicRoutes } from '../src/modules/public/public.routes.js';
import { mediaItems, profilePhoto } from '../src/shared/mediaFiles.js';
import { buildHorses, PUBLIC_BASE_URL } from './horsesFakes.js';

// 05-PAGINAS: la página del enlace de un caballo (`/h/:token`), maqueta aprobada por Luis el 14-Dic-2026.

const ORIGIN = 'https://bucket.region.example.invalid';
const BASE = 'https://api.example.invalid/v2';
const TOKEN = 'hEI4-ONRpCrxEdOySY4ANg';
const PHOTO = JSON.stringify([{ type: 'image/jpeg', filename: 'horse_1.jpg', uploadedAt: 1, uploadedBy: 'u' }]);

function share(over: Partial<PublicHorseShare> = {}): PublicHorseShare {
  return {
    horse: { name: 'Luna Dorada', gender: 'filly', color: 'Chestnut', dob: '2024-03-03', sire: 'Gun Runner', dame: 'Golden Dawn', media: PHOTO },
    accessType: 'Trainer',
    sharedBy: { firstName: 'Ana', lastName: 'Rojas' },
    expiresAt: '2026-12-17T20:00:00.000Z',
    expired: false,
    ...over,
  };
}
const page = (view = share(), lang: 'es' | 'en' = 'es') => horsePage(view, lang, 'n', `${BASE}/h/${TOKEN}`, `${BASE}/share-logo.png`, ORIGIN);
// Solo lo que se lee: sin estilos, scripts ni imágenes incrustadas.
const body = (html: string) => html.replace(/data:[^"]+/g, '').replace(/[\s\S]*<body>/, '').replace(/<script[\s\S]*/, '');

describe('the horse photo', () => {
  it('reads every form of the media column, like the phone', () => {
    const item = { type: 'image/jpeg', filename: 'a.jpg' };
    for (const media of [[item], JSON.stringify([item]), JSON.stringify(JSON.stringify([item])), { media: [item] }, JSON.stringify({ media: [item] })]) {
      expect(mediaItems(media)).toEqual([item]);
    }
    for (const media of [null, '', 'null', 'x{', 7, {}, [1, 'a']]) expect(mediaItems(media)).toEqual([]);
  });

  it('takes the first photo a browser can show, only from our bucket', () => {
    expect(profilePhoto(PHOTO, ORIGIN)).toBe(`${ORIGIN}/horse_1.jpg`);
    expect(profilePhoto([{ filename: 'a.heic' }, { filename: 'b.png' }], ORIGIN)).toBe(`${ORIGIN}/b.png`);
    expect(profilePhoto([{ filename: 'https://evil.example/a.jpg' }, { filename: '/var/mobile/a.jpg' }], ORIGIN)).toBe('');
    expect(profilePhoto(null, ORIGIN)).toBe('');
  });
});

describe('horse share page', () => {
  it('shows who shares, the horse, the level, the button and until when, as in the mockup', () => {
    const text = body(page());
    expect(text).toContain('Ana Rojas te compartió a Luna Dorada');
    expect(text).toContain(`<img src="${ORIGIN}/horse_1.jpg" alt="Foto de Luna Dorada"`);
    expect(text).toContain('Como Trainer</span>');
    expect(text).toContain('Ábrelo en Equitime Chronometer para aceptarlo.');
    expect(text).toContain(`<a class="btn" href="${BASE}/h/${TOKEN}">Abrir en la app</a>`);
    expect(text).toContain('El enlace sirve hasta el <time data-at="2026-12-17T20:00:00.000Z">jueves 17 de diciembre, 3:00 p. m.</time>');
    expect(text).toContain('Potranca · alazana · nacida el 3 mar 2024');
    expect(text).toContain('<b>Gun Runner</b> <span class="x">×</span> <b>Golden Dawn</b>');
    expect(text).toContain('Como Trainer podrás');
    expect(text).toContain('<li>cronometrarlo y editar los trabajos que hagas;</li>');
    expect(text).toContain('¿No tienes la app? Instálala y vuelve a abrir este enlace.');
    expect(text).toContain('Aquí solo ves los datos del caballo.');
  });

  it('tells what each level can do, and never the rest', () => {
    expect(body(page(share({ accessType: 'Owner' })))).toContain('<li>compartirlo con otros.</li>');
    const guest = body(page(share({ accessType: 'Guest' })));
    expect(guest).toContain('<li>ver los trabajos que se hagan desde que aceptes.</li>');
    expect(guest).not.toContain('cronometrarlo');
    expect(body(page(share({ accessType: 'Owner' }), 'en'))).toContain('As Owner you can');
  });

  it('stands without photo, parents or birth date', () => {
    const text = body(page(share({ horse: { name: 'Trueno', gender: 'gelding', color: '', dob: null, sire: '', dame: '', media: null } })));
    expect(text).not.toContain('class="photo"');
    expect(text).not.toContain('class="ped"');
    expect(text).toContain('<div class="when">Castrado</div>');
  });

  it('speaks English with the same blocks', () => {
    const text = body(page(share({ accessType: 'Owner' }), 'en'));
    expect(text).toContain('Ana Rojas shared Luna Dorada with you');
    expect(text).toContain('As Owner</span>');
    expect(text).toContain('Open in the app');
    expect(text).toContain('The link works until <time data-at="2026-12-17T20:00:00.000Z">Thursday, December 17 at 3:00 PM</time>');
    expect(expiryText(null, 'en')).toBe('');
  });

  it('builds the WhatsApp preview with the photo, or the logo', () => {
    const html = page();
    expect(html).toContain('<meta property="og:title" content="Luna Dorada · compartido por Ana Rojas">');
    expect(html).toContain('<meta property="og:description" content="Como Trainer · el enlace sirve hasta el 17 dic">');
    expect(html).toContain(`<meta property="og:image" content="${ORIGIN}/horse_1.jpg">`);
    expect(page(share({ horse: { ...share().horse, media: null } }))).toContain(`<meta property="og:image" content="${BASE}/share-logo.png">`);
  });

  it('escapes everything a person wrote and writes no inline style', () => {
    const bad = '"><script>alert(1)</script>';
    const html = page(share({ horse: { name: bad, gender: bad, color: bad, dob: bad, sire: bad, dame: bad, media: bad }, sharedBy: { firstName: bad, lastName: '' } }));
    expect(html).not.toContain('<script>alert');
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(page()).not.toMatch(/<[^>]+\sstyle=/);
  });
});

describe('GET /h/:token', () => {
  const build = (publicShareLink: (token: string) => Promise<PublicHorseShare>) => {
    const app = express();
    app.use(publicRoutes(BASE, { shares: { publicShare: async () => { throw new Error('unused'); } }, horses: { publicShareLink }, mediaOrigin: ORIGIN }));
    app.use(errorHandler(pino({ level: 'silent' })));
    return app;
  };

  it('opens without a session and loads the photo only from our bucket', async () => {
    const res = await request(build(async () => share())).get(`/h/${TOKEN}`).set('Accept-Language', 'es-CR');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<html lang="es">');
    expect(res.headers['content-security-policy']).toContain(`img-src data: ${ORIGIN};`);
    expect(res.headers).toMatchObject({ 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' });
  });

  it('says 410 with who shared it when expired, and does not show the horse', async () => {
    const res = await request(build(async () => share({ expired: true }))).get(`/h/${TOKEN}`).set('Accept-Language', 'es');
    expect(res.status).toBe(410);
    expect(res.text).toContain('Este enlace venció');
    expect(res.text).toContain('Pídele a Ana Rojas que te lo comparta de nuevo.');
    expect(res.text).not.toContain('Luna Dorada');
    expect(res.text).not.toContain('og:title');
  });

  it('gives one 404 page for a bad code and for a link that no longer works', async () => {
    const asked: string[] = [];
    const app = build(async (token) => { asked.push(token); throw new AppError('SHARE_LINK_NOT_FOUND', 'x'); });
    for (const token of ['corto', TOKEN, '%22%3E%3Cb%3E']) {
      const res = await request(app).get(`/h/${token}`).set('Accept-Language', 'es');
      expect(res.status).toBe(404);
      expect(res.text).toContain('No encontramos este enlace');
    }
    expect(asked).toEqual([TOKEN]);
  });

  it('does not hide a failure of the base as a missing link', async () => {
    expect((await request(build(async () => { throw new Error('down'); })).get(`/h/${TOKEN}`)).status).toBe(500);
  });
});

// De punta a punta con el servicio real: el Owner genera el enlace, la página lo muestra sin cambiar nada y la app lo acepta.
describe('share a horse, from the link to «Aceptar»', () => {
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function setUp() {
    const h = buildHorses();
    const owner = await h.signedIn({ firstName: 'Olga', lastName: 'Rojas' });
    const id = randomUUID();
    await request(h.app).put(`/horses/${id}`).set(bearer(owner.token)).send({ baseVersion: 0, name: 'Bella Luna', gender: 'filly', color: 'Bay', dob: '2023-03-14' });
    const web = express();
    web.use(publicRoutes(PUBLIC_BASE_URL, { shares: { publicShare: async () => { throw new Error('unused'); } }, horses: h.service, mediaOrigin: ORIGIN }));
    web.use(errorHandler(pino({ level: 'silent' })));
    const link = async (accessType: string) => {
      const res = await request(h.app).post(`/horses/${id}/share-links`).set(bearer(owner.token)).send({ accessType });
      expect(res.status).toBe(201);
      return (res.body.url as string).slice(PUBLIC_BASE_URL.length);
    };
    return { h, owner, id, web, link };
  }

  it('the page shows the horse and changes nothing; the app accepts it', async () => {
    const { h, id, web, link } = await setUp();
    const path = await link('Trainer');
    const friend = await h.signedIn();
    const before = JSON.stringify([...h.store.access.values()]);

    const res = await request(web).get(path).set('Accept-Language', 'es');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Olga Rojas te compartió a Bella Luna');
    expect(res.text).toContain('Como Trainer');
    expect(JSON.stringify([...h.store.access.values()])).toBe(before);
    expect(h.store.shares[0]!.idUserShared).toBe('');

    const code = path.split('/h/')[1]!;
    const accepted = await request(h.app).post(`/share-links/${code}/accept`).set(bearer(friend.token));
    expect(accepted.body).toMatchObject({ outcome: 'new', access: { accessType: 'Trainer' } });
    await expect(h.store.findAccess(friend.user.id, id)).resolves.toMatchObject({ accessType: 'Trainer' });
    // La página sigue igual después de aceptar: el enlace sirve hasta que vence.
    expect((await request(web).get(path)).status).toBe(200);
  });

  it('expires at 72 hours and stops working when the creator is no longer Owner', async () => {
    const { h, owner, id, web, link } = await setUp();
    const path = await link('Guest');
    h.clock.advance(72 * 3600);
    const late = await request(web).get(path).set('Accept-Language', 'es');
    expect(late.status).toBe(410);
    expect(late.text).toContain('Pídele a Olga Rojas');

    const fresh = await link('Guest');
    const owner2 = await h.signedIn();
    h.store.addAccess(owner2.user.id, id, 'Owner');
    await request(h.app).put(`/horses/${id}/users/${owner.user.id}`).set(bearer(owner2.token)).send({ accessType: 'Trainer' });
    expect((await request(web).get(fresh)).status).toBe(404);
  });
});
