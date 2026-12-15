import { pino } from 'pino';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core/errors.js';
import { publicRoutes } from '../src/modules/public/public.routes.js';
import { distanceLabel, drawnLaps, trackDiagram, trackStart } from '../src/modules/public/trackDiagram.js';
import { figures, lapTime, workoutPage, workoutWhen } from '../src/modules/public/workoutPage.js';
import type { PublicShare } from '../src/modules/workouts/workouts.model.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { mediaKindOf, mediaUrls, publicFiles } from '../src/shared/mediaFiles.js';

const ORIGIN = 'https://bucket.region.example.invalid';
const BASE = 'https://api.example.invalid/v2';
const CODE = 'A'.repeat(22);

const lapsOf = (...splits: number[]) =>
  splits.reduce<PublicShare['laps']>((laps, split, index) => {
    const timeMs = split * 1000;
    return [...laps, { lap: index + 1, timeMs, totalMs: (laps.at(-1)?.totalMs ?? 0) + timeMs, speedMph: split < 5 ? null : 447 / split }];
  }, []);

function share(over: { workout?: Record<string, unknown>; [key: string]: unknown } = {}): PublicShare {
  const { workout, ...rest } = over;
  return {
    workout: {
      id: 'w1', date: '2026-12-07T06:42:10', distance: '05 Furlongs', actualDistanceFurlongs: null, workoutTime: '00:01:01.60',
      trainer: 'Carlos Méndez', jockey: '', workoutType: 'Breezing', racecourse: 'Gulfstream Park', surface: 'Dirt', trackCondition: 'fast',
      ...workout,
    },
    laps: lapsOf(12.6, 12.4, 12.2, 12.1, 12.3),
    horse: { name: 'Luna Dorada', gender: 'filly', color: 'Chestnut', dob: '2024-03-03', sire: 'Gun Runner', dame: 'Golden Dawn', breed: '' },
    media: [],
    sharedBy: { firstName: 'Ana', lastName: 'Rojas' },
    options: { photos: true, videos: true, audios: true, details: true },
    ...rest,
  } as PublicShare;
}
const page = (view = share(), lang: 'es' | 'en' = 'es') => workoutPage(view, lang, 'n', `${BASE}/w/${CODE}`, `${BASE}/share-logo.png`);
// Solo lo que se lee: sin estilos, scripts ni imágenes incrustadas.
const body = (html: string) => html.replace(/data:[^"]+/g, '').replace(/[\s\S]*<body>/, '').replace(/<script[\s\S]*/, '');

describe('file addresses of a shared workout', () => {
  it('opens every form the base holds, always https and from our bucket', () => {
    const url = `${ORIGIN}/a.jpg`;
    for (const name of ['a.jpg', url, `${ORIGIN}:443/a.jpg`, 'bucket.region.example.invalid/a.jpg', 'region.example.invalid/bucket/a.jpg', 'http://bucket.region.example.invalid/a.jpg', ' "a.jpg" ']) {
      expect(mediaUrls(name, ORIGIN)).toEqual([url]);
    }
    expect(mediaUrls('a.jpg,b.mp4, ,c.jpg', ORIGIN)).toEqual([url, `${ORIGIN}/b.mp4`, `${ORIGIN}/c.jpg`]);
    expect(mediaUrls('horses/x.jpg', ORIGIN)).toEqual([`${ORIGIN}/horses/x.jpg`]);
  });

  it('drops other sites, phone paths and anything that is not a name', () => {
    for (const name of ['https://evil.example/a.jpg', 'https://u@bucket.region.example.invalid/a.jpg', '/var/mobile/a.jpg', 'file:///a.jpg', 'content://a', '', ',', null, 7]) {
      expect(mediaUrls(name, ORIGIN)).toEqual([]);
    }
  });

  it('tells the kind by the extension, except audio: the old voice notes end in .mp4', () => {
    expect(mediaKindOf(`${ORIGIN}/a.mp4`, 'audio/mp3')).toBe('audio');
    expect(mediaKindOf(`${ORIGIN}/a.mp4`, 'video/mp4')).toBe('video');
    expect(mediaKindOf(`${ORIGIN}/a.MOV`, 'video/mp4')).toBe('video');
    expect(mediaKindOf(`${ORIGIN}/a.jpg`, 'image')).toBe('photo');
    expect(mediaKindOf(`${ORIGIN}/a`, 'application/pdf')).toBeNull();
    expect(publicFiles([{ filename: 'a.jpg,a.jpg', type: 'image/jpeg' }, { filename: 'b.pdf', type: '' }], ORIGIN)).toHaveLength(1);
  });
});

describe('track diagram', () => {
  it('reads the start from the distance, and the confirmed one wins', () => {
    expect(trackStart('05 Furlongs', null)).toEqual({ label: '5F', kind: 'pole', wireLaps: 5 });
    expect(trackStart('05 Furlongs', 4)?.label).toBe('4F');
    expect(trackStart('02 Furlongs Plus', null)).toEqual({ label: '2F+', kind: 'wire', wireLaps: 0 });
    expect(trackStart('Gate B', 3)?.kind).toBe('gateB');
    expect(trackStart('08 Furlongs', null)).toBeNull();
    expect(trackStart('', null)).toBeNull();
    expect(distanceLabel('08 Furlongs', null)).toBe('8F');
    expect(distanceLabel('', null)).toBe('');
  });

  it('always reaches the finish and stops at the limit of the stopwatch', () => {
    const start = trackStart('05 Furlongs', null)!;
    expect(drawnLaps(start, 3)).toBe(5);
    expect(drawnLaps(start, 7)).toBe(7);
    expect(drawnLaps(start, 12)).toBe(8);
    expect(drawnLaps(trackStart('02 Furlongs Plus', null)!, 9)).toBe(3);
  });

  it('draws the real start, the finish and what came after', () => {
    const points = (svg: string) => /points="([^"]*)"/.exec(svg)![1]!.split(' ');
    const five = trackDiagram(trackStart('05 Furlongs', null)!, 5, 'es');
    expect(points(five)[0]).toBe('190,35');
    expect(points(five).at(-1)).toBe('190,155');
    expect(five).toContain('Salida · 5F');
    expect(five).not.toContain('+');
    const plus = trackDiagram(trackStart('02 Furlongs Plus', null)!, 2, 'es');
    expect(points(plus)[0]).toBe('190,155');
    expect(plus).toContain('Salida en la meta');
    expect(plus).toContain('+2F');
    expect(points(trackDiagram(trackStart('Gate A', null)!, 6, 'en'))[0]).toBe('310,35');
    // Desde Gate B la meta es el poste de arriba a la izquierda.
    const gateB = points(trackDiagram(trackStart('Gate B', null)!, 6, 'en'));
    expect(gateB[0]).toBe('10,155');
    expect(gateB.at(-1)).toBe('130,35');
    // Ocho lapsos desde 5F dan la vuelta completa.
    const mile = points(trackDiagram(trackStart('05 Furlongs', null)!, 8, 'es'));
    expect(mile.at(-1)).toBe('190,35');
    for (const point of mile) expect(point).toMatch(/^\d+(\.\d)?,\d+(\.\d)?$/);
  });
});

describe('shared workout page', () => {
  it('shows who shares, the time, the distance, the top speed and the laps from last to first', () => {
    const html = page();
    expect(html).toContain('Ana Rojas te compartió un trabajo de Luna Dorada');
    expect(html).toContain('Lunes 7 de diciembre de 2026 · 6:42');
    expect(html).toContain('<b>1:01.60</b><span>Tiempo</span>');
    expect(html).toContain('<b>5F</b><span>Distancia</span>');
    expect(html).toContain('<b>36,94</b><span>mph máx.</span>');
    expect([...html.matchAll(/<tr[^>]*><td>(\d)/g)].map((match) => match[1])).toEqual(['5', '4', '3', '2', '1']);
    expect(html).toContain('<tr class="best"><td>4</td>');
    expect(html).toContain('Potranca · alazana · nacida el 3 mar 2024');
    expect(html).toContain('<dd>Arena (Dirt) · rápida</dd>');
    expect(html).not.toContain('<dt>Jinete</dt>');
    const english = page(share(), 'en');
    expect(english).toContain('Ana Rojas shared a workout of Luna Dorada with you');
    expect(english).toContain('Monday, December 7, 2026 · 6:42');
    expect(english).toContain('<b>36.94</b><span>top mph</span>');
  });

  it('does not offer to add it to the account yet (Luis, 13-Dic-2026)', () => {
    expect(body(page())).not.toMatch(/Agregar a mi cuenta|Add to my account/);
  });

  it('keeps the time at the finish apart when the horse went on', () => {
    const view = share({ laps: lapsOf(12.6, 12.4, 12.2, 12.1, 12.3, 14, 15) });
    const html = page(view);
    expect(html).toContain('<span>Tiempo total</span>');
    expect(html).toContain('<td>5 <span class="mark red">Meta</span></td>');
    expect(html).toContain('<span class="mark">+2F</span>');
    expect(html).toContain('content="5F en 1:01.60 · compartido por Ana Rojas"');
  });

  it('never claims a distance in a time that was not taken', () => {
    expect(page(share({ laps: lapsOf(12, 12, 12) }))).toContain('content="5F · 36.00 · compartido por Ana Rojas"');
    const confirmed = share({ workout: { actualDistanceFurlongs: 3 }, laps: lapsOf(12, 12, 12) });
    expect(page(confirmed)).toContain('content="3F en 36.00 · compartido por Ana Rojas"');
    expect(figures(share({ workout: { actualDistanceFurlongs: 4 }, laps: lapsOf(24, 24) })).speedOf(lapsOf(24)[0]!)).toBeCloseTo((447 / 24) * 2);
  });

  it('a double tap is not the top speed', () => {
    expect(figures(share({ laps: lapsOf(12, 6, 13) })).best?.lap).toBe(1);
  });

  it('stands without horse, laps, date, distance or details', () => {
    const html = body(page(share({
      workout: { date: null, distance: '', workoutTime: '' }, laps: [], horse: null, options: { photos: false, videos: false, audios: false, details: false },
    })));
    expect(html).toContain('Ana Rojas te compartió un trabajo</h1>');
    expect(html).not.toMatch(/El caballo|El trabajo|Parciales|class="stats"|undefined|null|NaN/);
    expect(body(page(share({ workout: { distance: '08 Furlongs' } })))).not.toContain('class="oval"');
  });

  it('shows photos, video and voice, each only if there is one', () => {
    const media = publicFiles([
      { filename: 'p.jpg', type: 'image/jpeg' }, { filename: 'v.mp4', type: 'video/mp4' }, { filename: 'n.mp4', type: 'audio/mp3' },
    ], ORIGIN);
    const html = page(share({ media }));
    expect(html).toContain('Fotos y video');
    expect(html).toContain(`<img src="${ORIGIN}/p.jpg"`);
    expect(html).toContain(`<video src="${ORIGIN}/v.mp4#t=0.1"`);
    expect(html).toContain(`<audio src="${ORIGIN}/n.mp4"`);
    expect(html).toContain(`<meta property="og:image" content="${ORIGIN}/p.jpg">`);
    expect(page()).toContain(`<meta property="og:image" content="${BASE}/share-logo.png">`);
    expect(body(page())).not.toMatch(/<video|<audio|class="rail"/);
  });

  it('escapes everything a person wrote', () => {
    const bad = '"><script>alert(1)</script>';
    const html = page(share({
      workout: { trainer: bad, jockey: bad, racecourse: bad, workoutType: bad, surface: bad, trackCondition: bad, distance: bad },
      horse: { name: bad, gender: bad, color: bad, dob: bad, sire: bad, dame: bad }, sharedBy: { firstName: bad, lastName: '' },
    }));
    expect(html).not.toContain('<script>alert');
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it('offers «Abrir en la app» to the same address, in both languages', () => {
    expect(body(page())).toContain(`<a class="btn" href="${BASE}/w/${CODE}">Abrir en la app</a>`);
    expect(body(page(share(), 'en'))).toContain('>Open in the app</a>');
  });

  it('writes no inline style: the page policy would block it', () => {
    expect(page(share({ media: publicFiles([{ filename: 'p.jpg,n.m4a', type: '' }], ORIGIN) }))).not.toMatch(/<[^>]+\sstyle=/);
  });

  it('formats times and dates like the app', () => {
    expect([12300, 61200, 9050, 600000].map(lapTime)).toEqual(['12.30', '1:01.20', '9.05', '10:00.00']);
    expect(workoutWhen(null, 'es')).toBe('');
    expect(workoutWhen('0000-00-00T00:00:00', 'es')).toBe('');
  });
});

describe('GET /w/:code', () => {
  const build = (publicShare: (code: string) => Promise<PublicShare>) => {
    const app = express();
    app.use(publicRoutes(BASE, { shares: { publicShare }, mediaOrigin: ORIGIN }));
    app.use(errorHandler(pino({ level: 'silent' })));
    return app;
  };

  it('opens without a session and loads files only from our bucket', async () => {
    const res = await request(build(async () => share())).get(`/w/${CODE}`).set('Accept-Language', 'es-CR');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<html lang="es">');
    const policy = res.headers['content-security-policy']!;
    expect(policy).toContain(`img-src data: ${ORIGIN};`);
    expect(policy).toContain(`media-src ${ORIGIN};`);
    expect(res.headers).toMatchObject({ 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' });
  });

  it('gives one 404 page for a bad code and for a link that no longer works', async () => {
    const asked: string[] = [];
    const app = build(async (code) => { asked.push(code); throw new AppError('SHARE_LINK_NOT_FOUND', 'x'); });
    for (const code of ['ejemplo', CODE, '%22%3E%3Cb%3E']) {
      const res = await request(app).get(`/w/${code}`).set('Accept-Language', 'es');
      expect(res.status).toBe(404);
      expect(res.text).toContain('No encontramos este trabajo');
      expect(res.text).not.toContain('og:title');
    }
    expect(asked).toEqual([CODE]);
  });

  it('does not hide a failure of the base as a missing workout', async () => {
    expect((await request(build(async () => { throw new Error('down'); })).get(`/w/${CODE}`)).status).toBe(500);
  });

  it('serves the logo for the WhatsApp preview', async () => {
    const res = await request(build(async () => share())).get('/share-logo.png');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect((res.body as Buffer).subarray(1, 4).toString()).toBe('PNG');
  });
});
