import type { Lang } from './page.js';

// El óvalo de la página de un trabajo (maqueta del enlace, aprobada el 13-Dic-2026), con la salida y la meta reales. Las reglas son las
// de la pista de la app 2.5 (`track_model.dart` y `track_geometry.dart`), que vienen de la 2.3.1: 8 postes, uno por furlong, en contra
// de las agujas del reloj; la meta es el poste de abajo a la derecha, y desde Gate B, el de arriba a la izquierda.

type Pole = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export type TrackStart = {
  // Cómo se llama en la página: «5F», «2F+», «Gate A».
  label: string;
  kind: 'pole' | 'wire' | 'gateA' | 'gateB';
  // Los lapsos de la salida a la meta.
  wireLaps: number;
};

const LAPS_MAX = 8;
const LAPS_AFTER_WIRE = 3;
const FINISH: Pole = 6;
const pole = (n: number) => ((((n - 1) % 8) + 8) % 8 + 1) as Pole;

// La salida del trabajo. Con la distancia confirmada, manda esa (2.3.1, `workout_carousel_page.dart:2866`). null si la pista no la sabe
// dibujar: sin distancia, o de más de 6 furlongs.
export function trackStart(distance: string, actualFurlongs: number | null): TrackStart | null {
  if (distance === 'Gate A') return { label: distance, kind: 'gateA', wireLaps: 6 };
  if (distance === 'Gate B') return { label: distance, kind: 'gateB', wireLaps: 6 };
  const actual = actualFurlongs ?? 0;
  if (distance === '02 Furlongs Plus' && actual <= 0) return { label: '2F+', kind: 'wire', wireLaps: 0 };
  const furlongs = actual > 0 ? actual : Number(/^0?(\d+) Furlongs$/.exec(distance)?.[1] ?? 0);
  return furlongs >= 1 && furlongs <= 6 ? { label: `${furlongs}F`, kind: 'pole', wireLaps: furlongs } : null;
}

// La distancia como se lee, también cuando no hay óvalo («8F»). Vacía si no la hay.
export function distanceLabel(distance: string, actualFurlongs: number | null): string {
  if ((actualFurlongs ?? 0) > 0) return `${actualFurlongs}F`;
  const start = trackStart(distance, null);
  if (start) return start.label;
  const match = /^0?(\d+) Furlongs$/.exec(distance);
  return match ? `${match[1]}F` : distance;
}

// El estadio por el centro de la banda, en la caja de la app: dos rectas de 130 y dos curvas de radio 60.
const LEFT = 95;
const RIGHT = 225;
const MIDDLE = 95;
const RADIUS = 60;
const STRAIGHT = RIGHT - LEFT;
const TURN = Math.PI * RADIUS;
const LOOP = 2 * STRAIGHT + 2 * TURN;
const CHUTE = 85;

const POLE_AT: Record<Pole, number> = {
  1: RIGHT - 190,
  2: RIGHT - 130,
  3: STRAIGHT + TURN / 4,
  4: STRAIGHT + (TURN * 3) / 4,
  5: STRAIGHT + TURN + (130 - LEFT),
  6: STRAIGHT + TURN + (190 - LEFT),
  7: 2 * STRAIGHT + TURN + TURN / 4,
  8: 2 * STRAIGHT + TURN + (TURN * 3) / 4,
};

// Un punto a `along` del comienzo (arriba a la derecha), corrido `inset` hacia adentro.
function pointAt(along: number, inset = 0): [number, number] {
  const at = ((along % LOOP) + LOOP) % LOOP;
  const r = RADIUS - inset;
  if (at <= STRAIGHT) return [RIGHT - at, MIDDLE - r];
  if (at <= STRAIGHT + TURN) {
    const angle = (at - STRAIGHT) / RADIUS;
    return [LEFT - r * Math.sin(angle), MIDDLE - r * Math.cos(angle)];
  }
  if (at <= 2 * STRAIGHT + TURN) return [LEFT + (at - STRAIGHT - TURN), MIDDLE + r];
  const angle = (at - 2 * STRAIGHT - TURN) / RADIUS;
  return [RIGHT + r * Math.sin(angle), MIDDLE + r * Math.cos(angle)];
}

const n = (value: number) => String(Math.round(value * 10) / 10);
const points = (list: [number, number][]) => list.map(([x, y]) => `${n(x)},${n(y)}`).join(' ');

// Los postes de la ruta: el primero es el de la primera vuelta.
function routePoles(start: TrackStart): Pole[] {
  const first = start.kind === 'wire' ? 7 : start.kind === 'gateA' ? 1 : start.kind === 'gateB' ? 5 : FINISH - start.wireLaps + 1;
  return Array.from({ length: LAPS_MAX }, (_, lap) => pole(first + lap));
}

// Cuántos lapsos se dibujan: los marcados o, si son menos, hasta la meta. Con el tope de la pista.
export function drawnLaps(start: TrackStart, laps: number): number {
  return Math.min(Math.max(laps, start.wireLaps), Math.min(start.wireLaps + LAPS_AFTER_WIRE, LAPS_MAX));
}

const TEXT = {
  es: { start: 'Salida', finish: 'Meta', startAtFinish: 'Salida en la meta', label: 'Diagrama de la pista' },
  en: { start: 'Start', finish: 'Finish', startAtFinish: 'Start at the finish', label: 'Track diagram' },
} as const;

// La etiqueta de un poste va por dentro de la pista, hacia el centro para que no toque la banda.
function label(at: Pole, text: string, className: string): string {
  const [x, y] = pointAt(POLE_AT[at], 25);
  const side = at === 3 || at === 4 ? 'start' : at >= 7 ? 'end' : 'middle';
  const dx = side === 'start' ? -6 : side === 'end' ? 6 : 0;
  return `<text x="${n(x + dx)}" y="${n(y + 4)}" text-anchor="${side}" class="${className}">${text}</text>`;
}

// `start.label` sale de una lista cerrada o de un número: no trae texto del usuario.
export function trackDiagram(start: TrackStart, laps: number, lang: Lang): string {
  const t = TEXT[lang];
  const route = routePoles(start);
  const done = drawnLaps(start, laps);
  const finish = start.wireLaps === 0 ? FINISH : route[start.wireLaps - 1]!;
  const gate = start.kind === 'gateA' || start.kind === 'gateB';
  const startPole = start.kind === 'wire' ? FINISH : pole(FINISH - start.wireLaps);
  const from = start.kind === 'gateA' ? 0 : start.kind === 'gateB' ? STRAIGHT + TURN : POLE_AT[startPole];

  // El trazo: el chute, si sale de un gate, y el estadio hasta el último poste.
  const path: [number, number][] = [];
  if (start.kind === 'gateA') path.push([RIGHT + CHUTE, MIDDLE - RADIUS]);
  if (start.kind === 'gateB') path.push([LEFT - CHUTE, MIDDLE + RADIUS]);
  const last = done > 0 ? route[done - 1]! : startPole;
  let length = done > 0 ? POLE_AT[last] - from : 0;
  if (done > 0 && length <= 0) length += LOOP;
  for (let step = 0; step <= length; step += 3) path.push(pointAt(from + step));
  if (done > 0) path.push(pointAt(from + length));

  const stadium = `<rect x="${LEFT - RADIUS}" y="${MIDDLE - RADIUS}" width="${STRAIGHT + 2 * RADIUS}" height="${2 * RADIUS}" rx="${RADIUS}" class="band"/>`;
  const chute =
    start.kind === 'gateA'
      ? `<path d="M${RIGHT + CHUTE} ${MIDDLE - RADIUS}H${RIGHT}" class="band"/>`
      : start.kind === 'gateB'
        ? `<path d="M${LEFT - CHUTE} ${MIDDLE + RADIUS}H${LEFT}" class="band"/>`
        : '';
  const dots = (Object.keys(POLE_AT) as unknown as string[])
    .map(Number)
    .filter((at) => at !== finish)
    .map((at) => {
      const [x, y] = pointAt(POLE_AT[at as Pole], 12);
      return `<circle cx="${n(x)}" cy="${n(y)}" r="3" class="pole"/>`;
    })
    .join('');
  const [fx, fy] = pointAt(POLE_AT[finish]);
  const bar = `<rect x="${n(fx - 2)}" y="${n(fy - 13)}" width="4" height="26" class="finish"/>`;

  const [sx, sy] = path[0] ?? pointAt(from);
  const marks = [`<circle cx="${n(sx)}" cy="${n(sy)}" r="7" class="start"/>`];
  if (start.kind === 'gateA') marks.push(`<text x="318" y="14" text-anchor="end">${t.start} · ${start.label}</text>`);
  else if (start.kind === 'gateB') marks.push(`<text x="2" y="182" text-anchor="start">${t.start} · ${start.label}</text>`);
  else marks.push(label(startPole, start.kind === 'wire' ? t.startAtFinish : `${t.start} · ${start.label}`, ''));
  if (start.kind !== 'wire') marks.push(label(finish, t.finish, 'red'));
  // Lo que siguió después de la meta, con su punto final. Si da la vuelta completa, cae en la salida y no se repite.
  const after = done - start.wireLaps;
  if (after > 0) {
    const [ex, ey] = pointAt(POLE_AT[last]);
    if (gate || last !== startPole) marks.push(`<circle cx="${n(ex)}" cy="${n(ey)}" r="5" class="end"/>`, label(last, `+${after}F`, ''));
  }
  return `<svg class="oval" viewBox="0 0 320 190" role="img" aria-label="${t.label}">${stadium}${chute}${dots}<polyline points="${points(path)}" class="route"/>${bar}${marks.join('')}</svg>`;
}
