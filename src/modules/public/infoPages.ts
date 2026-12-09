import { readFileSync } from 'node:fs';
import { escapeHtml } from '../../shared/html.js';
import { brand, layout, storeBadges, type Lang } from './page.js';

// La portada, la política de privacidad, los términos y cómo borrar la cuenta, como eAuction 2.0 (`infoPages.ts`).
// Maqueta aprobada por Luis el 8-Dic-2026 (`docs/sesiones/maqueta_paginas_legales_entrega1_20261208.html`, con sus cinco
// recomendaciones). Las mismas rutas del API 1. Los textos son los vigentes de eAuction del 7-Dic, cambiando solo lo que
// eWorkout hace distinto (`docs/legal/CAMBIOS_TEXTOS_LEGALES_20261208.md`); salen como borrador hasta que Luis los lea.

export type LegalDoc = 'privacy' | 'terms';
type Legal = { date: string | null; status?: 'draft'; sections: { id: string; title: string; blocks: { type: 'h3' | 'p'; html: string }[] }[] };

export const SUPPORT_EMAIL = 'support@gelfensteinfarm.com';

// Los textos vienen de `assets/legal/`, contenido propio ya saneado (solo <b> y enlaces http, https o mailto). Si falta
// el español, se sirve el inglés.
const cache = new Map<string, Legal>();
function legal(doc: LegalDoc, lang: Lang): Legal {
  const key = `${doc}.${lang}`;
  let data = cache.get(key);
  if (!data) {
    try {
      data = JSON.parse(readFileSync(new URL(`../../../assets/legal/${key}.json`, import.meta.url), 'utf8')) as Legal;
    } catch (error) {
      if (lang === 'en') throw error;
      data = legal(doc, 'en');
    }
    cache.set(key, data);
  }
  return data;
}

const TEXT = {
  es: {
    welcome: 'Bienvenido a EQUITIME CHRONOMETER',
    intro: 'El cronómetro de trabajos de caballos de Gelfenstein Farm.',
    terms: 'Términos y condiciones',
    privacy: 'Política de privacidad',
    deleteLink: 'Cómo borrar tu cuenta',
    support: 'Soporte:',
    copy: 'Copiar',
    copied: 'Copiado',
    getApp: 'Descarga la app',
    contents: 'Contenido',
    effective: 'Vigente desde el',
    updated: 'Última actualización:',
    home: 'Inicio',
    months: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'],
    deleteTitle: 'Cómo borrar tu cuenta',
    deleteIntro: 'Puedes borrar tu cuenta desde la app, en cualquier momento.',
    steps: [
      ['Abre EQUITIME CHRONOMETER e inicia sesión', ''],
      ['Entra en «Más»', 'Al final de la lista está «Borrar cuenta».'],
      ['Toca «Borrar cuenta» y confirma con tu clave', 'Pedimos tu clave para que nadie más pueda borrarla.'],
    ],
    permanent: 'Es permanente: no se puede deshacer. Se borra todo esto:',
    deleted: [
      'Tu cuenta y tu perfil',
      'Tus trabajos y sus tiempos',
      'Tus caballos que nadie más usa',
      'Tus videos, fotos y audios',
      'Lo que compartiste',
      'Tus notificaciones',
      'Tus sesiones, aparatos e historial de accesos',
      'La copia de todo eso en el teléfono',
    ],
    kept: 'Lo que se queda, porque también es de otros:',
    keptItems: [
      'Los caballos que otra persona tiene en su cuenta.',
      'Los trabajos que otra persona tiene: los ve y los califica, así que siguen siendo suyos.',
    ],
    noApp: '¿No puedes entrar a la app? Escríbenos y la borramos por ti:',
    owner: '© Gelfenstein Farm',
    draft: 'Borrador para revisión legal: todavía no está vigente. Mientras tanto rige la versión publicada en la app actual.',
    draftDate: 'Borrador del',
  },
  en: {
    welcome: 'Welcome to EQUITIME CHRONOMETER',
    intro: 'The horse workout stopwatch by Gelfenstein Farm.',
    terms: 'Terms and conditions',
    privacy: 'Privacy policy',
    deleteLink: 'How to delete your account',
    support: 'Support:',
    copy: 'Copy',
    copied: 'Copied',
    getApp: 'Get the app',
    contents: 'Contents',
    effective: 'Effective date:',
    updated: 'Last updated:',
    home: 'Home',
    months: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
    deleteTitle: 'How to delete your account',
    deleteIntro: 'You can delete your account from the app at any time.',
    steps: [
      ['Open EQUITIME CHRONOMETER and sign in', ''],
      ['Go to “More”', '“Delete account” is at the end of the list.'],
      ['Tap “Delete account” and confirm with your password', 'We ask for your password so no one else can delete it.'],
    ],
    permanent: 'It is permanent and cannot be undone. All of this is deleted:',
    deleted: [
      'Your account and profile',
      'Your workouts and their times',
      'Your horses that no one else uses',
      'Your videos, photos and audios',
      'What you shared',
      'Your notifications',
      'Your sessions, devices and sign-in history',
      'The copy of all of it on your phone',
    ],
    kept: 'What stays, because it also belongs to others:',
    keptItems: [
      'The horses that another person has in their account.',
      'The workouts that another person has: they see and rate them, so they are still theirs.',
    ],
    noApp: "Can't get into the app? Write to us and we'll delete it for you:",
    owner: '© Gelfenstein Farm',
    draft: 'Draft for legal review: not yet in effect. Until then, the version published in the current app applies.',
    draftDate: 'Draft of',
  },
} as const;

const e = (value: unknown) => escapeHtml(value === null || value === undefined ? '' : String(value));

function longDate(value: string | null, lang: Lang): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  if (!match) return '';
  const [, year, month, day] = match;
  const name = TEXT[lang].months[Number(month) - 1] ?? '';
  return lang === 'es' ? `${Number(day)} de ${name} de ${year}` : `${name} ${Number(day)}, ${year}`;
}

function footer(lang: Lang): string {
  const t = TEXT[lang];
  return `<div class="install"><span>${t.getApp}</span>${storeBadges(lang)}</div>
  <footer class="owner">${t.owner}</footer>`;
}

// `base`: la URL pública de la 2.0 (bajo `/v2` mientras convivan): los enlaces van completos, así funcionan aunque se
// entre sin la barra final.
export function homePage(lang: Lang, nonce: string, base: string): string {
  const t = TEXT[lang];
  const body = `${brand(lang)}
  <main class="sheet info">
    <h1>${t.welcome}</h1>
    <p class="lead">${t.intro}</p>
    <nav class="links" aria-label="${t.home}">
      <a href="${e(base)}/termsandconditions">${t.terms}</a>
      <a href="${e(base)}/privacypolicy">${t.privacy}</a>
      <a href="${e(base)}/deleteaccount">${t.deleteLink}</a>
    </nav>
    <div class="mail"><span>${t.support}</span><code>${SUPPORT_EMAIL}</code><button type="button" data-copy="${SUPPORT_EMAIL}" data-done="${t.copied}">${t.copy}</button></div>
  </main>
  ${footer(lang)}`;
  return layout(lang, t.welcome, body, nonce, STYLES);
}

export function legalPage(doc: LegalDoc, lang: Lang, nonce: string, base: string): string {
  const t = TEXT[lang];
  const data = legal(doc, lang);
  const title = doc === 'privacy' ? t.privacy : t.terms;
  const date = longDate(data.date, lang);
  // Un borrador lo dice arriba, para que nadie lo tome por vigente (recomendación 5, aprobada por Luis el 8-Dic-2026).
  const draft = data.status === 'draft';
  const stamp = date ? `${draft ? t.draftDate : doc === 'privacy' ? t.effective : t.updated} ${date}` : '';
  const toc = data.sections.map((section) => `<li><a href="#${e(section.id)}">${e(section.title)}</a></li>`).join('');
  // Los títulos se escapan; los bloques son HTML propio y ya saneado (ver `legal`).
  const sections = data.sections
    .map(
      (section) => `<section id="${e(section.id)}"><h2>${e(section.title)}</h2>${section.blocks
        .map((block) => (block.type === 'h3' ? `<h3>${block.html}</h3>` : `<p>${block.html}</p>`))
        .join('')}</section>`,
    )
    .join('');
  const body = `${brand(lang)}
  <main class="sheet info legal">
    <a class="back" href="${e(base)}/">‹ ${t.home}</a>
    <h1>${title}</h1>
    ${draft ? `<p class="draft" role="note">${t.draft}</p>` : ''}
    ${stamp ? `<span class="stamp">${stamp}</span>` : ''}
    <nav class="toc" aria-label="${t.contents}"><b>${t.contents}</b><ol>${toc}</ol></nav>
    ${sections}
  </main>
  ${footer(lang)}`;
  return layout(lang, title, body, nonce, STYLES);
}

// Lo que se borra es lo de `DELETE /v2/me` (02-MAS §3.8), y lo que se queda, a la vista (decisión de Luis del 8-Dic-2026).
export function deleteAccountPage(lang: Lang, nonce: string, base: string): string {
  const t = TEXT[lang];
  const steps = t.steps
    .map(([title, note]) => `<li><div><b>${title}</b>${note ? `<span>${note}</span>` : ''}</div></li>`)
    .join('');
  const body = `${brand(lang)}
  <main class="sheet info">
    <a class="back" href="${e(base)}/">‹ ${t.home}</a>
    <h1>${t.deleteTitle}</h1>
    <p class="lead">${t.deleteIntro}</p>
    <ol class="steps">${steps}</ol>
    <div class="warn"><b>${t.permanent}</b><ul>${t.deleted.map((item) => `<li>${item}</li>`).join('')}</ul></div>
    <div class="keep"><b>${t.kept}</b><ul>${t.keptItems.map((item) => `<li>${item}</li>`).join('')}</ul></div>
    <div class="mail"><span>${t.noApp}</span><code>${SUPPORT_EMAIL}</code></div>
  </main>
  ${footer(lang)}`;
  return layout(lang, t.deleteTitle, body, nonce, STYLES);
}

const STYLES = `
.page{max-width:720px}
.info{gap:14px}
.info h1{font-size:30px}
.lead{margin:0;color:var(--muted)}
.links{display:grid;gap:8px}
.links a{display:flex;justify-content:space-between;align-items:center;text-decoration:none;color:var(--ink);background:var(--soft);border-radius:12px;padding:13px 14px;font-weight:600}
.links a::after{content:"›";color:var(--mode);font-size:20px}
.mail{display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:14px}
.mail code{font:600 14px var(--body);background:var(--soft);padding:6px 10px;border-radius:8px;user-select:all;overflow-wrap:anywhere}
.mail button{font:600 13px var(--body);border:1.5px solid var(--mode);color:var(--mode);background:transparent;border-radius:8px;padding:6px 10px;cursor:pointer}
.back{justify-self:start;font-size:13.5px;font-weight:600;color:var(--mode);text-decoration:none}
.stamp{font-size:13px;color:var(--muted)}
.draft{margin:0;background:var(--warn-bg);color:var(--warn);border-radius:10px;padding:10px 12px;font-size:14px;font-weight:600}
.toc{background:var(--soft);border-radius:12px;padding:12px 14px}
.toc b{font:700 15px var(--display);letter-spacing:.04em;text-transform:uppercase;color:var(--mode)}
.toc ol{list-style:none;margin:6px 0 0;padding:0;columns:2;column-gap:20px;font-size:13.5px}
.toc li{break-inside:avoid;padding:1px 0}
.toc a{color:var(--ink);text-decoration:none}
.legal section{display:grid;gap:8px;scroll-margin-top:16px}
.legal h2{font:700 21px/1.15 var(--display);margin:8px 0 0}
.legal h3{font:600 15px var(--body);margin:4px 0 0}
.legal p{margin:0;max-width:72ch;overflow-wrap:anywhere}
.legal a{color:var(--mode)}
.steps{counter-reset:s;list-style:none;margin:0;padding:0;display:grid;gap:12px}
.steps li{counter-increment:s;display:grid;grid-template-columns:34px 1fr;gap:10px;align-items:start}
.steps li::before{content:counter(s);width:34px;height:34px;border-radius:50%;background:var(--mode);color:var(--on-mode);display:grid;place-items:center;font:700 16px var(--display)}
.steps b{display:block}.steps span{color:var(--muted);font-size:14px}
.warn{background:var(--warn-bg);color:var(--warn);border-radius:12px;padding:12px 14px;display:grid;gap:6px}
.warn ul{margin:0;padding-left:18px;color:var(--ink);font-size:14px;columns:2;column-gap:18px}
.keep{background:var(--soft);border-radius:12px;padding:12px 14px;display:grid;gap:6px;font-size:14px}
.keep ul{margin:0;padding-left:18px}
.owner{text-align:center;font-size:12.5px;color:var(--muted)}
:root{--warn:#9b2c1f;--warn-bg:#fdecea}
@media (prefers-color-scheme:dark){:root{--warn:#ff8a7a;--warn-bg:#3a1d19}}
@media (max-width:520px){.toc ol,.warn ul{columns:1}}
`;
