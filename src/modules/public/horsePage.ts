import { escapeHtml } from '../../shared/html.js';
import { profilePhoto } from '../../shared/mediaFiles.js';
import type { PublicHorseShare } from '../horses/horses.service.js';
import { brand, layout, storeBadges, type Lang } from './page.js';
import { horseSection, icon, STYLES as SHARE_STYLES } from './workoutPage.js';

// La página del enlace de un caballo (`/h/:token`), para quien lo recibe sin la app o lo abre en una computadora. Maqueta aprobada
// por Luis el 14-Dic-2026 con sus dos propuestas («Podrás…» por nivel y el vencido con quién lo compartió):
// https://claude.ai/artifact/PVCogWtwoYdhgtUYEgirtb. Nunca acepta: aceptar es en la app. Muestra lo que mostraba sin sesión la
// página de la 2.3.1 (foto, nombre, sexo, pelaje, nacimiento, padres, quién lo comparte y el nivel); nunca trabajos ni usuarios.

type Level = PublicHorseShare['accessType'];

const TEXT = {
  es: {
    shared: (who: string, horse: string) => (who ? `${who} te compartió a ${horse}` : `Te compartieron a ${horse}`),
    preview: (horse: string, who: string) => (who ? `${horse} · compartido por ${who}` : horse),
    title: 'Caballo compartido',
    as: (level: Level) => `Como ${level}`,
    open: 'Abrir en la app',
    openHint: 'Ábrelo en Equitime Chronometer para aceptarlo. Así lo verás en tu lista de caballos.',
    until: 'El enlace sirve hasta el',
    untilShort: (level: Level, day: string) => `Como ${level} · el enlace sirve hasta el ${day}`,
    photo: (horse: string) => `Foto de ${horse}`,
    can: (level: Level) => `Como ${level} podrás`,
    rights: {
      Owner: ['ver todos sus trabajos y editar cualquiera;', 'cronometrarlo;', 'compartirlo con otros.'],
      Trainer: ['ver todos sus trabajos;', 'cronometrarlo y editar los trabajos que hagas;', 'recibir sus avisos.'],
      Guest: ['ver los trabajos que se hagan desde que aceptes.'],
    } as Record<Level, string[]>,
    install: '¿No tienes la app? Instálala y vuelve a abrir este enlace.',
    installOther: '¿Quieres cronometrar tus trabajos? Descarga la app.',
    note: 'Aquí solo ves los datos del caballo. Sus trabajos se ven en la app, después de aceptar.',
    expiredTitle: 'Este enlace venció',
    expiredBody: (who: string) =>
      `Los enlaces para compartir un caballo duran 72 horas. ${who ? `Pídele a ${who}` : 'Pide'} que te lo comparta de nuevo.`,
    missingTitle: 'No encontramos este enlace',
    missingBody:
      'Puede que el enlace esté incompleto o que ya no sirva. Si lo copiaste de un mensaje, ábrelo desde el mensaje original, o pide que te lo compartan otra vez.',
  },
  en: {
    shared: (who: string, horse: string) => (who ? `${who} shared ${horse} with you` : `${horse} was shared with you`),
    preview: (horse: string, who: string) => (who ? `${horse} · shared by ${who}` : horse),
    title: 'Shared horse',
    as: (level: Level) => `As ${level}`,
    open: 'Open in the app',
    openHint: "Open it in Equitime Chronometer to accept it. Then you'll see it in your horse list.",
    until: 'The link works until',
    untilShort: (level: Level, day: string) => `As ${level} · the link works until ${day}`,
    photo: (horse: string) => `Photo of ${horse}`,
    can: (level: Level) => `As ${level} you can`,
    rights: {
      Owner: ['see all its workouts and edit any of them;', 'time it;', 'share it with others.'],
      Trainer: ['see all its workouts;', 'time it and edit the workouts you record;', 'get its notifications.'],
      Guest: ['see the workouts recorded after you accept.'],
    } as Record<Level, string[]>,
    install: "Don't have the app? Install it and open this link again.",
    installOther: 'Want to time your own workouts? Get the app.',
    note: "Here you only see the horse's details. Its workouts are in the app, after you accept.",
    expiredTitle: 'This link has expired',
    expiredBody: (who: string) => `Links to share a horse last 72 hours. Ask ${who || 'the sender'} to share it again.`,
    missingTitle: "We couldn't find this link",
    missingBody:
      "The link may be incomplete or may no longer work. If you copied it from a message, open it from the original message, or ask for it to be shared again.",
  },
};

const e = (value: string) => escapeHtml(value);
const text = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const who = (share: PublicHorseShare) => text(`${share.sharedBy.firstName} ${share.sharedBy.lastName}`);

// El vencimiento con la hora del droplet en el HTML, como eAuction 2.0 (`expiry`); el script la cambia a la hora de quien la abre.
const ZONE = 'America/New_York';
const UNTIL: Intl.DateTimeFormatOptions = { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hour12: true };

export function expiryText(iso: string | null, lang: Lang): string {
  const date = new Date(iso ?? '');
  if (Number.isNaN(date.getTime())) return '';
  const value = new Intl.DateTimeFormat(lang === 'es' ? 'es' : 'en-US', { timeZone: ZONE, ...UNTIL }).format(date);
  // «jueves 17 de diciembre, 3:00 p. m.»: sin la coma tras el día de la semana, como la fecha del trabajo.
  return lang === 'es' ? value.replace(', ', ' ') : value;
}

function shortDay(iso: string | null, lang: Lang): string {
  const date = new Date(iso ?? '');
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(lang === 'es' ? 'es' : 'en-US', { timeZone: ZONE, day: 'numeric', month: 'short' }).format(date);
}

// La vista previa de WhatsApp: la foto del caballo o, si no tiene, el logo.
function openGraph(share: PublicHorseShare, lang: Lang, url: string, image: string, hasPhoto: boolean): string {
  const t = TEXT[lang];
  const day = shortDay(share.expiresAt, lang);
  return [
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="EQUITIME CHRONOMETER">',
    `<meta property="og:title" content="${e(t.preview(text(share.horse.name), who(share)))}">`,
    `<meta property="og:description" content="${e(day ? t.untilShort(share.accessType, day) : t.as(share.accessType))}">`,
    `<meta property="og:image" content="${e(image)}">`,
    `<meta property="og:url" content="${e(url)}">`,
    `<meta name="twitter:card" content="${hasPhoto ? 'summary_large_image' : 'summary'}">`,
    '',
  ].join('\n');
}

// El enlace sirve. «Abrir en la app» apunta a la misma dirección, como eAuction 2.0: con la app instalada, el sistema la abre en
// «Aceptar»; sin ella, la página sigue y abajo están las tiendas.
export function horsePage(share: PublicHorseShare, lang: Lang, nonce: string, url: string, logoUrl: string, mediaOrigin: string): string {
  const t = TEXT[lang];
  const horse = text(share.horse.name);
  const photo = profilePhoto(share.horse.media, mediaOrigin);
  const until = expiryText(share.expiresAt, lang);
  const rights = t.rights[share.accessType] ?? [];
  const body = `${brand(lang)}
  <main class="sheet">
    <div class="head"><div class="tag">${icon('horse')}</div><h1>${e(t.shared(who(share), horse))}</h1></div>
    ${photo ? `<div class="photo" data-photo><img src="${e(photo)}" alt="${e(t.photo(horse))}" decoding="async"></div>` : ''}
    <span class="level"><i></i>${e(t.as(share.accessType))}</span>
    <p>${t.openHint}</p>
    <a class="btn" href="${e(url)}">${t.open}</a>
    ${until ? `<div class="when">${t.until} <time data-at="${e(share.expiresAt ?? '')}">${e(until)}</time></div>` : ''}
  </main>
  ${horseSection(share.horse, lang)}
  ${rights.length ? `<section class="card"><h2>${e(t.can(share.accessType))}</h2><ul class="can">${rights.map((line) => `<li>${line}</li>`).join('')}</ul></section>` : ''}
  <div class="install"><span>${t.install}</span>${storeBadges(lang)}</div>
  <p class="note">${t.note}</p>`;
  return layout(lang, t.title, body, nonce, STYLES, { head: openGraph(share, lang, url, photo || logoUrl, Boolean(photo)), script: SCRIPT });
}

// Venció: dice quién lo compartió, para pedirle otro, y no muestra el caballo (propuesta 2 de la maqueta).
export function horseExpiredPage(share: PublicHorseShare, lang: Lang, nonce: string): string {
  const t = TEXT[lang];
  const body = `${brand(lang)}
  <main class="sheet">
    <div class="head"><div class="tag off">${icon('horse')}</div><h1>${t.expiredTitle}</h1></div>
    <p>${e(t.expiredBody(who(share)))}</p>
  </main>
  <div class="install"><span>${t.installOther}</span>${storeBadges(lang)}</div>`;
  return layout(lang, t.expiredTitle, body, nonce, STYLES);
}

// Código mal copiado, caballo borrado, o quien lo compartió ya no es Owner: no dice cuál, como la página del trabajo.
export function horseMissingPage(lang: Lang, nonce: string): string {
  const t = TEXT[lang];
  const body = `${brand(lang)}
  <main class="sheet">
    <div class="head"><div class="tag off">${icon('horse')}</div><h1>${t.missingTitle}</h1></div>
    <p>${t.missingBody}</p>
  </main>
  <div class="install"><span>${t.installOther}</span>${storeBadges(lang)}</div>`;
  return layout(lang, t.missingTitle, body, nonce, STYLES);
}

const STYLES = `${SHARE_STYLES}
.photo{border-radius:14px;overflow:hidden;aspect-ratio:4/3;background:var(--soft)}
.photo img{width:100%;height:100%;object-fit:cover;display:block}
.level{display:inline-flex;align-items:center;gap:6px;justify-self:start;background:var(--soft);border:1px solid var(--line);border-radius:999px;padding:4px 12px;font-weight:600;font-size:14px}
.level i{width:10px;height:10px;border-radius:50%;background:var(--accent)}
.btn{display:block;text-align:center;text-decoration:none;font:600 16px var(--body);padding:13px 16px;border-radius:12px;background:var(--mode);color:var(--on-mode)}
ul.can{margin:0;padding-left:18px;display:grid;gap:4px;font-size:14px}
`;

// La hora del vencimiento en la zona de quien abre la página, y la foto que ya no está en el bucket se quita sola.
const SCRIPT = `
(function(){
  var es=document.documentElement.lang==='es';
  document.querySelectorAll('time[data-at]').forEach(function(el){
    try{
      var v=new Intl.DateTimeFormat(es?'es':'en-US',{weekday:'long',day:'numeric',month:'long',hour:'numeric',minute:'2-digit',hour12:true}).format(new Date(el.getAttribute('data-at')));
      el.textContent=es?v.replace(', ',' '):v;
    }catch(e){}
  });
  document.querySelectorAll('[data-photo] img').forEach(function(img){
    function drop(){var box=img.closest('[data-photo]');if(box)box.remove();}
    img.addEventListener('error',drop);
    if(img.complete&&!img.naturalWidth&&img.currentSrc)drop();
  });
})();
`;
