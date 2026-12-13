import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Db } from '../src/core/db.js';
import { deleteAccountPage, homePage, legalPage, SUPPORT_EMAIL } from '../src/modules/public/infoPages.js';
import { STORES } from '../src/modules/public/page.js';
import { testConfig } from './testConfig.js';

const BASE = 'https://api.example/v2';
const json = (name: string) => JSON.parse(readFileSync(new URL(`../assets/legal/${name}.json`, import.meta.url), 'utf8'));

describe('public info pages', () => {
  const pages = {
    home: (lang: 'es' | 'en') => homePage(lang, 'n', BASE),
    privacy: (lang: 'es' | 'en') => legalPage('privacy', lang, 'n', BASE),
    terms: (lang: 'es' | 'en') => legalPage('terms', lang, 'n', BASE),
    delete: (lang: 'es' | 'en') => deleteAccountPage(lang, 'n', BASE),
  };

  it('always carry the brand in English, the logo, the favicon and the store badges of eWorkout (Luis, 8-Dic-2026)', () => {
    for (const render of Object.values(pages)) {
      for (const lang of ['es', 'en'] as const) {
        const html = render(lang);
        expect(html).toContain(`<html lang="${lang}">`);
        expect(html).toContain('<b>EQUITIME CHRONOMETER</b>');
        expect(html).toContain('alt="EquiTime Chronometer"');
        expect(html).toContain('<link rel="icon" type="image/png" href="data:image/png;base64,');
        expect(html).toContain(`href="${STORES.ios}"`);
        expect(html).toContain(`href="${STORES.android}"`);
        expect(html).toContain('© Gelfenstein Farm');
        // Sin los `data:` del logo y las insignias: su base64 puede traer cualquier palabra.
        expect(html.replace(/data:[^"]+/g, '')).not.toMatch(/auction|subasta|Stellis Solutions/i);
      }
    }
  });

  it('links the home page with full addresses and shows the support email', () => {
    const html = pages.home('es');
    for (const path of ['termsandconditions', 'privacypolicy', 'deleteaccount']) expect(html).toContain(`href="${BASE}/${path}"`);
    expect(html).toContain(SUPPORT_EMAIL);
    expect(html).toContain('data-copy=');
  });

  it('serves the full legal texts, with every section in the table of contents, in effect since December 13', () => {
    for (const [doc, sections] of [['privacy', 20], ['terms', 22]] as const) {
      for (const lang of ['en', 'es'] as const) {
        const data = json(`${doc}.${lang}`);
        expect(data.sections).toHaveLength(sections);
        const html = pages[doc](lang);
        for (const section of data.sections) {
          expect(html).toContain(`href="#${section.id}"`);
          expect(html).toContain(`<section id="${section.id}">`);
        }
      }
      // Vigentes desde el 13-Dic-2026 (Luis): ninguna página puede volver a decir que es un borrador.
      expect(pages[doc]('en')).toContain(doc === 'privacy' ? 'Effective date: December 13, 2026' : 'Last updated: December 13, 2026');
      expect(pages[doc]('es')).toContain(doc === 'privacy' ? 'Vigente desde el 13 de diciembre de 2026' : 'Última actualización: 13 de diciembre de 2026');
      for (const lang of ['en', 'es'] as const) expect(pages[doc](lang)).not.toMatch(/draft for|draft of|borrador/i);
    }
  });

  it('says only what eWorkout does: no transcription, no dossiers, Florida law and the English version prevails', () => {
    const privacy = pages.privacy('en');
    const terms = pages.terms('en');
    expect(privacy).not.toMatch(/Deepgram|dossier|HIP/);
    expect(privacy).toContain('OpenWeatherMap');
    expect(privacy).toContain('Shared Workouts and Horses');
    expect(terms).toContain('Timing and Information');
    expect(terms).toContain('State of Florida');
    expect(terms).toContain('the English version prevails');
  });

  it('keeps only bold and safe links inside the legal blocks', () => {
    for (const name of ['privacy.en', 'terms.en', 'privacy.es', 'terms.es']) {
      for (const section of json(name).sections) {
        for (const block of section.blocks) {
          const tags = String(block.html).match(/<\/?[a-z][^>]*>/gi) ?? [];
          for (const tag of tags) expect(tag).toMatch(/^<\/?b>$|^<\/a>$|^<a href="(https?:\/\/|mailto:)[^"]*">$/);
        }
      }
    }
  });

  it('says how to delete the account, what is deleted and what stays for others (02-MAS §3.8)', () => {
    const html = pages.delete('es');
    expect(html).toContain('Entra en «Más»');
    expect(html).toContain('confirma con tu clave');
    expect(html).toContain('Es permanente');
    expect(html).toContain('Tus trabajos y sus tiempos');
    expect(html).toContain('Lo que se queda');
    expect(html).toContain(SUPPORT_EMAIL);
  });

  it('serves the pages over HTTP at the API 1 paths, private and with their own content policy', async () => {
    const app = createApp({ logger: pino({ level: 'silent' }), db: {} as Db, config: testConfig });
    for (const path of ['/', '/privacypolicy', '/termsandconditions', '/deleteaccount']) {
      const response = await request(app).get(path).set('Accept-Language', 'es-CR,es;q=0.9');
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['set-cookie']).toBeUndefined();
      const nonce = /'nonce-([^']+)'/.exec(response.headers['content-security-policy'] ?? '')?.[1];
      expect(nonce).toBeTruthy();
      expect(response.text).toContain(`<style nonce="${nonce}">`);
      expect(response.text).toContain('<html lang="es">');
    }
    const english = await request(app).get('/privacypolicy');
    expect(english.text).toContain('<html lang="en">');
    expect(english.text).toContain(`${testConfig.publicBaseUrl}/`);
    // Lo demás sigue igual: lo desconocido responde el 404 de siempre.
    expect((await request(app).get('/nothing-here')).status).toBe(404);
  });
});
