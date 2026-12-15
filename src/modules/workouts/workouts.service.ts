import { createHmac, randomUUID } from 'node:crypto';
import { AppError } from '../../core/errors.js';
import { requireActiveUser } from '../../shared/activeUser.js';
import { MESSAGES } from '../../shared/messages.js';
import type { ChangeSource, SyncCursor, SyncRow } from '../../shared/syncSources.js';
import type { AuthRepository } from '../auth/auth.repository.js';
import { isBlocked } from '../horses/horses.model.js';
import { shareTokenHash } from '../horses/horses.service.js';
import {
  WORKOUT_FIELDS,
  addOptions,
  blockedIn,
  canCreateIn,
  canEditWorkout,
  commentView,
  executesScheduled,
  isHorseless,
  lapInserts,
  linkOptions,
  publicShareView,
  receivedView,
  sameFields,
  sameLaps,
  workoutView,
  type ReceivedRow,
  type ShareLinkRow,
  type WorkoutChangeRow,
  type WorkoutContext,
  type ShareOptions,
  type WorkoutFields,
  type WorkoutsStore,
  type WorkoutWrite,
} from './workouts.model.js';
import type { WorkoutNoticeSink } from './workouts.notices.js';
import type { CommentInput, PutWorkoutInput, WorkoutMarksInput } from './workouts.schema.js';

export type WorkoutsOptions = {
  // El aviso al crear (4.2). Sin él, no se avisa (las pruebas que no lo miran).
  notices?: WorkoutNoticeSink;
  // La llave del código de los enlaces (4.7) y la raíz pública donde se abren.
  shareSecret?: string;
  publicBaseUrl?: string;
  // El bucket de donde salen los archivos del enlace.
  mediaOrigin?: string;
  newId?: () => string;
};

type Result<T> = { status: number; body: T };

// 04-TRABAJOS, sección 4. El servidor manda: el teléfono solo esconde botones.
export class WorkoutsService implements ChangeSource {
  constructor(
    private readonly users: AuthRepository,
    private readonly store: WorkoutsStore,
    private readonly options: WorkoutsOptions = {},
  ) {}

  private newId(): string {
    return (this.options.newId ?? randomUUID)();
  }

  // 4.2: crear o editar, idempotente, con `baseVersion`. Los lapsos, una sola vez. El caballo se asigna o se cambia por otro
  // (4.2b), nunca se quita.
  async putWorkout(idUser: string, idWorkout: string, input: PutWorkoutInput): Promise<Result<unknown>> {
    const first = await this.start(idUser, idWorkout);
    const { baseVersion, idHorse, laps, ...rest } = input;
    const fields = pickFields(rest);

    // Dos vueltas como mucho: si otra petición crea el mismo trabajo a la vez, la segunda lo encuentra.
    for (let attempt = 0; attempt < 2; attempt++) {
      const context = attempt === 0 ? first : await this.store.context(idUser, idWorkout);
      if (!context) {
        if (baseVersion > 0) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
        if (fields.date === undefined) {
          throw new AppError('VALIDATION_FAILED', MESSAGES.WORKOUT_DATE_REQUIRED, [{ path: 'date', message: MESSAGES.WORKOUT_DATE_REQUIRED }]);
        }
        const write: WorkoutWrite = { fields, idHorse: '' };
        if (idHorse && !isHorseless(idHorse)) {
          await this.requireCreateIn(idUser, idHorse, 'PARENT_NOT_FOUND');
          write.idHorse = idHorse;
        }
        if (laps) Object.assign(write, lapInserts(laps, () => this.newId()));
        if (await this.store.createWorkout(idUser, idWorkout, write)) {
          // El aviso del API 1 (líneas 863-889): agendado, o ejecutado con sus lapsos.
          if (fields.isCalendar === 1) this.options.notices?.created(idUser, idWorkout, 'scheduled');
          else if (laps && laps.length > 0) this.options.notices?.created(idUser, idWorkout, 'executed');
          return { status: 201, body: await this.view(idUser, idWorkout) };
        }
        continue;
      }

      const workout = context.workout;
      // 4.2c: ejecutar un agendado de otro. Si ya lo ejecutó alguien, 409 con la copia, también para quien no lo edita: el teléfono
      // guarda sus lapsos en un trabajo nuevo y no pierde nada.
      const executes = context.visible && executesScheduled(context, idUser, input);
      if (executes && context.laps.length > 0) throw this.conflict(context, idUser);
      const takeover = executes && workout.isCalendar === 1;
      if (!takeover) this.requireEditor(context, idUser);
      if (!takeover && (fields.comments !== undefined || fields.isVisibleComments !== undefined) && workout.createdBy !== idUser) {
        throw new AppError('VALIDATION_FAILED', MESSAGES.CREATOR_COMMENT_ONLY, [{ path: 'comments', message: MESSAGES.CREATOR_COMMENT_ONLY }]);
      }
      const currentHorse = context.horseless ? '' : workout.idHorse;
      const targetHorse = idHorse === undefined ? currentHorse : isHorseless(idHorse) ? '' : (idHorse ?? '');
      const lapsSame = laps === undefined || (context.laps.length > 0 && sameLaps(context.laps, laps));

      // Reintento del alta, o de ejecutar un agendado: lo hice yo y lo que mando ya está guardado. Sin lo segundo, una respuesta
      // perdida daba un 409 y el teléfono creaba otro trabajo con los mismos lapsos (12-Dic).
      if ((baseVersion === 0 || laps !== undefined) && workout.createdBy === idUser && sameFields(workout, fields) && lapsSame && targetHorse === currentHorse) {
        return { status: 200, body: workoutView(context, idUser) };
      }
      if (baseVersion !== workout.version) throw this.conflict(context, idUser);

      const write: WorkoutWrite = takeover ? { fields, takeover } : { fields };
      if (targetHorse !== currentHorse) {
        // Dejarlo sin caballo no se permite (doc 01, 9-Dic): solo asignar o pasar a otro.
        if (targetHorse === '') throw new AppError('HORSE_LOCKED', MESSAGES.HORSE_LOCKED);
        await this.requireCreateIn(idUser, targetHorse, 'HORSE_NOT_FOUND');
        write.idHorse = targetHorse;
        if (!context.horseless) write.fromHorse = currentHorse;
      }
      if (laps !== undefined && !lapsSame) {
        if (context.laps.length > 0) throw new AppError('LAPS_LOCKED', MESSAGES.LAPS_LOCKED);
        Object.assign(write, lapInserts(laps, () => this.newId()));
      }
      if (Object.keys(fields).length === 0 && write.idHorse === undefined && write.laps === undefined) {
        return { status: 200, body: workoutView(context, idUser) };
      }
      if (await this.store.updateWorkout(idUser, idWorkout, baseVersion, write)) {
        // Ejecutar un agendado avisa una vez, al recibir sus lapsos (API 1, línea 1104). El API 1 avisaba en cada PUT con lapsos.
        if (write.laps !== undefined && (fields.isCalendar ?? workout.isCalendar) === 0) this.options.notices?.created(idUser, idWorkout, 'executed');
        return { status: 200, body: await this.view(idUser, idWorkout) };
      }
      // Alguien escribió entre la lectura y el UPDATE.
      const latest = await this.store.context(idUser, idWorkout);
      if (!latest || !latest.visible) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
      throw this.conflict(latest, idUser);
    }
    // Las dos vueltas fallaron: el id de un lapso ya era de otra fila.
    throw new AppError('INTERNAL_ERROR', 'The workout could not be saved.');
  }

  // 4.2b, antes de confirmar: quién deja de verlo si pasa a `idHorse`. Con el mismo permiso que la escritura; no escribe. Los nombres
  // solo van al Owner del caballo de hoy, el único que ve su lista de usuarios (03, 4.7); a los demás, cuántos son.
  async horseChange(idUser: string, idWorkout: string, idHorse: string) {
    const context = await this.start(idUser, idWorkout);
    if (!context) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
    this.requireEditor(context, idUser);
    await this.requireCreateIn(idUser, idHorse, 'HORSE_NOT_FOUND');
    const owner = !context.horseless && context.accessType === 'Owner';
    const losing = context.horseless || context.workout.idHorse === idHorse ? [] : await this.store.losingViewers(idWorkout, context.workout.idHorse, idHorse);
    return { losing: { count: losing.length, users: owner ? losing : null } };
  }

  // 4.3: favorito y «Nuevo». Lo mismo dos veces no escribe.
  async setMarks(idUser: string, idWorkout: string, marks: WorkoutMarksInput) {
    const found = await this.start(idUser, idWorkout);
    // 4.7b: el favorito de un trabajo recibido vive en `workout_received`. «Nuevo» no aplica a lo recibido.
    if (found && !found.visible && !blockedIn(found)) {
      const [received] = await this.receivedItems(idUser, idWorkout);
      if (received) {
        if (marks.isFavorite !== undefined) await this.store.setReceivedFavorite(idUser, idWorkout, marks.isFavorite);
        return { ...received, me: { isFavorite: marks.isFavorite ?? received.me.isFavorite, isNew: false } };
      }
    }
    const context = visibleOr404(found);
    if (blockedIn(context)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    const changes: WorkoutMarksInput = {};
    if (marks.isFavorite !== undefined && marks.isFavorite !== (context.marks?.isFavorite === 1)) changes.isFavorite = marks.isFavorite;
    if (marks.isNew !== undefined && marks.isNew !== (context.marks?.isNew === 1)) changes.isNew = marks.isNew;
    if (Object.keys(changes).length > 0 || context.marks === null) await this.store.setMarks(idUser, idWorkout, { ...marks });
    // Las marcas no tocan el trabajo: la respuesta sale de lo ya leído, sin otra ida a la base.
    const isFavorite = marks.isFavorite ?? context.marks?.isFavorite === 1;
    const isNew = marks.isNew ?? context.marks?.isNew === 1;
    return workoutView({ ...context, marks: { isFavorite: isFavorite ? 1 : 0, isNew: isNew ? 1 : 0 } }, idUser);
  }

  // 4.4: mi comentario en un trabajo que no creé. El creador escribe el suyo con 4.2.
  async putComment(idUser: string, idWorkout: string, input: CommentInput) {
    const context = this.requireCommenter(await this.start(idUser, idWorkout), idUser);
    await this.store.putComment(context.workout.id, idUser, input.id, input.comments, input.isVisibleComments);
    const saved = await this.store.findComment(idWorkout, idUser);
    if (!saved) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
    return commentView(saved, idUser);
  }

  async deleteComment(idUser: string, idWorkout: string) {
    this.requireCommenter(await this.start(idUser, idWorkout), idUser);
    return { removed: await this.store.deleteComment(idWorkout, idUser) };
  }

  // 4.5: borrar para todos. El Owner, cualquiera; el Trainer, los suyos; sin caballo, el creador.
  async deleteWorkout(idUser: string, idWorkout: string) {
    const context = await this.start(idUser, idWorkout);
    // Si ya no existe, reintentar es seguro.
    if (!context) return { removed: false };
    this.requireEditor(context, idUser);
    return { removed: (await this.store.deleteWorkout(idWorkout)) !== null };
  }

  // 4.7: el enlace para mandar el trabajo a alguien sin cuenta. Comparte quien lo edita: el Owner, cualquiera; el Trainer, los
  // suyos; sin caballo, su creador. El mismo trabajo, la misma persona y los mismos interruptores dan el mismo enlace (N7).
  async createShareLink(idUser: string, idWorkout: string, options: ShareOptions): Promise<Result<unknown>> {
    const context = await this.start(idUser, idWorkout);
    if (!context) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
    this.requireEditor(context, idUser);
    const code = this.shareCode(idWorkout, idUser, options);
    const tokenHash = shareTokenHash(code);
    const existing = await this.store.findShareLink(tokenHash);
    if (!existing) {
      await this.store.createShareLink({
        id: this.newId(),
        idUser,
        idWorkout,
        tokenHash,
        sharePhoto: options.photos ? 1 : 0,
        shareVideo: options.videos ? 1 : 0,
        shareAudio: options.audios ? 1 : 0,
        shareMoreI: options.details ? 1 : 0,
      });
    }
    return { status: existing ? 200 : 201, body: { url: `${this.publicBaseUrl()}/w/${code}`, options } };
  }

  // 4.7, sin sesión: el código es el permiso. Como Caballos (resolveLink), el enlace deja de servir si quien lo generó ya no
  // puede compartirlo; y como el API 1, un agendado todavía no se muestra.
  async publicShare(code: string) {
    const { link, context, sharer } = await this.resolveCode(code);
    const horse = context.horseless ? null : await this.store.publicHorse(context.workout.idHorse);
    return publicShareView(context, linkOptions(link), horse, sharer, this.options.mediaOrigin ?? '');
  }

  // 4.7b, con sesión: qué pasaría al agregar el trabajo del enlace. No cambia nada.
  async receivePreview(idUser: string, code: string) {
    const [, found] = await Promise.all([requireActiveUser(this.users, idUser), this.resolveCode(code)]);
    const { link, context, sharer } = found;
    const { outcome } = await this.receiveOutcome(idUser, link);
    const horse = context.horseless ? null : await this.store.publicHorse(context.workout.idHorse);
    const w = context.workout;
    return {
      outcome,
      idWorkout: w.id,
      horse: horse ? { name: String(horse.name ?? '') } : null,
      workout: { date: w.date, utcOffset: w.utcOffset, distance: w.distance, actualDistanceFurlongs: w.actualDistanceFurlongs, workoutTime: w.workoutTime },
      sharedBy: sharer,
      options: linkOptions(link),
    };
  }

  // 4.7b: agregarlo a mi cuenta. El bloqueado no puede (decisión 2 del 14-Dic); quien ya lo ve por la vía normal no guarda nada
  // (regla del 8-Dic). Con otro enlace del mismo trabajo, este suma sus interruptores (decisión 4).
  async receiveAccept(idUser: string, code: string) {
    const [, found] = await Promise.all([requireActiveUser(this.users, idUser), this.resolveCode(code)]);
    const { outcome, sees } = await this.receiveOutcome(idUser, found.link);
    if (outcome === 'blocked') throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    if (sees) return { outcome: 'open' as const };
    await this.store.addReceived(idUser, found.link);
    const [received] = await this.receivedItems(idUser, found.link.idWorkout);
    // Entre leer y guardar pudo dejar de valer (lo borraron, o quien compartió perdió el permiso): como un enlace que no sirve.
    if (!received) throw new AppError('SHARE_LINK_NOT_FOUND', MESSAGES.SHARE_LINK_NOT_FOUND);
    return { outcome: 'added' as const, received };
  }

  // 4.7b: la lista completa de lo recibido que vale. La app la pide en cada sincronización y reemplaza la suya.
  async receivedList(idUser: string) {
    await requireActiveUser(this.users, idUser);
    return { received: await this.receivedItems(idUser) };
  }

  // 4.7b, «Quitar de mi cuenta». Repetirlo es seguro.
  async removeReceived(idUser: string, idWorkout: string) {
    await requireActiveUser(this.users, idUser);
    return { removed: (await this.store.removeReceived(idUser, idWorkout)) > 0 };
  }

  // El enlace por su código, si todavía sirve: quien lo generó sigue activo y puede editar el trabajo, y no es un agendado.
  private async resolveCode(code: string): Promise<{ link: ShareLinkRow; context: WorkoutContext; sharer: { firstName: string; lastName: string } }> {
    const link = await this.store.findShareLink(shareTokenHash(code));
    const works = link ? await this.linkWorks(link, new Map()) : null;
    if (!link || !works) throw new AppError('SHARE_LINK_NOT_FOUND', MESSAGES.SHARE_LINK_NOT_FOUND);
    return { link, ...works };
  }

  // `seen` guarda lo ya leído de cada persona y trabajo, para no repetir idas a la base con varios enlaces.
  private async linkWorks(link: ShareLinkRow, seen: Map<string, Promise<[WorkoutContext | null, Awaited<ReturnType<WorkoutsStore['sharer']>>]>>) {
    const key = `${link.idUser}|${link.idWorkout}`;
    let pending = seen.get(key);
    if (!pending) {
      pending = Promise.all([this.store.context(link.idUser, link.idWorkout), this.store.sharer(link.idUser)]);
      seen.set(key, pending);
    }
    const [context, sharer] = await pending;
    if (!context || !sharer || sharer.status !== 1 || context.workout.isCalendar === 1) return null;
    if (!context.visible || blockedIn(context) || !canEditWorkout(context, link.idUser)) return null;
    return { context, sharer: { firstName: sharer.firstName, lastName: sharer.lastName } };
  }

  // 4.7b: open (ya lo ve, o ya lo agregó y vale), new, before (Guest y anterior a su entrada) o blocked.
  private async receiveOutcome(idUser: string, link: ShareLinkRow) {
    const mine = await this.store.context(idUser, link.idWorkout);
    if (mine && blockedIn(mine)) return { outcome: 'blocked' as const, sees: false };
    if (mine?.visible) return { outcome: 'open' as const, sees: true };
    if ((await this.receivedItems(idUser, link.idWorkout)).length > 0) return { outcome: 'open' as const, sees: false };
    return { outcome: mine?.accessType ? ('before' as const) : ('new' as const), sees: false };
  }

  // Lo recibido que vale, un elemento por trabajo: no lo veo por la vía normal, no estoy bloqueado y al menos uno de sus enlaces
  // sirve. Las opciones son la suma de esos enlaces; `sharedBy`, el primero.
  private async receivedItems(idUser: string, idWorkout?: string) {
    const rows = await this.store.receivedRows(idUser, idWorkout);
    const byWorkout = new Map<string, ReceivedRow[]>();
    for (const row of rows) byWorkout.set(row.link.idWorkout, [...(byWorkout.get(row.link.idWorkout) ?? []), row]);
    const seen = new Map<string, Promise<[WorkoutContext | null, Awaited<ReturnType<WorkoutsStore['sharer']>>]>>();
    const items = await Promise.all(
      [...byWorkout.entries()].map(async ([id, group]) => {
        const mine = await this.store.context(idUser, id);
        if (!mine || mine.visible || blockedIn(mine)) return null;
        const works = (await Promise.all(group.map(async (row) => ({ row, works: await this.linkWorks(row.link, seen) })))).filter((item) => item.works);
        const first = works[0];
        if (!first?.works) return null;
        const options = works.reduce((sum, item) => addOptions(sum, linkOptions(item.row.link)), linkOptions(first.row.link));
        const isFavorite = group.some((row) => row.isFavorite === 1);
        // El nombre del caballo: quien lo recibe puede no tenerlo en el teléfono.
        const horse = mine.horseless ? null : await this.store.publicHorse(mine.workout.idHorse);
        return {
          ...receivedView(mine, idUser, options, isFavorite),
          horse: horse ? { name: String(horse.name ?? '') } : null,
          sharedBy: first.works.sharer,
          options,
        };
      }),
    );
    return items.filter((item) => item !== null);
  }

  // 128 bits de un HMAC: el mismo enlace sin guardar el código en claro (04, 4.7). La base guarda solo su huella.
  private shareCode(idWorkout: string, idUser: string, options: ShareOptions): string {
    if (!this.options.shareSecret) throw new AppError('INTERNAL_ERROR', 'Share links are not configured.');
    const flags = [options.photos, options.videos, options.audios, options.details].map((flag) => (flag ? '1' : '0')).join('');
    return createHmac('sha256', this.options.shareSecret).update(`workout-share|${idWorkout}|${idUser}|${flags}`).digest().subarray(0, 16).toString('base64url');
  }

  private publicBaseUrl(): string {
    return this.options.publicBaseUrl ?? '';
  }

  // La fuente de Trabajos en /sync/changes (4.1).
  async rows(idUser: string, after: SyncCursor | null, limit: number): Promise<SyncRow[]> {
    return this.store.changes(idUser, after, limit);
  }

  async render(idUser: string, rows: SyncRow[]): Promise<Map<SyncRow, Record<string, unknown> | null>> {
    const typed = rows as WorkoutChangeRow[];
    const workoutIds = typed.filter((row) => row.kind === 'workout').map((row) => row.idWorkout);
    const commentIds = typed.filter((row) => row.kind === 'comment').map((row) => row.id);
    const contexts = new Map((await this.store.contexts(idUser, [...new Set(workoutIds)])).map((context) => [context.workout.id, context]));
    const comments = new Map((await this.store.comments([...new Set(commentIds)])).map((comment) => [comment.id, comment]));
    const out = new Map<SyncRow, Record<string, unknown> | null>();
    for (const row of typed) {
      const head = { kind: row.kind, id: row.id, at: row.at };
      if (row.kind === 'removed') {
        out.set(row, { ...head, idWorkout: row.idWorkout, reason: row.reason, ...(row.reason === 'comment' ? { idComment: row.idComment ?? null } : {}) });
      } else if (row.kind === 'workout') {
        const context = contexts.get(row.idWorkout);
        out.set(row, context ? { ...head, ...workoutView(context, idUser) } : null);
      } else {
        const comment = comments.get(row.id);
        out.set(row, comment ? { ...head, comment: commentView(comment, idUser) } : null);
      }
    }
    return out;
  }

  // Crear en un caballo (o asignarlo): Owner o Trainer. Sin acceso, el caballo «no existe», para no revelar caballos ajenos.
  private async requireCreateIn(idUser: string, idHorse: string, missing: 'PARENT_NOT_FOUND' | 'HORSE_NOT_FOUND'): Promise<void> {
    const { exists, accessType } = await this.store.horseAccess(idUser, idHorse);
    if (!exists || accessType === null) throw new AppError(missing, MESSAGES[missing]);
    if (isBlocked(accessType)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    if (!canCreateIn(accessType)) throw new AppError('FORBIDDEN', MESSAGES.FORBIDDEN);
  }

  // La cuenta activa y el trabajo, a la vez (precedente: eAuction, workouts.service). Cada ida a la base cuenta (04, sección 10).
  private async start(idUser: string, idWorkout: string): Promise<WorkoutContext | null> {
    const [, context] = await Promise.all([requireActiveUser(this.users, idUser), this.store.context(idUser, idWorkout)]);
    return context;
  }

  private requireEditor(context: WorkoutContext, idUser: string): void {
    if (!context.visible) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
    if (blockedIn(context)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    if (!canEditWorkout(context, idUser)) throw new AppError('FORBIDDEN', MESSAGES.FORBIDDEN);
  }

  // Comenta quien ve el trabajo, también el Guest; el bloqueado no; el creador, con 4.2.
  private requireCommenter(found: WorkoutContext | null, idUser: string): WorkoutContext {
    const context = visibleOr404(found);
    if (blockedIn(context)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    if (context.workout.createdBy === idUser) {
      throw new AppError('VALIDATION_FAILED', MESSAGES.CREATOR_USES_WORKOUT_COMMENT, [{ path: 'comments', message: MESSAGES.CREATOR_USES_WORKOUT_COMMENT }]);
    }
    return context;
  }

  private async view(idUser: string, idWorkout: string) {
    const context = await this.store.context(idUser, idWorkout);
    if (!context || !context.visible) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
    return workoutView(context, idUser);
  }

  private conflict(context: WorkoutContext, idUser: string): AppError {
    return new AppError('VERSION_CONFLICT', MESSAGES.WORKOUT_VERSION_CONFLICT, workoutView(context, idUser));
  }
}

function pickFields(input: Omit<PutWorkoutInput, 'baseVersion' | 'idHorse' | 'laps'>): WorkoutFields {
  const fields: WorkoutFields = {};
  for (const field of WORKOUT_FIELDS) if (input[field] !== undefined) fields[field] = input[field];
  return fields;
}

function visibleOr404(context: WorkoutContext | null): WorkoutContext {
  if (!context || !context.visible) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
  return context;
}
