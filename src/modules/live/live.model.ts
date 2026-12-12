// Los tipos, las reglas y las vistas de la transmisión en vivo (09-EN_VIVO). Sin base y sin HTTP: los usan el servicio, el
// repositorio y los dobles de las pruebas.
import { lapSpeedMph, type Lap } from '../workouts/workouts.model.js';

export const LIVE_PHASES = ['ready', 'running', 'stopped'] as const;
export type LivePhase = (typeof LIVE_PHASES)[number];
export const LIVE_END_REASONS = ['saved', 'stopped', 'discarded'] as const;
export type LiveEndReason = (typeof LIVE_END_REASONS)[number];

// Sin noticias del teléfono que transmite por este rato, se da por cerrada: el mismo plazo de «Retomar» en la app. No se escribe
// en la base: si el teléfono vuelve, sigue donde iba.
export const LIVE_TIMEOUT_SECONDS = 10 * 60;
// Quien mira pregunta cada 2 segundos; sin preguntar por este rato, ya no cuenta.
export const VIEWER_SECONDS = 15;
export const MAX_LIVE_FILES = 60;

// La foto completa que manda el teléfono: reemplaza a la anterior.
export type LiveSnapshot = {
  seq: number;
  phase: LivePhase;
  distance: string;
  surface: string;
  customColor: string;
  elapsedMs: number;
  // Los acumulados, en milisegundos.
  laps: number[];
  weatherData: unknown;
  comments: string;
  isVisibleComments: number;
};

export type LiveHorseInput = { idHorse: string; idScheduled: string | null };

export type LiveRecord = LiveSnapshot & {
  id: string;
  createdBy: string;
  createdByName: string;
  registerDate: string;
  endedAt: string | null;
  endReason: LiveEndReason | null;
  // Lo que pasó desde la última foto, medido por la base.
  signalAgeMs: number;
};

// Un caballo de la transmisión que el usuario puede ver.
export type LiveHorse = {
  idHorse: string;
  name: string;
  sire: string;
  dame: string;
  gender: string;
  color: string;
  media: unknown;
  idScheduled: string | null;
  idWorkout: string | null;
  // El trabajo ya está en la nube: se puede abrir.
  saved: boolean;
};

export type LiveFile = { key: string; type: string; uploadedAt: string };

// A quién avisar: sus caballos de esta transmisión, que es lo único que se le nombra.
export type LiveRecipient = { idUser: string; horses: { idHorse: string; name: string }[] };

export type SaveResult =
  // `applied` es falso si la foto era vieja o repetida.
  | { status: 'ok'; created: boolean; applied: boolean; seq: number; notify: LiveRecipient[]; audience: number; viewers: number }
  | { status: 'ended' }
  | { status: 'not_found' }
  | { status: 'no_audience' };

// Lo que el servicio necesita de la base. Lo cumplen el repositorio de MySQL y el doble en memoria.
export interface LiveStore {
  // Crea o actualiza, con la fila bloqueada. Al crear, si nadie más puede verla, no escribe y responde `no_audience`.
  save(idUser: string, idLive: string, snapshot: LiveSnapshot, horses: LiveHorseInput[]): Promise<SaveResult>;
  find(idLive: string): Promise<LiveRecord | null>;
  // Mi nivel en cada uno de estos caballos; el que no está en el mapa no existe o no es mío.
  levels(idUser: string, idHorses: string[]): Promise<Map<string, string>>;
  // Los caballos de cada transmisión que el usuario puede ver. `all`, para quien transmite: todos.
  horses(idUser: string, idLives: string[], all: boolean): Promise<Map<string, LiveHorse[]>>;
  // Las abiertas que creé o en las que veo algún caballo, la más nueva primero.
  open(idUser: string): Promise<LiveRecord[]>;
  files(idLive: string): Promise<LiveFile[]>;
  viewers(idLive: string): Promise<number>;
  seen(idLive: string, idUser: string): Promise<void>;
  // false si ya estaba cerrada y no había nada que cambiar.
  end(idLive: string, reason: LiveEndReason, workouts: { idHorse: string; idWorkout: string }[]): Promise<boolean>;
  // false si ya había llegado al tope. Repetir la misma clave no duplica.
  addFile(idLive: string, file: { key: string; type: string }): Promise<boolean>;
  findFile(idLive: string, key: string): Promise<LiveFile | null>;
  // Saca los archivos de la lista y devuelve sus claves.
  takeFiles(idLive: string): Promise<string[]>;
}

export type LiveStatus = 'live' | 'ended';

export function liveStatus(live: Pick<LiveRecord, 'endReason' | 'signalAgeMs'>): { status: LiveStatus; endReason: LiveEndReason | 'timeout' | null } {
  if (live.endReason) return { status: 'ended', endReason: live.endReason };
  if (live.signalAgeMs >= LIVE_TIMEOUT_SECONDS * 1000) return { status: 'ended', endReason: 'timeout' };
  return { status: 'live', endReason: null };
}

// Los lapsos con su parcial y su velocidad, igual que los de un trabajo guardado.
export function liveLaps(totalsMs: number[]): Lap[] {
  return totalsMs.map((totalMs, index) => {
    const timeMs = totalMs - (index === 0 ? 0 : totalsMs[index - 1]!);
    return { lap: index + 1, timeMs, totalMs, speedMph: lapSpeedMph(timeMs) };
  });
}

// La vista de una transmisión para un usuario. El reloj ya viene adelantado a esta respuesta: el de quien transmite más lo que
// pasó desde que llegó. El comentario privado solo lo ve quien lo escribió.
export function liveView(live: LiveRecord, horses: LiveHorse[], idUser: string) {
  const mine = live.createdBy === idUser;
  const { status, endReason } = liveStatus(live);
  const ticking = status === 'live' && live.phase === 'running';
  return {
    id: live.id,
    mine,
    createdBy: live.createdBy,
    createdByName: live.createdByName,
    registerDate: live.registerDate,
    status,
    endReason,
    endedAt: live.endedAt,
    seq: live.seq,
    phase: live.phase,
    distance: live.distance,
    surface: live.surface,
    customColor: live.customColor,
    elapsedMs: live.elapsedMs + (ticking ? live.signalAgeMs : 0),
    signalAgeMs: live.signalAgeMs,
    laps: liveLaps(live.laps),
    weatherData: live.weatherData,
    comments: mine || live.isVisibleComments === 1 ? live.comments : '',
    isVisibleComments: live.isVisibleComments,
    horses,
  };
}

// El aviso «en vivo», en inglés como los demás: la app arma el suyo a partir de `data`.
export function liveNotice(live: { id: string; phase: LivePhase }, recipient: LiveRecipient, actor: { idUser: string; name: string }) {
  const horseName = recipient.horses.map((horse) => horse.name).join(' + ');
  const who = actor.name || 'Unknown User';
  return {
    title: `${horseName}, live`,
    body: live.phase === 'ready' ? `${who} is about to start timing. Tap to watch.` : `${who} is timing now. Tap to watch.`,
    data: {
      typeElement: 'live',
      idLive: live.id,
      idHorse: recipient.horses[0]?.idHorse ?? '',
      horseName,
      phase: live.phase,
      startedBy: actor.idUser,
      startedByName: who,
    },
  };
}
