// Los tipos, las reglas y las vistas del tramo de Trabajos (04-TRABAJOS, secciones 3, 4 y 7.4). Sin base y sin HTTP: los usan
// el servicio, el repositorio y los dobles de las pruebas.
import { mediaKindOf, publicFiles } from '../../shared/mediaFiles.js';
import { isBlocked, type MediaUpdate } from '../horses/horses.model.js';

// Los valores del API actual (workout.controller.js, líneas 53-66). Los tipos son los de la 2.3.1 (Luis, 8-Dic).
export const SURFACES = ['Artificial', 'Dirt', 'Turf'] as const;
export const WORKOUT_TYPES = ['Gallop', 'Handily', 'Breezing', 'Work'] as const;
// «02 Furlongs Plus» es salir en la raya (12-Dic, 360_DATOS_231). El API 1 no la aceptaba y esos trabajos nunca subían; eAuction 2.0 sí.
export const DISTANCES = [
  '01 Furlongs', '02 Furlongs', '03 Furlongs', '04 Furlongs', '05 Furlongs',
  '06 Furlongs', '07 Furlongs', '08 Furlongs', '09 Furlongs', '10 Furlongs',
  'Gate A', 'Gate B', '02 Furlongs Plus',
] as const;
export const TRACK_CONDITIONS = ['fast', 'good', 'yielding', 'soft', 'heavy', 'frozen'] as const;
export const AUDIENCES = ['public', 'team', 'private'] as const;
export type Audience = (typeof AUDIENCES)[number];

// El caballo de ceros: la 2.3.1 lo usa como «sin caballo» (1.528 trabajos, 04 § 3).
export const ZERO_HORSE = '00000000-0000-0000-0000-000000000000';

export type WorkoutRecord = {
  id: string;
  // Tal como está en la base: vacío, el de ceros o un caballo.
  idHorse: string;
  // Hora local del teléfono, sin zona: «AAAA-MM-DDTHH:MM:SS».
  date: string | null;
  // El desfase con UTC de `date`, en minutos; null en los trabajos viejos y en los del API 1 (04 § 7.5).
  utcOffset: number | null;
  trainer: string;
  jockey: string;
  racecourse: string;
  surface: string;
  distance: string;
  workoutType: string;
  workoutTime: string;
  trackCondition: string | null;
  weatherData: unknown;
  media: unknown;
  customColor: string;
  isCalendar: number;
  comments: string;
  isVisibleComments: number;
  status: number;
  sessionId: string | null;
  actualDistanceFurlongs: number | null;
  registerDate: string | null;
  createdBy: string;
  updatedBy: string;
  version: number;
  updatedAt: string;
  // Quién lo hizo, para su comentario y su galería en la app (8-Dic). Sin correo. Solo lo traen las lecturas con contexto.
  createdByName?: string;
};

export type LapRow = { id: string; lap: string; time: string; total: string };
export type Lap = { lap: number; timeMs: number; totalMs: number; speedMph: number | null };
export type Marks = { isFavorite: number; isNew: number };

// Todo lo que decide sobre un trabajo para un usuario. `visible` lo calcula la base con la misma regla de /sync/changes
// (la ventana del § 3), para que las dos nunca discrepen.
export type WorkoutContext = {
  workout: WorkoutRecord;
  laps: LapRow[];
  marks: Marks | null;
  // Mi nivel en el caballo del trabajo; null sin acceso o sin caballo.
  accessType: string | null;
  horseless: boolean;
  visible: boolean;
};

export type CommentRecord = {
  id: string;
  idWorkout: string;
  idUser: string;
  comments: string;
  isVisibleComments: number;
  updatedAt: string;
  // Quién lo escribió, sin correo (maqueta de Trabajos 2.1, cuadro 7). Vacío si la cuenta ya no existe.
  firstName?: string;
  lastName?: string;
};

// Los campos que el teléfono puede escribir (4.2). Nunca `media`, `status`, `speed`, `createdBy`, `updatedBy` ni `registerDate`.
export const WORKOUT_FIELDS = [
  'date', 'utcOffset', 'trainer', 'jockey', 'racecourse', 'surface', 'distance', 'workoutType', 'trackCondition', 'weatherData',
  'customColor', 'isCalendar', 'comments', 'isVisibleComments', 'sessionId', 'actualDistanceFurlongs',
] as const;
export type WorkoutField = (typeof WORKOUT_FIELDS)[number];
export type WorkoutFields = Partial<Record<WorkoutField, unknown>>;

// Lo que el repositorio escribe al crear o editar: los campos, los lapsos en el formato de la 2.3.1 y `workoutTime`.
export type LapInsert = { id: string; lap: string; time: string; total: string };
// `fromHorse`: el caballo de antes, cuando el trabajo cambia de un caballo a otro (4.2b).
// `takeover`: un agendado de otro que ejecuta `idUser`: el trabajo pasa a ser suyo (04, 4.2c).
export type WorkoutWrite = {
  fields: WorkoutFields; idHorse?: string; fromHorse?: string; laps?: LapInsert[]; workoutTime?: string; takeover?: boolean;
};

// 4.2b: quien deja de ver un trabajo al pasarlo a otro caballo, con su cuenta activa.
export type LosingViewer = { idUser: string; firstName: string; lastName: string };

export type SyncKind = 'comment' | 'removed' | 'workout';
export type WorkoutChangeRow = {
  kind: SyncKind;
  id: string;
  at: string;
  atKey: string;
  // El trabajo de la fila (para `removed`, el de la baja).
  idWorkout: string;
  reason: 'workout' | 'comment' | null;
  // La baja de un comentario: su id.
  idComment?: string | null;
};

export type Cursor = { at: string; kind: string; id: string };

// Lo que el servicio necesita de la base. Lo cumplen el repositorio de MySQL y el doble en memoria.
export interface WorkoutsStore {
  context(idUser: string, idWorkout: string): Promise<WorkoutContext | null>;
  // Mi nivel en un caballo, o null; `exists` dice si el caballo está.
  horseAccess(idUser: string, idHorse: string): Promise<{ exists: boolean; accessType: string | null }>;
  // false si el id ya existe (otra petición ganó la carrera).
  createWorkout(idUser: string, idWorkout: string, write: WorkoutWrite): Promise<boolean>;
  // Solo si la versión sigue siendo `baseVersion`; false si alguien escribió antes.
  updateWorkout(idUser: string, idWorkout: string, baseVersion: number, write: WorkoutWrite): Promise<boolean>;
  setMarks(idUser: string, idWorkout: string, marks: { isFavorite?: boolean; isNew?: boolean }): Promise<void>;
  // 4.2b: los usuarios de `fromHorse` que hoy ven el trabajo y con `toHorse` ya no, con la cuenta activa.
  losingViewers(idWorkout: string, fromHorse: string, toHorse: string): Promise<LosingViewer[]>;
  // 4.6: igual que la foto del caballo, sobre `workout.media`.
  updateMedia(idUser: string, idWorkout: string, update: MediaUpdate): Promise<boolean>;
  findComment(idWorkout: string, idUser: string): Promise<CommentRecord | null>;
  putComment(idWorkout: string, idUser: string, id: string, comments: string, isVisibleComments: number): Promise<void>;
  deleteComment(idWorkout: string, idUser: string): Promise<boolean>;
  // null si ya no existía.
  deleteWorkout(idWorkout: string): Promise<Record<string, number> | null>;
  changes(idUser: string, after: Cursor | null, limit: number): Promise<WorkoutChangeRow[]>;
  contexts(idUser: string, idWorkouts: string[]): Promise<WorkoutContext[]>;
  comments(ids: string[]): Promise<CommentRecord[]>;
  // 4.2, el aviso: los datos del trabajo y de quien lo hizo, quiénes lo ven (sin él) y sus tokens de FCM.
  noticeSubject(idActor: string, idWorkout: string): Promise<NoticeSubject | null>;
  noticeRecipients(idActor: string, idWorkout: string): Promise<string[]>;
  // Un solo `idNotification` para todas las filas del aviso: va también en el push (08-AVISOS, § 4).
  saveNotices(idUsers: string[], idNotification: string, title: string, body: string, payload: string): Promise<void>;
  // Cada teléfono con los avisos sin leer de su usuario: el número rojo del ícono (08-AVISOS, § 4).
  pushTargets(idUsers: string[]): Promise<PushTarget[]>;
  // 4.7: el enlace por su huella; crearlo no duplica la misma huella.
  findShareLink(tokenHash: string): Promise<ShareLinkRow | null>;
  createShareLink(row: Omit<ShareLinkRow, 'registerDate'>): Promise<void>;
  sharer(idUser: string): Promise<{ firstName: string; lastName: string; status: number } | null>;
  publicHorse(idHorse: string): Promise<Record<string, unknown> | null>;
  // 4.7b: lo que recibí por enlaces que todavía existen (con su enlace); de un trabajo, o de todos.
  receivedRows(idUser: string, idWorkout?: string): Promise<ReceivedRow[]>;
  // Repetir es seguro: la clave es (persona, enlace).
  addReceived(idUser: string, link: ShareLinkRow): Promise<void>;
  // Cuántas filas quitó.
  removeReceived(idUser: string, idWorkout: string): Promise<number>;
  setReceivedFavorite(idUser: string, idWorkout: string, isFavorite: boolean): Promise<void>;
}

// 4.7b: una fila de `workout_received` con su enlace de `shareworkout`.
export type ReceivedRow = { link: ShareLinkRow; isFavorite: number; createdAt: string };

// 4.2, el aviso al crear o al ejecutar un agendado (API 1: fcm.service.js, droplet).
export type NoticeKind = 'scheduled' | 'executed';
export type PushTarget = { token: string; unread: number };
export type NoticeSubject = { idWorkout: string; date: string; utcOffset: number | null; idHorse: string; horseName: string | null; media: unknown; actorName: string };

// ¿Ya no es noticia? (Luis, 12-Dic; 360_DATOS_231, decisión 2.) Uno hecho hace más de 24 horas, o un agendado cuya hora ya pasó:
// lo que sube tarde, por días sin señal o al importar lo de la 2.3.1, se guarda sin avisar. La hora es la del trabajo con su
// desfase (04 § 7.5); sin él, la zona de la base (EST), como la ventana. Sin una fecha legible, avisa como siempre.
const NOTICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DB_UTC_OFFSET = -300;
export function isOldNews(kind: NoticeKind, subject: Pick<NoticeSubject, 'date' | 'utcOffset'>, nowMs: number): boolean {
  const wall = Date.parse(`${subject.date}Z`);
  if (Number.isNaN(wall)) return false;
  const age = nowMs - (wall - (subject.utcOffset ?? DB_UTC_OFFSET) * 60_000);
  return kind === 'scheduled' ? age >= 0 : age > NOTICE_MAX_AGE_MS;
}

// El título, el cuerpo y el `payload` del API 1, palabra por palabra: la 2.3.1 lee `typeElement`, `workoutId`, `idHorse` y
// `horseName` (main.dart:431-562). La fecha, M/D/YYYY como `toLocaleDateString()` en el droplet, pero de la hora del teléfono.
export function noticeContent(kind: NoticeKind, subject: NoticeSubject, idActor: string) {
  const [year, month, day] = subject.date.slice(0, 10).split('-').map(Number);
  const dateStr = `${month}/${day}/${year}`;
  const horseName = subject.horseName || 'Unassigned';
  const who = subject.actorName || 'Unknown User';
  const imageUrl = noticeImage(subject.media);
  if (kind === 'scheduled') {
    return {
      title: 'Workout Scheduled',
      body: horseName === 'Unassigned' ? `${who} scheduled a workout for ${dateStr}` : `${who} scheduled a workout for ${horseName} on ${dateStr}`,
      payload: {
        typeElement: 'schedule_workout', workoutId: subject.idWorkout, idHorse: subject.idHorse, horseName,
        scheduledDate: subject.date, scheduledBy: idActor, scheduledByName: who, ...(imageUrl ? { imageUrl } : {}),
      },
      imageUrl,
    };
  }
  return {
    title: 'Workout Completed',
    body: horseName === 'Unassigned' ? `${who} completed a workout on ${dateStr}` : `${who} completed a workout for ${horseName} on ${dateStr}`,
    payload: {
      typeElement: 'new_workout', workoutId: subject.idWorkout, idHorse: subject.idHorse, horseName,
      executedDate: subject.date, executedBy: idActor, executedByName: who, ...(imageUrl ? { imageUrl } : {}),
    },
    imageUrl,
  };
}

// La primera foto, y si no hay, el primer video, como el API 1; pero solo de los archivos públicos: el aviso llega también a
// quien no ve los privados ni los de equipo.
function noticeImage(media: unknown): string | null {
  const all = mediaList(media).filter((item) => audienceOf(item) === 'public');
  const first = all.find((item) => String(item.type ?? '').startsWith('image/')) ?? all.find((item) => String(item.type ?? '').startsWith('video/'));
  const filename = typeof first?.filename === 'string' ? first.filename : '';
  if (!filename) return null;
  return /^https?:\/\//.test(filename) ? filename : `https://${filename}`;
}

// 4.7: un enlace para mandar el trabajo a alguien sin cuenta.
export type ShareOptions = { photos: boolean; videos: boolean; audios: boolean; details: boolean };
export type ShareLinkRow = {
  id: string;
  idUser: string;
  idWorkout: string;
  tokenHash: string;
  sharePhoto: number;
  shareVideo: number;
  shareAudio: number;
  shareMoreI: number;
  registerDate: string;
};

// La vista pública (sin sesión) de un trabajo compartido. Básico, siempre: el caballo, la fecha, la distancia, el tiempo y los
// lapsos. «Más información», si se pidió: entrenador, jinete, tipo, hipódromo, pista y su estado (textos de la 2.3.1,
// `basicInformationDetail` y `moreInformationDetail`). Archivos: solo los públicos, de los tipos elegidos. Nunca los comentarios
// ni el clima, que la página del API 1 tampoco mostraba. Los archivos salen con la dirección que abre el navegador, solo de nuestro
// bucket (`mediaOrigin`).
export type PublicShare = ReturnType<typeof publicShareView>;
export function publicShareView(
  context: WorkoutContext,
  options: ShareOptions,
  horse: Record<string, unknown> | null,
  sharedBy: { firstName: string; lastName: string },
  mediaOrigin: string,
) {
  const w = context.workout;
  const wanted = { photo: options.photos, video: options.videos, audio: options.audios };
  const media = publicFiles(mediaList(w.media).filter((item) => audienceOf(item) === 'public'), mediaOrigin).filter((file) => wanted[file.kind]);
  return {
    workout: {
      id: w.id,
      date: w.date,
      distance: w.distance,
      actualDistanceFurlongs: w.actualDistanceFurlongs,
      workoutTime: w.workoutTime,
      ...(options.details
        ? { trainer: w.trainer, jockey: w.jockey, workoutType: w.workoutType, racecourse: w.racecourse, surface: w.surface, trackCondition: w.trackCondition }
        : {}),
    },
    laps: normalizeLaps(context.laps),
    horse,
    media,
    sharedBy,
    options,
  };
}

// 4.7b: los interruptores de un enlace, y la suma de varios (decisión 4 del 14-Dic).
export function linkOptions(link: ShareLinkRow): ShareOptions {
  return { photos: link.sharePhoto === 1, videos: link.shareVideo === 1, audios: link.shareAudio === 1, details: link.shareMoreI === 1 };
}
export function addOptions(a: ShareOptions, b: ShareOptions): ShareOptions {
  return { photos: a.photos || b.photos, videos: a.videos || b.videos, audios: a.audios || b.audios, details: a.details || b.details };
}

// 4.7b: un trabajo recibido, con la forma de 4.1 y solo lo que eligió quien compartió. Los archivos públicos de los tipos elegidos;
// «Más información», si se eligió; nunca comentarios, el comentario del creador ni el clima (regla 2 del 8-Dic).
export function receivedView(context: WorkoutContext, idUser: string, options: ShareOptions, isFavorite: boolean) {
  const view = workoutView({ ...context, marks: null }, idUser);
  const wanted = { photo: options.photos, video: options.videos, audio: options.audios };
  const media = view.workout.media.filter((item) => {
    if (item.audience !== 'public') return false;
    const kind = mediaKindOf(String(item.filename ?? '').split(',')[0]?.trim() ?? '', typeof item.type === 'string' ? item.type : '');
    return kind !== null && wanted[kind];
  });
  const details = options.details ? {} : { trainer: '', jockey: '', workoutType: '', racecourse: '', surface: '', trackCondition: '' };
  return {
    workout: { ...view.workout, ...details, media, comments: '', isVisibleComments: 0, weatherData: null },
    laps: view.laps,
    me: { isFavorite, isNew: false },
  };
}

export function isHorseless(idHorse: string | null | undefined): boolean {
  return !idHorse || idHorse === ZERO_HORSE;
}

// § 3: el Owner edita todos; el Trainer, los suyos; sin caballo, su creador.
export function canEditWorkout(context: WorkoutContext, idUser: string): boolean {
  if (context.horseless) return context.workout.createdBy === idUser;
  if (context.accessType === 'Owner') return true;
  return context.accessType === 'Trainer' && context.workout.createdBy === idUser;
}

// 4.2c, la regla del agendador (Luis, 12-Dic): un agendado lo puede cronometrar cualquiera que cronometre el caballo, aunque lo
// haya agendado otro. Es ejecutar: llegan los lapsos y deja de ser agendado. Sin caballo, solo su creador.
export function executesScheduled(context: WorkoutContext, idUser: string, input: { laps?: number[]; isCalendar?: unknown }): boolean {
  return !context.horseless && canCreateIn(context.accessType) && context.workout.createdBy !== idUser && input.laps !== undefined && input.isCalendar === 0;
}

export function blockedIn(context: WorkoutContext): boolean {
  return context.accessType !== null && isBlocked(context.accessType);
}

// Owner o Trainer de un caballo: los que pueden crear en él.
export function canCreateIn(accessType: string | null): boolean {
  return accessType === 'Owner' || accessType === 'Trainer';
}

// El reloj de la 2.3.1: «HH:MM:SS.CC» desde centésimas.
export function clock(hundredths: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const seconds = Math.floor(hundredths / 100);
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}.${pad(hundredths % 100)}`;
}

// Lee «HH:MM:SS.CC», «MM:SS.CC» o «SS.CC» a milisegundos. null si no es un reloj válido (los 6 negativos, 04 § 6.2).
export function parseClock(value: string | null | undefined): number | null {
  const match = /^(?:(\d{1,2}):)?(?:(\d{1,2}):)?(\d{1,2})(?:\.(\d{1,3}))?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const [, a, b, s, fraction] = match;
  const hours = b === undefined ? 0 : Number(a);
  const minutes = b === undefined ? Number(a ?? 0) : Number(b);
  const ms = fraction === undefined ? 0 : Math.round(Number(`0.${fraction}`) * 1000);
  return ((hours * 60 + minutes) * 60 + Number(s)) * 1000 + ms;
}

// La velocidad de `calculate_lap_speed_mph`, con sus redondeos en DECIMAL: millas = round(200 / 1609,34; 6) y
// horas = round(s / 3600; 6). Con 13,00 s da 34,416. Por debajo de 5 s, null: el teléfono muestra «—» (N8).
const LAP_MILES = 0.124275;
export function lapSpeedMph(timeMs: number): number | null {
  if (timeMs < 5000) return null;
  const seconds = Math.round(timeMs) / 1000;
  const hours = Math.round((seconds / 3600) * 1e6) / 1e6;
  if (hours <= 0) return null;
  return Math.round((LAP_MILES / hours) * 1000) / 1000;
}

// § 7.4: los lapsos se normalizan al leer, sin tocar la base. Número desde los dígitos, copias exactas una vez, orden por el
// acumulado, numeración 1, 2, 3… y el parcial como diferencia de acumulados.
export function normalizeLaps(rows: LapRow[]): Lap[] {
  const seen = new Set<string>();
  const parsed: { n: number; totalMs: number }[] = [];
  for (const row of rows) {
    const key = `${row.lap.replace(/\D/g, '')}|${row.time}|${row.total}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const totalMs = parseClock(row.total);
    if (totalMs === null) continue;
    parsed.push({ n: Number(row.lap.replace(/\D/g, '') || 0), totalMs });
  }
  parsed.sort((a, b) => a.totalMs - b.totalMs || a.n - b.n);
  return parsed.map((item, index) => {
    const timeMs = item.totalMs - (index === 0 ? 0 : parsed[index - 1]!.totalMs);
    return { lap: index + 1, timeMs, totalMs: item.totalMs, speedMph: lapSpeedMph(timeMs) };
  });
}

// Los acumulados del teléfono (segundos con centésimas) a las filas de la 2.3.1.
export function lapInserts(totals: number[], newId: () => string): { laps: LapInsert[]; workoutTime: string } {
  const hundredths = totals.map((total) => Math.round(total * 100));
  const laps = hundredths.map((total, index) => ({
    id: newId(),
    lap: String(index + 1).padStart(2, '0'),
    time: clock(total - (index === 0 ? 0 : hundredths[index - 1]!)),
    total: clock(total),
  }));
  return { laps, workoutTime: clock(hundredths[hundredths.length - 1] ?? 0) };
}

// ¿Los acumulados que manda el teléfono son los que ya están? (reintento, 4.2)
export function sameLaps(rows: LapRow[], totals: number[]): boolean {
  const stored = normalizeLaps(rows).map((lap) => Math.round(lap.totalMs / 10));
  const sent = totals.map((total) => Math.round(total * 100));
  return stored.length === sent.length && stored.every((value, index) => value === sent[index]);
}

type MediaItem = Record<string, unknown>;

function mediaList(media: unknown): MediaItem[] {
  let value = media;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value.filter((item): item is MediaItem => typeof item === 'object' && item !== null) : [];
}

// § 6.4: `moment` de un audio. `team` = durante; `additional` guardado a menos de 5 s de otro archivo del mismo trabajo =
// durante; el resto de `additional`, después. Fotos, videos y lo demás no llevan momento.
// Sin `audience`, o con uno que no conozco, el archivo es público (04, 4.1; N3).
function audienceOf(item: MediaItem): Audience {
  return (AUDIENCES as readonly unknown[]).includes(item.audience) ? (item.audience as Audience) : 'public';
}

function momentOf(item: MediaItem, all: MediaItem[]): 'during' | 'after' | null {
  if (typeof item.moment === 'string') return item.moment === 'during' || item.moment === 'after' ? item.moment : null;
  if (!String(item.type ?? '').startsWith('audio/')) return null;
  if (item.visibility === 'team') return 'during';
  if (item.visibility !== 'additional') return null;
  const at = Date.parse(String(item.uploadedAt ?? ''));
  if (Number.isNaN(at)) return 'after';
  const near = all.some((other) => other !== item && Math.abs(Date.parse(String(other.uploadedAt ?? '')) - at) < 5000);
  return near ? 'during' : 'after';
}

// Los archivos que me llegan (§ 3): un `private` solo si lo subí o soy Owner (sin caballo, el creador). Cada uno con su
// `audience` (si falta, `public`, N3) y su `moment`.
export function mediaView(context: WorkoutContext, idUser: string): MediaItem[] {
  const all = mediaList(context.workout.media);
  const seesPrivate = context.horseless ? context.workout.createdBy === idUser : context.accessType === 'Owner';
  return all
    .map((item): MediaItem => ({ ...item, audience: audienceOf(item), moment: momentOf(item, all) }))
    .filter((item) => item.audience !== 'private' || seesPrivate || item.uploadedBy === idUser);
}

// La forma de 4.1: el trabajo, sus lapsos y mis marcas.
export function workoutView(context: WorkoutContext, idUser: string) {
  const w = context.workout;
  const mine = w.createdBy === idUser;
  return {
    workout: {
      id: w.id,
      idHorse: context.horseless ? null : w.idHorse,
      date: w.date,
      utcOffset: w.utcOffset,
      trainer: w.trainer,
      jockey: w.jockey,
      racecourse: w.racecourse,
      surface: w.surface,
      distance: w.distance,
      workoutType: w.workoutType,
      workoutTime: w.workoutTime,
      trackCondition: w.trackCondition,
      weatherData: w.weatherData,
      media: mediaView(context, idUser),
      customColor: w.customColor,
      isCalendar: w.isCalendar,
      // El comentario del creador: si es privado, solo le llega a él (N2).
      comments: w.isVisibleComments === 1 || mine ? w.comments : '',
      isVisibleComments: w.isVisibleComments,
      sessionId: w.sessionId,
      actualDistanceFurlongs: w.actualDistanceFurlongs,
      registerDate: w.registerDate,
      createdBy: w.createdBy,
      createdByName: w.createdByName ?? '',
      updatedBy: w.updatedBy,
      version: w.version,
      updatedAt: w.updatedAt,
    },
    laps: normalizeLaps(context.laps),
    me: { isFavorite: context.marks?.isFavorite === 1, isNew: context.marks?.isNew === 1 },
  };
}

// Un comentario ajeno (4.4): si es privado y no es mío, llega vacío y el teléfono lo quita.
export function commentView(comment: CommentRecord, idUser: string) {
  const shown = comment.isVisibleComments === 1 || comment.idUser === idUser;
  return {
    id: comment.id,
    idWorkout: comment.idWorkout,
    idUser: comment.idUser,
    comments: shown ? comment.comments : '',
    isVisibleComments: comment.isVisibleComments,
    updatedAt: comment.updatedAt,
    firstName: comment.firstName ?? '',
    lastName: comment.lastName ?? '',
  };
}

// El mismo valor sin importar el orden de las claves: MySQL reordena las de un JSON al guardarlo (el clima).
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// ¿Lo que manda el teléfono es igual a lo guardado? Solo los campos que vinieron (reintento del alta, 4.2).
export function sameFields(workout: WorkoutRecord, fields: WorkoutFields): boolean {
  return WORKOUT_FIELDS.every((field) => fields[field] === undefined || stable(fields[field]) === stable((workout as Record<string, unknown>)[field]));
}
