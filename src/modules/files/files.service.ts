import { randomUUID } from 'node:crypto';
import { AppError } from '../../core/errors.js';
import { requireActiveUser } from '../../shared/activeUser.js';
import type { FileStore } from '../../shared/fileStorage.js';
import { MESSAGES } from '../../shared/messages.js';
import type { AuthRepository } from '../auth/auth.repository.js';
import { canEdit, horseWithAccess, isBlocked, type HorsesStore } from '../horses/horses.model.js';
import type { MeRepository } from '../me/me.repository.js';
import { blockedIn, canEditWorkout, workoutView, type WorkoutContext, type WorkoutsStore } from '../workouts/workouts.model.js';
import { FILE_PURPOSES, MAX_WORKOUT_FILES, fileKind } from './files.purposes.js';
import type { FileAudience, FileCompleteInput, FileUploadInput } from './files.schema.js';
import { readTicket, signTicket, userFolder, type FileTicket } from './files.tickets.js';

// El enlace de subida dura 15 minutos; el ticket da margen para confirmar (eAuction).
const UPLOAD_URL_SECONDS = 15 * 60;
const TICKET_SECONDS = 2 * 60 * 60;

export type UploadPermit = {
  ticket: string;
  key: string;
  upload: { method: 'PUT'; url: string; headers: Record<string, string> };
  expiresAt: string;
};

type MediaItem = Record<string, unknown>;

// La foto en `profileMedia`, con los campos que escribe y lee la 2.3.1 (02-MAS, 3.7).
export type ProfileMediaItem = {
  type: string;
  filename: string;
  uploadedAt: string;
  uploadedBy: string;
  visibility: 'public';
  description: string;
  syncStatus: 1;
};

const invalid = (message: string, path = 'file') => new AppError('VALIDATION_FAILED', message, [{ path, message }]);

// Una lista de archivos tal como está en la base: un arreglo, o el texto JSON que guarda la 2.3.1.
export function mediaItems(value: unknown): MediaItem[] {
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  return Array.isArray(list) ? list.filter((item): item is MediaItem => typeof item === 'object' && item !== null) : [];
}

// ¿Este elemento es el archivo `ref`? Por su clave o por su URL, que es como lo nombran la 2.5 y la 2.3.1.
const isRef = (item: MediaItem, ref: string) => item.key === ref || item.filename === ref;

// Subidas directas, de `FilesService` de eAuction 2.0: el API firma, la app sube y el API verifica, publica y anota. Los tres
// destinos: la foto del perfil, la del caballo y los archivos del trabajo (360 de archivos, 9-Dic).
export class FilesService {
  constructor(
    private readonly store: FileStore,
    private readonly users: AuthRepository,
    private readonly me: MeRepository,
    private readonly horses: HorsesStore,
    private readonly workouts: WorkoutsStore,
    private readonly secret: string,
    private readonly uploadPrefix: string,
    private readonly now: () => number = Date.now,
  ) {}

  async requestUpload(idUser: string, input: FileUploadInput): Promise<UploadPermit> {
    await requireActiveUser(this.users, idUser);
    const kind = fileKind(input.purpose, input.contentType);
    if (!kind) throw invalid('Unsupported file type', 'contentType');
    if (input.size > kind.maxBytes) throw invalid(`The file cannot exceed ${kind.maxBytes} bytes`, 'size');
    const target = input.idHorse ?? input.idWorkout;
    if (input.purpose === 'horse') await this.requireHorseEditor(idUser, target!);
    if (input.purpose === 'workout') {
      const context = await this.requireWorkoutEditor(idUser, target!);
      if (mediaItems(context.workout.media).length >= MAX_WORKOUT_FILES) throw invalid('Too many files');
    }
    if (!this.store.uploadsEnabled) throw new AppError('STORAGE_UNAVAILABLE', MESSAGES.STORAGE_UNAVAILABLE);

    const folder = FILE_PURPOSES[input.purpose].folder;
    const key = `${this.uploadPrefix}${userFolder(this.secret, idUser)}/${folder}/${randomUUID()}.${kind.extension}`;
    const ticket = signTicket(this.secret, {
      idUser,
      purpose: input.purpose,
      key,
      contentType: input.contentType,
      size: input.size,
      ...(target ? { target } : {}),
      exp: Math.floor(this.now() / 1000) + TICKET_SECONDS,
    });
    const url = await this.store.presignPut(key, input.contentType, input.size, UPLOAD_URL_SECONDS);
    return {
      ticket,
      key,
      upload: { method: 'PUT', url, headers: { 'Content-Type': input.contentType } },
      expiresAt: new Date(this.now() + UPLOAD_URL_SECONDS * 1000).toISOString(),
    };
  }

  // Verifica lo subido contra lo firmado, lo publica y lo anota en su destino. Repetirla no duplica nada.
  async complete(idUser: string, input: FileCompleteInput): Promise<unknown> {
    await requireActiveUser(this.users, idUser);
    const ticket = readTicket(this.secret, input.ticket, this.now());
    if (!ticket || ticket.idUser !== idUser) throw invalid('Invalid or expired upload ticket', 'ticket');
    // El permiso se vuelve a mirar: el acceso pudo cambiar mientras subía.
    if (ticket.purpose === 'horse') await this.requireHorseEditor(idUser, ticket.target ?? '');
    if (ticket.purpose === 'workout') await this.requireWorkoutEditor(idUser, ticket.target ?? '');

    const stored = await this.store.head(ticket.key);
    if (!stored) throw invalid('The file was not uploaded', 'ticket');
    if (stored.size !== ticket.size || stored.contentType !== ticket.contentType) {
      await this.store.deleteKeys([ticket.key]);
      throw invalid('The uploaded file does not match the request', 'ticket');
    }
    await this.store.makePublic(ticket.key);

    if (ticket.purpose === 'horse') return this.completeHorse(idUser, ticket);
    if (ticket.purpose === 'workout') return this.completeWorkout(idUser, ticket, input);
    const profileMedia: ProfileMediaItem[] = [
      {
        type: ticket.contentType,
        filename: ticket.key,
        uploadedAt: new Date(this.now()).toISOString(),
        uploadedBy: idUser,
        visibility: 'public',
        description: 'Profile picture',
        syncStatus: 1,
      },
    ];
    await this.me.setProfileMedia(idUser, profileMedia);
    return { profileMedia };
  }

  // Quitar la foto del caballo: la lista queda vacía. Repetirlo no escribe.
  async removeHorsePhoto(idUser: string, idHorse: string) {
    await requireActiveUser(this.users, idUser);
    await this.requireHorseEditor(idUser, idHorse);
    let dropped: MediaItem[] = [];
    await this.horses.updateMedia(idUser, idHorse, (current) => {
      dropped = mediaItems(current);
      return dropped.length === 0 ? null : [];
    });
    await this.dropAppFiles(dropped);
    return this.horseView(idUser, idHorse);
  }

  // 4.6: quién ve un archivo del trabajo. Quien lo subió o el Owner (sin caballo, el creador).
  async setAudience(idUser: string, idWorkout: string, ref: string, audience: FileAudience) {
    await requireActiveUser(this.users, idUser);
    const context = await this.requireWorkoutViewer(idUser, idWorkout);
    const item = mediaItems(context.workout.media).find((candidate) => isRef(candidate, ref));
    if (!item) throw new AppError('FILE_NOT_FOUND', MESSAGES.FILE_NOT_FOUND);
    this.requireFileManager(context, idUser, item);
    await this.workouts.updateMedia(idUser, idWorkout, (current) => {
      const list = mediaItems(current);
      const index = list.findIndex((candidate) => isRef(candidate, ref));
      if (index < 0 || list[index]!.audience === audience) return null;
      list[index] = { ...list[index], audience };
      return list;
    });
    return this.workoutView(idUser, idWorkout);
  }

  // 4.6: quitar un archivo del trabajo. Si ya no estaba, `removed: false`: reintentar es seguro.
  async removeWorkoutFile(idUser: string, idWorkout: string, ref: string) {
    await requireActiveUser(this.users, idUser);
    const context = await this.requireWorkoutViewer(idUser, idWorkout);
    const item = mediaItems(context.workout.media).find((candidate) => isRef(candidate, ref));
    if (!item) return { removed: false, ...(await this.workoutView(idUser, idWorkout)) };
    this.requireFileManager(context, idUser, item);
    let removed: MediaItem[] = [];
    await this.workouts.updateMedia(idUser, idWorkout, (current) => {
      const list = mediaItems(current);
      removed = list.filter((candidate) => isRef(candidate, ref));
      return removed.length === 0 ? null : list.filter((candidate) => !isRef(candidate, ref));
    });
    await this.dropAppFiles(removed);
    return { removed: removed.length > 0, ...(await this.workoutView(idUser, idWorkout)) };
  }

  // La foto reemplaza a la anterior, en el formato de la 2.3.1 (clave sola en `filename`).
  private async completeHorse(idUser: string, ticket: FileTicket) {
    const idHorse = ticket.target ?? '';
    const photo: MediaItem = {
      type: ticket.contentType,
      filename: ticket.key,
      uploadedAt: new Date(this.now()).toISOString(),
      uploadedBy: idUser,
      visibility: 'public',
      description: 'Horse photo',
      syncStatus: 1,
    };
    let replaced: MediaItem[] = [];
    await this.horses.updateMedia(idUser, idHorse, (current) => {
      const list = mediaItems(current);
      if (list.some((item) => item.filename === ticket.key)) return null;
      replaced = list;
      return [photo];
    });
    await this.dropAppFiles(replaced);
    return this.horseView(idUser, idHorse);
  }

  // Se suma a la lista: `filename` con la URL completa, que es lo que lee la 2.3.1, y `key` (04-TRABAJOS, 4.6).
  private async completeWorkout(idUser: string, ticket: FileTicket, input: FileCompleteInput) {
    const idWorkout = ticket.target ?? '';
    const audio = ticket.contentType.startsWith('audio/');
    const moment = audio ? (input.moment ?? 'after') : null;
    const item: MediaItem = {
      type: ticket.contentType,
      filename: this.store.publicUrl(ticket.key),
      key: ticket.key,
      uploadedAt: new Date(this.now()).toISOString(),
      uploadedBy: idUser,
      // El sentido de la 2.3.1: una nota de voz durante el trabajo es `team`; después, `additional`. Fotos y videos, `public`.
      visibility: audio ? (moment === 'during' ? 'team' : 'additional') : 'public',
      audience: input.audience ?? 'team',
      ...(moment ? { moment } : {}),
      description: '',
    };
    await this.workouts.updateMedia(idUser, idWorkout, (current) => {
      const list = mediaItems(current);
      if (list.some((candidate) => candidate.key === ticket.key)) return null;
      if (list.length >= MAX_WORKOUT_FILES) throw invalid('Too many files');
      return [...list, item];
    });
    return this.workoutView(idUser, idWorkout);
  }

  // Solo lo que subió la 2.5 (bajo su prefijo) se manda a borrar; con el borrado apagado, solo se anota (04-TRABAJOS, 4.5).
  private async dropAppFiles(items: MediaItem[]): Promise<void> {
    const root = this.uploadPrefix.split('/')[0] + '/';
    const keys = items
      .map((item) => (typeof item.key === 'string' ? item.key : typeof item.filename === 'string' ? item.filename : ''))
      .filter((key) => key.startsWith(root));
    if (keys.length > 0) await this.store.deleteKeys(keys);
  }

  // La foto del caballo la cambia quien lo edita: Owner o Trainer. Sin acceso, el caballo «no existe».
  private async requireHorseEditor(idUser: string, idHorse: string): Promise<void> {
    const access = await this.horses.findAccess(idUser, idHorse);
    if (!access) throw new AppError('HORSE_NOT_FOUND', MESSAGES.HORSE_NOT_FOUND);
    if (isBlocked(access.accessType)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    if (!canEdit(access.accessType)) throw new AppError('FORBIDDEN', MESSAGES.FORBIDDEN);
  }

  private async requireWorkoutViewer(idUser: string, idWorkout: string): Promise<WorkoutContext> {
    const context = await this.workouts.context(idUser, idWorkout);
    if (!context || !context.visible) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
    if (blockedIn(context)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    return context;
  }

  // Agrega archivos quien edita el trabajo (4.6).
  private async requireWorkoutEditor(idUser: string, idWorkout: string): Promise<WorkoutContext> {
    const context = await this.requireWorkoutViewer(idUser, idWorkout);
    if (!canEditWorkout(context, idUser)) throw new AppError('FORBIDDEN', MESSAGES.FORBIDDEN);
    return context;
  }

  // Cambia o quita un archivo quien lo subió o el Owner (sin caballo, el creador).
  private requireFileManager(context: WorkoutContext, idUser: string, item: MediaItem): void {
    const owner = context.horseless ? context.workout.createdBy === idUser : context.accessType === 'Owner';
    if (!owner && item.uploadedBy !== idUser) throw new AppError('FORBIDDEN', MESSAGES.FORBIDDEN);
  }

  private async horseView(idUser: string, idHorse: string) {
    const [horse, access] = await Promise.all([this.horses.findHorse(idHorse), this.horses.findAccess(idUser, idHorse)]);
    if (!horse || !access) throw new AppError('HORSE_NOT_FOUND', MESSAGES.HORSE_NOT_FOUND);
    return horseWithAccess(horse, access);
  }

  private async workoutView(idUser: string, idWorkout: string) {
    const context = await this.workouts.context(idUser, idWorkout);
    if (!context || !context.visible) throw new AppError('WORKOUT_NOT_FOUND', MESSAGES.WORKOUT_NOT_FOUND);
    return workoutView(context, idUser);
  }
}
