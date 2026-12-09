// Los tipos, los niveles y las vistas del tramo de Caballos (03-CABALLOS, secciones 3 y 4.1). Sin base y sin HTTP: los usan el
// servicio, el repositorio y los dobles de las pruebas.

export const GENDERS = ['unassigned', 'stallion', 'mare', 'gelding', 'colt', 'filly'] as const;
export type Gender = (typeof GENDERS)[number];

// Los niveles que se pueden dar. `Suspended` existe en la base (2 filas) y se trata como `Blocked`.
export const GRANTABLE = ['Owner', 'Trainer', 'Guest'] as const;
export type GrantableAccess = (typeof GRANTABLE)[number];
export const ASSIGNABLE = ['Owner', 'Trainer', 'Guest', 'Blocked'] as const;
export type AssignableAccess = (typeof ASSIGNABLE)[number];

export type HorseRecord = {
  id: string;
  name: string;
  registrationNumber: string | null;
  gender: string;
  color: string;
  breed: string | null;
  sire: string;
  dame: string;
  dob: string | null;
  weight: number | null;
  height: number | null;
  media: unknown;
  status: number;
  registerDate: string | null;
  createdBy: string;
  updatedBy: string;
  version: number;
  updatedAt: string;
};

export type AccessRecord = {
  id: string;
  idUser: string;
  idHorse: string;
  accessType: string;
  isNew: number;
  isFavorite: number;
  // Ya resueltas con COALESCE(…, registerDate): las filas que cree el API actual pueden no traerlas.
  firstAccessAt: string | null;
  accessChangedAt: string | null;
  createdBy: string;
  version: number;
  updatedAt: string;
};

// Los campos que el teléfono puede escribir (4.2). Nunca `media`, `status`, `createdBy`, `updatedBy` ni `registerDate`.
export const HORSE_FIELDS = ['name', 'registrationNumber', 'gender', 'color', 'breed', 'sire', 'dame', 'dob', 'weight', 'height'] as const;
export type HorseField = (typeof HORSE_FIELDS)[number];
export type HorseFields = Partial<{
  name: string;
  registrationNumber: string;
  gender: Gender;
  color: string;
  breed: string;
  sire: string;
  dame: string;
  dob: string | null;
  weight: number | null;
  height: number | null;
}>;

export type HorseUser = {
  idUser: string;
  firstName: string;
  lastName: string;
  profileMedia: unknown;
  accessType: string;
  firstAccessAt: string | null;
  accessChangedAt: string | null;
};

export type ShareLinkRecord = {
  id: string;
  // Quien lo generó.
  idUser: string;
  idHorse: string;
  accessType: string;
  expiresAt: string | null;
  expired: boolean;
};

// Un renglón de /sync/changes antes de hidratarlo. `atKey` es la hora tal como la guarda la base: va en el cursor, para
// compararla sin pasar por zonas horarias.
export type ChangeRow = {
  kind: 'horse' | 'removed';
  id: string;
  at: string;
  atKey: string;
  idHorse: string;
  reason: 'access' | 'horse' | null;
};

export type Cursor = { at: string; kind: string; id: string };

export type ShareOutcome = 'new' | 'upgrade' | 'same' | 'blocked';
export type RemoveResult = 'removed' | 'absent' | 'lastOwner';
export type SetAccessResult = 'changed' | 'same' | 'absent' | 'lastOwner';

// Lo que el servicio necesita de la base. Lo cumplen el repositorio de MySQL y el doble en memoria.
// Recibe la lista actual tal como está en la base; devuelve la nueva, o null para no escribir.
export type MediaUpdate = (current: unknown) => unknown[] | null;

export interface HorsesStore {
  findHorse(idHorse: string): Promise<HorseRecord | null>;
  findAccess(idUser: string, idHorse: string): Promise<AccessRecord | null>;
  // false si el id del caballo o del acceso ya existe (otra petición ganó la carrera).
  createHorse(idUser: string, idHorse: string, idAccess: string, fields: HorseFields): Promise<boolean>;
  // Solo si la versión sigue siendo `baseVersion`; false si alguien escribió antes.
  updateHorse(idUser: string, idHorse: string, baseVersion: number, fields: HorseFields): Promise<boolean>;
  updateMarks(idUser: string, idHorse: string, marks: { isFavorite?: boolean; isNew?: boolean }): Promise<void>;
  // La foto (360 de archivos): lee `media` bloqueada para escritura, la pasa por `update` y, si devuelve una lista, la guarda y sube
  // la versión. false si el caballo no está o `update` no cambió nada.
  updateMedia(idUser: string, idHorse: string, update: MediaUpdate): Promise<boolean>;
  // Quita un acceso, con su lista de trabajos y su baja, en una transacción. Nunca quita al último Owner.
  removeAccess(idUser: string, idHorse: string): Promise<RemoveResult>;
  setAccessType(idUser: string, idHorse: string, accessType: AssignableAccess): Promise<SetAccessResult>;
  impact(idHorse: string): Promise<{ users: number; workouts: number }>;
  // null si ya no existe.
  deleteHorse(idHorse: string): Promise<Record<string, number> | null>;
  listUsers(idHorse: string): Promise<HorseUser[]>;
  createShareLink(idUser: string, idHorse: string, accessType: GrantableAccess, tokenHash: string): Promise<{ expiresAt: string }>;
  findShareLink(tokenHash: string): Promise<ShareLinkRecord | null>;
  findLegacyShareLink(ref: string): Promise<ShareLinkRecord | null>;
  // Aplica el enlace en una transacción, decidiendo con el acceso bloqueado para escritura.
  acceptShare(link: ShareLinkRecord, idUser: string, accessType: GrantableAccess): Promise<ShareOutcome>;
  changes(idUser: string, after: Cursor | null, limit: number): Promise<ChangeRow[]>;
  horsesFor(idUser: string, idHorses: string[]): Promise<{ horses: HorseRecord[]; access: AccessRecord[] }>;
}

// Owner 4, Trainer 3, Guest 2, bloqueado 1. Un valor desconocido (no hay ninguno en la base, 8-Dic) vale como Guest: ve, pero
// no edita.
export function isBlocked(accessType: string): boolean {
  return accessType === 'Blocked' || accessType === 'Suspended';
}
export function levelOf(accessType: string): number {
  if (isBlocked(accessType)) return 1;
  if (accessType === 'Owner') return 4;
  if (accessType === 'Trainer') return 3;
  return 2;
}
export function canEdit(accessType: string): boolean {
  return accessType === 'Owner' || accessType === 'Trainer';
}

// Qué pasaría al aceptar un enlace de nivel `offered` (4.11): nunca baja un nivel ni desbloquea.
export function shareOutcome(current: string | null, offered: GrantableAccess): ShareOutcome {
  if (current === null) return 'new';
  if (isBlocked(current)) return 'blocked';
  return levelOf(offered) > levelOf(current) ? 'upgrade' : 'same';
}

// El menor de dos niveles que se pueden dar (enlaces viejos, 4.12).
export function lowerGrant(a: GrantableAccess, b: GrantableAccess): GrantableAccess {
  return levelOf(a) <= levelOf(b) ? a : b;
}
export function asGrantable(accessType: string): GrantableAccess | null {
  return (GRANTABLE as readonly string[]).includes(accessType) ? (accessType as GrantableAccess) : null;
}

// La forma de 4.1. El bloqueado solo recibe lo de la tarjeta «Bloqueado desde».
export function horseView(horse: HorseRecord, access: AccessRecord) {
  if (isBlocked(access.accessType)) return { id: horse.id, name: horse.name, media: horse.media };
  const { id, name, registrationNumber, gender, color, breed, sire, dame, dob, weight, height, media, status, registerDate } = horse;
  return {
    id,
    name,
    registrationNumber,
    gender,
    color,
    breed,
    sire,
    dame,
    dob,
    weight,
    height,
    media,
    status,
    registerDate,
    createdBy: horse.createdBy,
    updatedBy: horse.updatedBy,
    version: horse.version,
    updatedAt: horse.updatedAt,
  };
}

export function accessView(access: AccessRecord) {
  return {
    id: access.id,
    accessType: access.accessType,
    isNew: access.isNew === 1,
    isFavorite: access.isFavorite === 1,
    firstAccessAt: access.firstAccessAt,
    accessChangedAt: access.accessChangedAt,
    version: access.version,
    updatedAt: access.updatedAt,
  };
}

export function horseWithAccess(horse: HorseRecord, access: AccessRecord) {
  return { horse: horseView(horse, access), access: accessView(access) };
}

// ¿Lo que manda el teléfono es igual a lo guardado? Solo los campos que vinieron (reintento del alta, 4.2).
export function sameFields(horse: HorseRecord, fields: HorseFields): boolean {
  return HORSE_FIELDS.every((field) => fields[field] === undefined || fields[field] === horse[field]);
}

// Orden de la lista de usuarios (4.7): Owner, Trainer, Guest, bloqueado; después el nombre.
export function compareUsers(a: HorseUser, b: HorseUser): number {
  return (
    levelOf(b.accessType) - levelOf(a.accessType) ||
    a.firstName.localeCompare(b.firstName) ||
    a.lastName.localeCompare(b.lastName) ||
    a.idUser.localeCompare(b.idUser)
  );
}
