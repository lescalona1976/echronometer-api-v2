import { escapeHtml } from '../../shared/html.js';
import type { PublicFile } from '../../shared/mediaFiles.js';
import { parseClock, type Lap, type PublicShare } from '../workouts/workouts.model.js';
import { asset, brand, layout, storeBadges, type Lang } from './page.js';
import { distanceLabel, trackDiagram, trackStart } from './trackDiagram.js';

// La página del enlace de un trabajo (`/w/:code`), para quien lo recibe sin cuenta y sin la app. Maqueta aprobada por Luis el
// 13-Dic-2026 (entrega 3): https://claude.ai/artifact/KMvQyiARkzovv5BXBGjwfF. Muestra lo que eligió quien comparte
// (`publicShareView`), nunca los comentarios, el clima, el correo ni los archivos de equipo o privados.

const TEXT = {
  es: {
    shared: (who: string, horse: string) => (horse ? `${who} te compartió un trabajo de ${horse}` : `${who} te compartió un trabajo`),
    sharedNobody: (horse: string) => (horse ? `Te compartieron un trabajo de ${horse}` : 'Te compartieron un trabajo'),
    preview: (horse: string) => (horse ? `Trabajo de ${horse}` : 'Trabajo compartido'),
    sharedBy: (who: string) => `compartido por ${who}`,
    inTime: (distance: string, time: string) => `${distance} en ${time}`,
    title: 'Trabajo compartido',
    open: 'Abrir en la app',
    time: 'Tiempo',
    totalTime: 'Tiempo total',
    distance: 'Distancia',
    topSpeed: 'mph máx.',
    laps: 'Parciales',
    lap: 'Parcial',
    total: 'Acumulado',
    finish: 'Meta',
    track: 'En contra de las agujas del reloj, como en el cronómetro.',
    work: 'El trabajo',
    trainer: 'Entrenador',
    jockey: 'Jinete',
    type: 'Tipo',
    racecourse: 'Hipódromo',
    surface: 'Pista',
    horse: 'El caballo',
    media: { both: 'Fotos y video', photo: 'Fotos', video: 'Video' },
    photo: 'Foto',
    video: 'Video',
    voice: 'Notas de voz',
    of: 'de',
    prev: 'Anterior',
    next: 'Siguiente',
    play: 'Escuchar',
    pause: 'Pausar',
    install: '¿Quieres cronometrar tus trabajos? Descarga la app.',
    note: (who: string) => `Aquí ves lo que ${who || 'esta persona'} eligió compartir. Los comentarios se quedan en la app.`,
    missingTitle: 'No encontramos este trabajo',
    missingBody:
      'Puede que lo hayan borrado o que el enlace esté incompleto. Si lo copiaste de un mensaje, ábrelo desde el mensaje original, o pide que te lo compartan otra vez.',
    surfaces: { Dirt: 'Arena (Dirt)', Turf: 'Grama (Turf)', Artificial: 'Sintética (Artificial)' } as Record<string, string>,
    conditions: { fast: 'rápida', good: 'buena', yielding: 'algo blanda', soft: 'blanda', heavy: 'pesada', frozen: 'helada' } as Record<string, string>,
    genders: { stallion: 'Semental', mare: 'Yegua', gelding: 'Castrado', colt: 'Potro', filly: 'Potranca' } as Record<string, string>,
  },
  en: {
    shared: (who: string, horse: string) => (horse ? `${who} shared a workout of ${horse} with you` : `${who} shared a workout with you`),
    sharedNobody: (horse: string) => (horse ? `A workout of ${horse} was shared with you` : 'A workout was shared with you'),
    preview: (horse: string) => (horse ? `Workout of ${horse}` : 'Shared workout'),
    sharedBy: (who: string) => `shared by ${who}`,
    inTime: (distance: string, time: string) => `${distance} in ${time}`,
    title: 'Shared workout',
    open: 'Open in the app',
    time: 'Time',
    totalTime: 'Total time',
    distance: 'Distance',
    topSpeed: 'top mph',
    laps: 'Laps',
    lap: 'Lap',
    total: 'Total',
    finish: 'Finish',
    track: 'Counterclockwise, as on the stopwatch.',
    work: 'The workout',
    trainer: 'Trainer',
    jockey: 'Jockey',
    type: 'Type',
    racecourse: 'Racecourse',
    surface: 'Track',
    horse: 'The horse',
    media: { both: 'Photos and video', photo: 'Photos', video: 'Video' },
    photo: 'Photo',
    video: 'Video',
    voice: 'Voice notes',
    of: 'of',
    prev: 'Previous',
    next: 'Next',
    play: 'Listen',
    pause: 'Pause',
    install: 'Want to time your own workouts? Get the app.',
    note: (who: string) => `Here you see what ${who || 'this person'} chose to share. Comments stay in the app.`,
    missingTitle: "We couldn't find this workout",
    missingBody:
      'It may have been deleted, or the link may be incomplete. If you copied it from a message, open it from the original message, or ask for it to be shared again.',
    surfaces: { Dirt: 'Dirt', Turf: 'Turf', Artificial: 'Synthetic' } as Record<string, string>,
    conditions: {} as Record<string, string>,
    genders: { stallion: 'Stallion', mare: 'Mare', gelding: 'Gelding', colt: 'Colt', filly: 'Filly' } as Record<string, string>,
  },
};

// El pelaje con las abreviaturas que lee la 2.3.1 (`getHorseColor`). En español concuerda con el sexo: «potranca castaña».
const COATS: Record<string, { en: string; es: [string, string] }> = {};
for (const [codes, en, male, female] of [
  [['Black', 'BLK'], 'black', 'negro', 'negra'],
  [['Chestnut', 'CH'], 'chestnut', 'alazán', 'alazana'],
  [['Brown / Dark Brown', 'B', 'DB/BR'], 'brown / dark brown', 'castaño', 'castaña'],
  [['Grey / Roan', 'GR/RO'], 'grey / roan', 'tordillo', 'tordilla'],
  [['White', 'W'], 'white', 'blanco', 'blanca'],
] as const) {
  for (const code of codes) COATS[code] = { en, es: [male, female] };
}

// Un lapso de menos de 9 s es un toque doble: no cuenta para la velocidad máxima, como en Tendencias (`trendMinLapMs`).
const MIN_LAP_MS = 9000;

const e = (value: string) => escapeHtml(value);
const text = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

// «12.30» bajo el minuto y «1:01.20» desde el minuto, como la app.
export function lapTime(ms: number): string {
  const hundredths = Math.round(ms / 10);
  const minutes = Math.floor(hundredths / 6000);
  const seconds = String(Math.floor((hundredths % 6000) / 100)).padStart(minutes > 0 ? 2 : 1, '0');
  const tail = `${seconds}.${String(hundredths % 100).padStart(2, '0')}`;
  return minutes > 0 ? `${minutes}:${tail}` : tail;
}

const speed = (mph: number, lang: Lang) => mph.toFixed(2).replace('.', lang === 'es' ? ',' : '.');

// La fecha es la hora del lugar, sin zona: se escribe tal cual, sin pasarla a la zona del servidor ni de quien mira.
function wallDate(value: string | null, lang: Lang, options: Intl.DateTimeFormatOptions): string {
  const date = new Date(`${(value ?? '').replace(' ', 'T')}Z`);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1980) return '';
  return new Intl.DateTimeFormat(lang === 'es' ? 'es' : 'en-US', { timeZone: 'UTC', ...options }).format(date);
}
export const capital = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

export function workoutWhen(value: string | null, lang: Lang): string {
  const day = wallDate(value, lang, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  if (!day) return '';
  const time = wallDate(value, lang, { hour: 'numeric', minute: '2-digit', hour12: true });
  return `${capital(lang === 'es' ? day.replace(', ', ' ') : day)} · ${time}`;
}

// Las cifras que salen en la página y en la vista previa.
export function figures(view: PublicShare) {
  const { workout, laps } = view;
  const actual = (workout.actualDistanceFurlongs ?? 0) > 0 ? workout.actualDistanceFurlongs : null;
  const start = trackStart(workout.distance, actual);
  const distance = distanceLabel(workout.distance, actual);
  const lastMs = laps.at(-1)?.totalMs ?? 0;
  const totalMs = lastMs > 0 ? lastMs : (parseClock(workout.workoutTime) ?? 0);
  // La velocidad es por lapso de un furlong; con la distancia confirmada se corrige por ella, como la app (`lapSpeedMph`).
  const factor = actual !== null && laps.length > 0 ? actual / laps.length : 1;
  const speedOf = (lap: Lap) => (lap.speedMph === null ? null : lap.speedMph * factor);
  const best = laps.reduce<Lap | null>(
    (found, lap) => (lap.timeMs >= MIN_LAP_MS && lap.speedMph !== null && (found === null || lap.speedMph > found.speedMph!) ? lap : found),
    null,
  );
  // El número del lapso que cae en la meta, si se marcó. Con la distancia confirmada distinta de los lapsos, no se sabe.
  const finishLap = start && start.wireLaps > 0 && (actual === null || actual === laps.length) && laps.length >= start.wireLaps ? start.wireLaps : null;
  const afterFinish = start !== null && actual === null && laps.length > start.wireLaps && start.wireLaps > 0;
  return { start, distance, totalMs, best, speedOf, finishLap, afterFinish, actual };
}

// «5F en 1:01.60»: el tiempo a la meta, aunque el caballo haya seguido. Si no se marcó la meta, la distancia y el tiempo van sueltos.
function summary(view: PublicShare, lang: Lang): string {
  const f = figures(view);
  const toFinish = f.finishLap === null ? null : (view.laps[f.finishLap - 1]?.totalMs ?? null);
  const atFinish = f.start?.kind === 'pole' ? (f.actual === null ? toFinish : f.totalMs) : null;
  if (atFinish) return TEXT[lang].inTime(f.distance, lapTime(atFinish));
  return [f.distance, f.totalMs > 0 ? lapTime(f.totalMs) : ''].filter(Boolean).join(' · ');
}

function names(view: PublicShare) {
  return { who: text(`${view.sharedBy.firstName} ${view.sharedBy.lastName}`), horse: text(view.horse?.name) };
}

// Las etiquetas de la vista previa en WhatsApp, como el dossier de eAuction: la primera foto compartida o, si no hay, el logo.
function openGraph(view: PublicShare, lang: Lang, url: string, logoUrl: string): string {
  const t = TEXT[lang];
  const { who, horse } = names(view);
  const day = wallDate(view.workout.date, lang, { day: 'numeric', month: 'short', year: 'numeric' });
  const title = [t.preview(horse), day].filter(Boolean).join(' · ');
  const description = [summary(view, lang), who ? t.sharedBy(who) : ''].filter(Boolean).join(' · ');
  const photo = view.media.find((file) => file.kind === 'photo' && !/\.heic$/i.test(file.url));
  return [
    '<meta property="og:type" content="article">',
    '<meta property="og:site_name" content="EQUITIME CHRONOMETER">',
    `<meta property="og:title" content="${e(title)}">`,
    `<meta property="og:description" content="${e(description)}">`,
    `<meta property="og:image" content="${e(photo?.url ?? logoUrl)}">`,
    `<meta property="og:url" content="${e(url)}">`,
    `<meta name="twitter:card" content="${photo ? 'summary_large_image' : 'summary'}">`,
    '',
  ].join('\n');
}

export const icon = (name: 'horse' | 'chronometer') => `<img src="${asset(`icon-${name}.png`, 'image/png')}" alt="">`;

function lapsCard(view: PublicShare, lang: Lang): string {
  const t = TEXT[lang];
  const { start, best, speedOf, finishLap, actual } = figures(view);
  if (view.laps.length === 0) return '';
  const mark = (lap: number) => {
    if (lap === finishLap) return ` <span class="mark red">${t.finish}</span>`;
    const after = start && actual === null ? lap - start.wireLaps : 0;
    return after > 0 ? ` <span class="mark">+${after}F</span>` : '';
  };
  const rows = [...view.laps].reverse().map((lap) => {
    const mph = speedOf(lap);
    return `<tr${lap === best ? ' class="best"' : ''}><td>${lap.lap}${mark(lap.lap)}</td><td>${lapTime(lap.timeMs)}</td><td>${lapTime(lap.totalMs)}</td><td>${mph === null ? '—' : speed(mph, lang)}</td></tr>`;
  });
  const oval = start ? `<div class="track">${trackDiagram(start, actual ?? view.laps.length, lang)}</div><p class="note mid">${t.track}</p>` : '';
  return `<section class="card"><h2>${icon('chronometer')}${t.laps}</h2>
    <table class="laps"><thead><tr><th scope="col">${t.lap}</th><th scope="col">${t.time}</th><th scope="col">${t.total}</th><th scope="col">mph</th></tr></thead><tbody>${rows.join('')}</tbody></table>${oval}</section>`;
}

// «Más información», si se pidió: los textos de la base, sin las filas vacías.
function workCard(view: PublicShare, lang: Lang): string {
  const t = TEXT[lang];
  const w: Record<string, unknown> = view.workout;
  const condition = text(w.trackCondition);
  const surface = text(w.surface);
  // El estado solo se dice con la pista: la 2.3.1 lo llena sola con «good» en casi todos.
  const track = surface ? [t.surfaces[surface] ?? surface, condition ? (t.conditions[condition] ?? condition) : ''].filter(Boolean).join(' · ') : '';
  const facts = [
    [t.trainer, text(w.trainer)],
    [t.jockey, text(w.jockey)],
    [t.type, text(w.workoutType)],
    [t.racecourse, text(w.racecourse)],
    [t.surface, track],
  ].filter(([, value]) => value);
  if (!view.options.details || facts.length === 0) return '';
  return `<section class="card"><h2>${t.work}</h2><dl>${facts.map(([name, value]) => `<dt>${name}</dt><dd>${e(value!)}</dd>`).join('')}</dl></section>`;
}

function horseCard(view: PublicShare, lang: Lang): string {
  return view.horse ? horseSection(view.horse, lang) : '';
}

// La tarjeta «El caballo»: nombre, sexo · pelaje · nacimiento y pedigrí. La usan la página del trabajo y la del caballo (`/h/`).
export function horseSection(horse: Record<string, unknown>, lang: Lang): string {
  const t = TEXT[lang];
  const name = text(horse.name);
  if (!name) return '';
  const gender = text(horse.gender).toLowerCase();
  const female = gender === 'filly' || gender === 'mare';
  const coat = COATS[text(horse.color)];
  const born = wallDate(horse.dob ? `${text(horse.dob)}T00:00:00` : null, lang, { day: 'numeric', month: 'short', year: 'numeric' });
  const line = [
    t.genders[gender] ?? '',
    coat ? (lang === 'es' ? coat.es[female ? 1 : 0] : coat.en) : '',
    born ? `${lang === 'es' ? (female ? 'nacida el' : 'nacido el') : 'foaled'} ${born}` : '',
  ].filter(Boolean).join(' · ');
  const sire = text(horse.sire);
  const dam = text(horse.dame);
  const pedigree = sire || dam ? `<div class="ped">${[sire, dam].filter(Boolean).map((value) => `<b>${e(value)}</b>`).join(' <span class="x">×</span> ')}</div>` : '';
  return `<section class="card"><h2>${t.horse}</h2><div><b class="name">${e(name)}</b>${line ? `<div class="when">${e(capital(line))}</div>` : ''}</div>${pedigree}</section>`;
}

// Las fotos y los videos, en el carrusel de la página de compartir de eAuction. Un archivo que ya no está en el bucket se quita solo.
function mediaCard(files: PublicFile[], lang: Lang): string {
  const t = TEXT[lang];
  const shots = files.filter((file) => file.kind !== 'audio');
  if (shots.length === 0) return '';
  const kinds = new Set(shots.map((file) => file.kind));
  const title = kinds.size > 1 ? t.media.both : kinds.has('photo') ? t.media.photo : t.media.video;
  const items = shots.map((file) =>
    file.kind === 'photo'
      ? `<div class="shot" data-item><img src="${e(file.url)}" alt="${t.photo}" loading="lazy" decoding="async"><span class="lbl">${t.photo}</span></div>`
      : `<div class="shot" data-item><video src="${e(file.url)}#t=0.1" controls playsinline preload="metadata" aria-label="${t.video}"></video></div>`,
  );
  return `<section class="card" data-group><div class="bar"><h2>${title}</h2><div class="nav"><button type="button" data-step="-1" aria-label="${t.prev}">‹</button><span data-count data-of="${t.of}">1 ${t.of} ${shots.length}</span><button type="button" data-step="1" aria-label="${t.next}">›</button></div></div>
    <div class="rail" tabindex="0">${items.join('')}</div></section>`;
}

function voiceCard(files: PublicFile[], lang: Lang): string {
  const t = TEXT[lang];
  const notes = files.filter((file) => file.kind === 'audio');
  if (notes.length === 0) return '';
  const items = notes.map(
    (file) => `<div class="audio" data-item><button type="button" class="pb" data-play="${t.play}" data-pause="${t.pause}" aria-label="${t.play}"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="i-play" d="M8 5v14l11-7z"/><path class="i-pause" d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg></button><span class="wave"><i></i></span><small>0:00</small><audio src="${e(file.url)}" preload="metadata"></audio></div>`,
  );
  return `<section class="card" data-group><h2>${t.voice}</h2>${items.join('')}</section>`;
}

// «Abrir en la app» apunta a la misma dirección, como la del caballo y eAuction 2.0: con la app instalada el sistema la abre; es el
// respaldo para cuando el teléfono mostró la página igual (Luis, 14-Dic: la web solo si la app no lo abre).
export function workoutPage(view: PublicShare, lang: Lang, nonce: string, url: string, logoUrl: string): string {
  const t = TEXT[lang];
  const { who, horse } = names(view);
  const f = figures(view);
  const when = workoutWhen(view.workout.date, lang);
  const top = f.best ? f.speedOf(f.best) : null;
  const stats = [
    f.totalMs > 0 ? [lapTime(f.totalMs), f.afterFinish ? t.totalTime : t.time] : null,
    f.distance ? [f.distance, t.distance] : null,
    top !== null ? [speed(top, lang), t.topSpeed] : null,
  ].filter((item) => item !== null);
  const body = `${brand(lang)}
  <main class="sheet">
    <div class="head"><div class="tag">${icon('horse')}</div><h1>${e(who ? t.shared(who, horse) : t.sharedNobody(horse))}</h1></div>
    ${when ? `<div class="when">${e(when)}</div>` : ''}
    ${stats.length ? `<div class="stats">${stats.map(([value, name]) => `<div class="stat"><b>${e(value!)}</b><span>${name}</span></div>`).join('')}</div>` : ''}
    <a class="btn" href="${e(url)}">${t.open}</a>
  </main>
  ${lapsCard(view, lang)}${workCard(view, lang)}${horseCard(view, lang)}${mediaCard(view.media, lang)}${voiceCard(view.media, lang)}
  <div class="install"><span>${t.install}</span>${storeBadges(lang)}</div>
  <p class="note">${e(t.note(who))}</p>`;
  return layout(lang, t.title, body, nonce, STYLES, { head: openGraph(view, lang, url, logoUrl), script: SCRIPT });
}

// Código mal copiado, trabajo borrado, agendado que aún no se corre, o quien lo compartió ya no puede: no dice cuál.
export function workoutMissingPage(lang: Lang, nonce: string): string {
  const t = TEXT[lang];
  const body = `${brand(lang)}
  <main class="sheet">
    <div class="head"><div class="tag off">${icon('chronometer')}</div><h1>${t.missingTitle}</h1></div>
    <p>${t.missingBody}</p>
  </main>
  <div class="install"><span>${t.install}</span>${storeBadges(lang)}</div>`;
  return layout(lang, t.missingTitle, body, nonce, STYLES);
}

export const STYLES = `
.page{max-width:640px;gap:16px}
.sheet p{margin:0;color:var(--muted)}
.head{display:flex;gap:14px;align-items:center}.head h1{min-width:0;overflow-wrap:anywhere}
.tag{flex:none;display:grid;place-items:center;width:84px;height:84px;border-radius:50%;background:var(--plate);border:5px solid var(--accent)}
.tag img{width:46px;height:46px;object-fit:contain}.tag.off{border-color:#8A8174;filter:grayscale(1)}
.when{font-size:13.5px;color:var(--muted)}
.stats{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:8px}
.stat{background:var(--soft);border-radius:12px;padding:8px 10px;display:grid;min-width:0}
.stat b{font-family:var(--display);font-size:26px;line-height:1;font-variant-numeric:tabular-nums}.stat span{font-size:12px;color:var(--muted)}
.card{background:var(--card);border-radius:16px;padding:14px 16px;display:grid;gap:10px;border:1px solid var(--line);min-width:0}
h2{font-family:var(--display);font-size:21px;margin:0;display:flex;align-items:center;gap:8px}
h2 img{width:28px;height:28px;object-fit:contain;background:var(--plate);border-radius:8px;padding:1px}
.laps{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums;font-size:14.5px}
.laps th{font:600 12px var(--body);color:var(--muted);text-align:right;padding:4px 6px;border-bottom:1px solid var(--line)}
.laps td{text-align:right;padding:7px 6px;border-bottom:1px solid var(--line)}
.laps th:first-child,.laps td:first-child{text-align:left}
.laps tr:last-child td{border-bottom:0}.laps .best td{color:var(--mode);font-weight:600}
.mark{font:600 11px var(--body);border-radius:5px;padding:1px 5px;background:var(--mode);color:var(--on-mode)}.mark.red{background:#C62828;color:#fff}
.track{border-radius:12px;background:var(--soft);padding:8px}
.oval{display:block;width:100%;max-width:420px;margin:0 auto;height:auto}
.oval text{font:600 11px var(--body);fill:var(--muted)}.oval text.red{fill:var(--finish)}
.oval .band{fill:none;stroke:#CDBF9F;stroke-width:18}.oval .pole{fill:#4C9A2A}.oval .finish{fill:#C62828}
.oval .route{fill:none;stroke:var(--accent);stroke-width:6;stroke-linecap:round;stroke-linejoin:round}
.oval .start{fill:#78590C;stroke:#fff;stroke-width:1.5}.oval .end{fill:#1F1B13;stroke:#fff;stroke-width:1.5}
:root{--finish:#C62828}@media (prefers-color-scheme:dark){:root{--finish:#FF8A80}.oval .band{stroke:#6B5F49}}
dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:5px 14px;font-size:14px}dt{color:var(--muted)}dd{margin:0;min-width:0;overflow-wrap:anywhere}
.name{font-family:var(--display);font-size:22px;line-height:1.1;overflow-wrap:anywhere}.ped{font-size:14px;overflow-wrap:anywhere}.ped b{font-weight:600}.ped .x{color:var(--muted)}
.bar{display:flex;align-items:center;justify-content:space-between;gap:10px}
.nav{display:flex;gap:8px;align-items:center}.nav[hidden]{display:none}.nav span{font-size:13px;color:var(--muted);min-width:7ch;text-align:center;font-variant-numeric:tabular-nums}
.nav button{width:38px;height:38px;border-radius:50%;border:1px solid var(--line);background:var(--card);color:var(--ink);font-size:18px;cursor:pointer}
.rail{display:grid;grid-auto-flow:column;grid-auto-columns:88%;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;padding-bottom:4px;overscroll-behavior-x:contain}
.rail.one{grid-auto-columns:100%}
.shot{scroll-snap-align:start;border-radius:14px;overflow:hidden;aspect-ratio:4/3;background:#000;position:relative;min-width:0}
.shot img,.shot video{width:100%;height:100%;object-fit:contain;display:block}
.lbl{position:absolute;left:10px;bottom:10px;background:rgba(0,0,0,.6);color:#fff;font-size:12px;padding:2px 8px;border-radius:8px}
.audio{display:flex;align-items:center;gap:10px;background:var(--soft);border-radius:12px;padding:8px 10px}
.pb{flex:none;width:38px;height:38px;border:0;border-radius:50%;background:var(--mode);display:grid;place-items:center;cursor:pointer;padding:0}
.pb svg{width:22px;height:22px;fill:var(--on-mode)}.pb .i-pause,.pb.on .i-play{display:none}.pb.on .i-pause{display:inline}
.wave{flex:1;height:6px;border-radius:3px;background:var(--line);overflow:hidden}.wave i{display:block;height:100%;width:0;background:var(--mode)}
.audio small{color:var(--muted);font-variant-numeric:tabular-nums;min-width:4ch;text-align:right}
.note{margin:0;font-size:12.5px;color:var(--muted)}.mid{text-align:center}
.btn{display:block;text-align:center;text-decoration:none;font:600 16px var(--body);padding:13px 16px;border-radius:12px;background:var(--mode);color:var(--on-mode)}
.rail:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
`;

// El carrusel con sus flechas y contador, las notas de voz (una a la vez) y lo que ya no está en el bucket, que se quita solo.
const SCRIPT = `
(function(){
  var smooth=window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth';
  var rail=document.querySelector('.rail'),count=document.querySelector('[data-count]'),nav=document.querySelector('.nav');
  function step(){var c=rail.children;return c.length>1?c[1].offsetLeft-c[0].offsetLeft:1;}
  function index(){
    if(rail.scrollLeft+rail.clientWidth>=rail.scrollWidth-2&&rail.scrollLeft>0)return rail.children.length-1;
    return Math.min(rail.children.length-1,Math.round(rail.scrollLeft/step()));
  }
  function show(){
    if(!rail||!rail.isConnected)return;
    var n=rail.children.length;
    nav.hidden=n<2;rail.classList.toggle('one',n<2);
    count.textContent=(index()+1)+' '+count.getAttribute('data-of')+' '+n;
  }
  function drop(media){
    var item=media.closest('[data-item]'),group=media.closest('[data-group]');
    if(!item||!group)return;
    item.remove();
    if(!group.querySelector('[data-item]'))group.remove();
    show();
  }
  document.querySelectorAll('[data-item] img,[data-item] video,[data-item] audio').forEach(function(m){
    m.addEventListener('error',function(){drop(m);});
    if(m.error||(m.tagName==='IMG'&&m.complete&&!m.naturalWidth&&m.currentSrc))drop(m);
  });
  if(rail){
    document.querySelectorAll('[data-step]').forEach(function(b){b.addEventListener('click',function(){
      var c=rail.children,i=Math.max(0,Math.min(c.length-1,index()+Number(b.getAttribute('data-step'))));
      rail.scrollTo({left:c[i].offsetLeft-c[0].offsetLeft,behavior:smooth});
    });});
    rail.addEventListener('scroll',show,{passive:true});
    show();
  }
  function clock(s){s=Math.round(s);return Math.floor(s/60)+':'+String(s%60).padStart(2,'0');}
  var playing=null;
  document.querySelectorAll('.audio').forEach(function(box){
    var a=box.querySelector('audio'),b=box.querySelector('button'),fill=box.querySelector('i'),time=box.querySelector('small');
    function known(){return isFinite(a.duration)&&a.duration>0;}
    function draw(){
      var on=!a.paused&&!a.ended;
      b.classList.toggle('on',on);b.setAttribute('aria-label',b.getAttribute(on?'data-pause':'data-play'));
      time.textContent=clock(a.currentTime>0&&!a.ended?a.currentTime:(known()?a.duration:0));
      fill.style.width=(known()&&!a.ended?a.currentTime/a.duration*100:0)+'%';
    }
    b.addEventListener('click',function(){
      if(!a.paused){a.pause();return;}
      if(playing&&playing!==a)playing.pause();
      playing=a;a.play().catch(function(){draw();});
    });
    ['loadedmetadata','durationchange','timeupdate','play','pause','ended'].forEach(function(n){a.addEventListener(n,draw);});
    draw();
  });
})();
`;
