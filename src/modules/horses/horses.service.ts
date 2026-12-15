import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import { requireActiveUser } from '../../shared/activeUser.js';
import { MESSAGES } from '../../shared/messages.js';
import { mergeSorted, type ChangeSource, type SyncRow } from '../../shared/syncSources.js';
import type { AuthRepository } from '../auth/auth.repository.js';
import {
  HORSE_FIELDS,
  asGrantable,
  canEdit,
  horseWithAccess,
  isBlocked,
  lowerGrant,
  sameFields,
  shareOutcome,
  type AccessRecord,
  type ChangeRow,
  type Cursor,
  type GrantableAccess,
  type HorseFields,
  type HorseRecord,
  type HorsesStore,
  type HorseUser,
  type ShareLinkRecord,
} from './horses.model.js';
import type { ChangesQuery, MarksInput, PutHorseInput, SetAccessInput, ShareLinkInput } from './horses.schema.js';

const cursorSchema = z.object({ at: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/), kind: z.enum(['comment', 'horse', 'removed', 'workout']), id: z.string().max(36) }).strict();

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeCursor(value: string): Cursor {
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
    if (parsed.success) return parsed.data;
  } catch {
    // Cae al error de abajo.
  }
  throw new AppError('VALIDATION_FAILED', MESSAGES.INVALID_CURSOR, [{ path: 'cursor', message: MESSAGES.INVALID_CURSOR }]);
}

// La huella del código del enlace: lo único que se guarda (4.10).
export function shareTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

type Result<T> = { status: number; body: T };

// Un enlace listo para mostrar o aplicar: el caballo, el nivel que da y quién lo generó.
type ResolvedLink = { link: ShareLinkRecord; horse: HorseRecord; accessType: GrantableAccess };

// La página pública del enlace de un caballo (05-PAGINAS): lo que mostraba sin sesión la página de la 2.3.1.
export type PublicHorseShare = {
  horse: Pick<HorseRecord, 'name' | 'gender' | 'color' | 'dob' | 'sire' | 'dame' | 'media'>;
  accessType: GrantableAccess;
  sharedBy: { firstName: string; lastName: string };
  expiresAt: string | null;
  expired: boolean;
};

// 03-CABALLOS, sección 4. El servidor manda: el teléfono solo esconde botones.
export class HorsesService {
  constructor(
    private readonly users: AuthRepository,
    private readonly store: HorsesStore,
    private readonly publicBaseUrl: string,
    private readonly now: () => number = Date.now,
    // Las demás fuentes de /sync/changes (Trabajos, 04-TRABAJOS 4.1).
    private readonly sources: ChangeSource[] = [],
  ) {}

  // 4.2: crear o editar, idempotente, con `baseVersion`.
  async putHorse(idUser: string, idHorse: string, input: PutHorseInput): Promise<Result<unknown>> {
    await requireActiveUser(this.users, idUser);
    const { baseVersion, idAccess, ...rest } = input;
    const fields = pickFields(rest);

    // Dos vueltas como mucho: si otra petición crea el mismo caballo a la vez, la segunda lo encuentra.
    for (let attempt = 0; attempt < 2; attempt++) {
      const horse = await this.store.findHorse(idHorse);
      if (!horse) {
        if (baseVersion > 0) throw new AppError('HORSE_NOT_FOUND', MESSAGES.HORSE_NOT_FOUND);
        if (fields.name === undefined || fields.gender === undefined) {
          throw new AppError('VALIDATION_FAILED', MESSAGES.HORSE_NAME_GENDER_REQUIRED, [
            { path: fields.name === undefined ? 'name' : 'gender', message: MESSAGES.HORSE_NAME_GENDER_REQUIRED },
          ]);
        }
        if (await this.store.createHorse(idUser, idHorse, idAccess ?? randomUUID(), fields)) {
          return { status: 201, body: await this.view(idUser, idHorse) };
        }
        continue;
      }

      const access = await this.requireAccess(idUser, horse.id);
      if (isBlocked(access.accessType)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
      if (!canEdit(access.accessType)) throw new AppError('FORBIDDEN', MESSAGES.FORBIDDEN);

      // Reintento del alta: lo creé yo y lo que mando ya está guardado.
      if (baseVersion === 0 && horse.createdBy === idUser && sameFields(horse, fields)) {
        return { status: 200, body: horseWithAccess(horse, access) };
      }
      if (baseVersion !== horse.version) throw this.conflict(horse, access);
      if (Object.keys(fields).length === 0) return { status: 200, body: horseWithAccess(horse, access) };

      if (await this.store.updateHorse(idUser, idHorse, baseVersion, fields)) {
        return { status: 200, body: await this.view(idUser, idHorse) };
      }
      // Alguien escribió entre la lectura y el UPDATE.
      const latest = await this.store.findHorse(idHorse);
      if (!latest) throw new AppError('HORSE_NOT_FOUND', MESSAGES.HORSE_NOT_FOUND);
      throw this.conflict(latest, access);
    }
    // Las dos vueltas fallaron: el id del acceso ya era de otra fila.
    throw new AppError('VALIDATION_FAILED', 'The access id is already used.', [{ path: 'idAccess', message: 'Already used' }]);
  }

  // 4.3: favorito y «Nuevo». Lo mismo dos veces no escribe.
  async updateMarks(idUser: string, idHorse: string, marks: MarksInput) {
    await requireActiveUser(this.users, idUser);
    const access = await this.requireAccess(idUser, idHorse);
    if (isBlocked(access.accessType)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    const changes: MarksInput = {};
    if (marks.isFavorite !== undefined && marks.isFavorite !== (access.isFavorite === 1)) changes.isFavorite = marks.isFavorite;
    if (marks.isNew !== undefined && marks.isNew !== (access.isNew === 1)) changes.isNew = marks.isNew;
    if (Object.keys(changes).length > 0) await this.store.updateMarks(idUser, idHorse, changes);
    return this.view(idUser, idHorse);
  }

  // 4.4: quitar de mi lista. También el bloqueado; nunca el último Owner.
  async removeMine(idUser: string, idHorse: string) {
    await requireActiveUser(this.users, idUser);
    const result = await this.store.removeAccess(idUser, idHorse);
    if (result === 'lastOwner') throw new AppError('LAST_OWNER', MESSAGES.LAST_OWNER);
    return { removed: result === 'removed' };
  }

  // 4.5: lo que dice la hoja roja.
  async impact(idUser: string, idHorse: string) {
    await this.requireOwner(idUser, idHorse);
    return this.store.impact(idHorse);
  }

  // 4.6: borrar para todos.
  async deleteHorse(idUser: string, idHorse: string) {
    await requireActiveUser(this.users, idUser);
    // Si ya no existe, reintentar es seguro.
    if (!(await this.store.findHorse(idHorse))) return { deleted: false };
    await this.requireOwner(idUser, idHorse, false);
    const rows = await this.store.deleteHorse(idHorse);
    return rows ? { deleted: true, rows } : { deleted: false };
  }

  // 4.7: solo el Owner, sin correos.
  async listUsers(idUser: string, idHorse: string) {
    await this.requireOwner(idUser, idHorse);
    const users = await this.store.listUsers(idHorse);
    return { users: users.map((user) => userView(user, idUser)) };
  }

  // 4.8: cambiar el nivel de un usuario. También el propio; nunca deja el caballo sin Owner.
  async setAccess(idUser: string, idHorse: string, target: string, input: SetAccessInput) {
    await this.requireOwner(idUser, idHorse);
    const result = await this.store.setAccessType(target, idHorse, input.accessType);
    if (result === 'absent') throw new AppError('ACCESS_NOT_FOUND', MESSAGES.ACCESS_NOT_FOUND);
    if (result === 'lastOwner') throw new AppError('LAST_OWNER', MESSAGES.LAST_OWNER);
    const user = (await this.store.listUsers(idHorse)).find((candidate) => candidate.idUser === target);
    // Una cuenta desactivada no sale en la lista, pero el cambio quedó hecho.
    return user ? userView(user, idUser) : { idUser: target, accessType: input.accessType, isYou: target === idUser };
  }

  // 4.9: quitar a un usuario.
  async removeUser(idUser: string, idHorse: string, target: string) {
    await this.requireOwner(idUser, idHorse);
    const result = await this.store.removeAccess(target, idHorse);
    if (result === 'lastOwner') throw new AppError('LAST_OWNER', MESSAGES.LAST_OWNER);
    return { removed: result === 'removed' };
  }

  // 4.10: el código viaja solo en esta respuesta; en la base queda su huella.
  async createShareLink(idUser: string, idHorse: string, input: ShareLinkInput) {
    const horse = await this.requireOwner(idUser, idHorse);
    const token = randomBytes(16).toString('base64url');
    const { expiresAt } = await this.store.createShareLink(idUser, idHorse, input.accessType, shareTokenHash(token));
    return {
      url: `${this.publicBaseUrl}/h/${token}`,
      accessType: input.accessType,
      expiresAt,
      horse: { id: horse.id, name: horse.name },
    };
  }

  // 4.11 y 4.12, GET: lo que la app muestra antes de «Aceptar». No cambia nada.
  async previewShareLink(idUser: string, token: string) {
    return this.preview(idUser, await this.resolveLink(await this.store.findShareLink(shareTokenHash(token)), false));
  }

  // 05-PAGINAS: lo que ve sin sesión quien abre el enlace en el navegador (`/h/:token`). Solo los enlaces nuevos: el viejo lo sirve
  // el API 1. Sin trabajos, usuarios ni niveles de nadie; nunca cambia nada. SHARE_LINK_NOT_FOUND si ya no sirve.
  async publicShareLink(token: string): Promise<PublicHorseShare> {
    const { link, horse, accessType } = await this.resolveLink(await this.store.findShareLink(shareTokenHash(token)), false);
    const sharedBy = await this.users.findUserById(link.idUser);
    return {
      horse: { name: horse.name, gender: horse.gender, color: horse.color, dob: horse.dob, sire: horse.sire, dame: horse.dame, media: horse.media },
      accessType,
      sharedBy: { firstName: sharedBy?.firstName ?? '', lastName: sharedBy?.lastName ?? '' },
      expiresAt: link.expiresAt,
      expired: link.expired,
    };
  }

  async previewLegacyLink(idUser: string, ref: string) {
    return this.preview(idUser, await this.resolveLink(await this.store.findLegacyShareLink(ref), true));
  }

  // 4.11 y 4.12, POST: aplica.
  async acceptShareLink(idUser: string, token: string) {
    return this.accept(idUser, await this.resolveLink(await this.store.findShareLink(shareTokenHash(token)), false));
  }

  async acceptLegacyLink(idUser: string, ref: string) {
    return this.accept(idUser, await this.resolveLink(await this.store.findLegacyShareLink(ref), true));
  }

  // 4.1: los cambios desde el cursor, en una sola lista ordenada. Cada fuente da hasta `limit + 1` filas después del cursor;
  // se mezclan por (hora, tipo, id) y se corta la página. Lo que una fuente dio y no entró vuelve en la página siguiente.
  async changes(idUser: string, query: ChangesQuery) {
    await requireActiveUser(this.users, idUser);
    const after = query.cursor ? decodeCursor(query.cursor) : null;
    const horseRows = await this.store.changes(idUser, after, query.limit + 1);
    const extraRows = await Promise.all(this.sources.map((source) => source.rows(idUser, after, query.limit + 1)));
    const merged = mergeSorted<SyncRow>([horseRows, ...extraRows]);
    const hasMore = merged.length > query.limit;
    const pageRows = merged.slice(0, query.limit);
    const horseSet = new Set<SyncRow>(horseRows);
    const page = pageRows.filter((row): row is ChangeRow => horseSet.has(row));
    const rendered = new Map<SyncRow, Record<string, unknown> | null>();
    for (const [index, source] of this.sources.entries()) {
      const mine = new Set<SyncRow>(extraRows[index]);
      const rows = pageRows.filter((row) => mine.has(row));
      if (rows.length > 0) for (const [row, item] of await source.render(idUser, rows)) rendered.set(row, item);
    }

    const ids = [...new Set(page.filter((row) => row.kind === 'horse').map((row) => row.idHorse))];
    const { horses, access } = await this.store.horsesFor(idUser, ids);
    const horseById = new Map(horses.map((horse) => [horse.id, horse]));
    const accessByHorse = new Map(access.map((item) => [item.idHorse, item]));

    const changes = [];
    for (const any of pageRows) {
      if (!horseSet.has(any)) {
        const item = rendered.get(any);
        if (item) changes.push(item);
        continue;
      }
      const row = any as ChangeRow;
      if (row.kind === 'removed') {
        changes.push({ kind: row.kind, id: row.id, at: row.at, idHorse: row.idHorse, reason: row.reason });
        continue;
      }
      const horse = horseById.get(row.idHorse);
      const mine = accessByHorse.get(row.idHorse);
      // Se borró entre las dos consultas: su baja llega en la página siguiente.
      if (!horse || !mine) continue;
      changes.push({ kind: row.kind, id: row.id, at: row.at, ...horseWithAccess(horse, mine) });
    }

    const last = pageRows[pageRows.length - 1];
    return {
      changes,
      nextCursor: last ? encodeCursor({ at: last.atKey, kind: last.kind, id: last.id }) : (query.cursor ?? null),
      hasMore,
      serverTime: new Date(this.now()).toISOString(),
    };
  }

  private async preview(idUser: string, { link, horse, accessType }: ResolvedLink) {
    const mine = await this.store.findAccess(idUser, horse.id);
    const sharedBy = await this.users.findUserById(link.idUser);
    const outcome = link.expired ? 'expired' : link.idUser === idUser ? 'same' : shareOutcome(mine?.accessType ?? null, accessType);
    return {
      horse: {
        id: horse.id,
        name: horse.name,
        gender: horse.gender,
        color: horse.color,
        dob: horse.dob,
        sire: horse.sire,
        dame: horse.dame,
        media: horse.media,
      },
      accessType,
      sharedBy: { firstName: sharedBy?.firstName ?? '', lastName: sharedBy?.lastName ?? '' },
      expiresAt: link.expiresAt,
      expired: link.expired,
      myAccess: mine?.accessType ?? null,
      outcome,
    };
  }

  private async accept(idUser: string, { link, horse, accessType }: ResolvedLink) {
    if (link.expired) throw new AppError('SHARE_LINK_EXPIRED', MESSAGES.SHARE_LINK_EXPIRED);
    // Quien acepta su propio enlace no cambia nada.
    const outcome = link.idUser === idUser ? 'same' : await this.store.acceptShare(link, idUser, accessType);
    if (outcome === 'blocked') throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    const mine = await this.store.findAccess(idUser, horse.id);
    if (!mine) throw new AppError('HORSE_NOT_FOUND', MESSAGES.HORSE_NOT_FOUND);
    return { outcome, ...horseWithAccess(horse, mine) };
  }

  // El enlace vale si existe, su caballo existe y quien lo generó sigue pudiendo darlo: el nuevo, si sigue siendo Owner; el
  // viejo, si es Owner o Trainer, y nunca da más que su nivel de hoy (4.12).
  private async resolveLink(link: ShareLinkRecord | null, legacy: boolean): Promise<ResolvedLink> {
    const notFound = () => new AppError('SHARE_LINK_NOT_FOUND', MESSAGES.SHARE_LINK_NOT_FOUND);
    if (!link) throw notFound();
    const offered = asGrantable(link.accessType);
    const horse = await this.store.findHorse(link.idHorse);
    const creator = await this.store.findAccess(link.idUser, link.idHorse);
    if (!offered || !horse || !creator) throw notFound();
    if (!legacy) {
      if (creator.accessType !== 'Owner') throw notFound();
      return { link, horse, accessType: offered };
    }
    const creatorLevel = asGrantable(creator.accessType);
    if (creatorLevel !== 'Owner' && creatorLevel !== 'Trainer') throw notFound();
    return { link, horse, accessType: lowerGrant(offered, creatorLevel) };
  }

  // Cada ruta con caballo: la cuenta activa y mi acceso. Sin acceso es «no existe», para no revelar caballos ajenos.
  private async requireAccess(idUser: string, idHorse: string): Promise<AccessRecord> {
    const access = await this.store.findAccess(idUser, idHorse);
    if (!access) throw new AppError('HORSE_NOT_FOUND', MESSAGES.HORSE_NOT_FOUND);
    return access;
  }

  private async requireOwner(idUser: string, idHorse: string, checkUser = true): Promise<HorseRecord> {
    if (checkUser) await requireActiveUser(this.users, idUser);
    const horse = await this.store.findHorse(idHorse);
    if (!horse) throw new AppError('HORSE_NOT_FOUND', MESSAGES.HORSE_NOT_FOUND);
    const access = await this.requireAccess(idUser, idHorse);
    if (isBlocked(access.accessType)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    if (access.accessType !== 'Owner') throw new AppError('FORBIDDEN', MESSAGES.FORBIDDEN);
    return horse;
  }

  private async view(idUser: string, idHorse: string) {
    const horse = await this.store.findHorse(idHorse);
    const access = await this.store.findAccess(idUser, idHorse);
    if (!horse || !access) throw new AppError('HORSE_NOT_FOUND', MESSAGES.HORSE_NOT_FOUND);
    return horseWithAccess(horse, access);
  }

  private conflict(horse: HorseRecord, access: AccessRecord): AppError {
    return new AppError('VERSION_CONFLICT', MESSAGES.VERSION_CONFLICT, horseWithAccess(horse, access));
  }
}

function pickFields(input: Omit<PutHorseInput, 'baseVersion' | 'idAccess'>): HorseFields {
  const fields: Record<string, unknown> = {};
  for (const field of HORSE_FIELDS) if (input[field] !== undefined) fields[field] = input[field];
  return fields as HorseFields;
}

function userView(user: HorseUser, idUser: string) {
  return { ...user, isYou: user.idUser === idUser };
}
