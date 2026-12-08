import { randomUUID } from 'node:crypto';
import { AppError } from '../../core/errors.js';
import { requireActiveUser } from '../../shared/activeUser.js';
import type { FileStore } from '../../shared/fileStorage.js';
import { MESSAGES } from '../../shared/messages.js';
import type { AuthRepository } from '../auth/auth.repository.js';
import type { MeRepository } from '../me/me.repository.js';
import { FILE_PURPOSES, fileKind } from './files.purposes.js';
import type { FileCompleteInput, FileUploadInput } from './files.schema.js';
import { readTicket, signTicket, userFolder } from './files.tickets.js';

// El enlace de subida dura 15 minutos; el ticket da margen para confirmar (eAuction).
const UPLOAD_URL_SECONDS = 15 * 60;
const TICKET_SECONDS = 2 * 60 * 60;

export type UploadPermit = {
  ticket: string;
  key: string;
  upload: { method: 'PUT'; url: string; headers: Record<string, string> };
  expiresAt: string;
};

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

// Subidas directas, de `FilesService` de eAuction 2.0: el API firma, la app sube y el API verifica, publica y anota.
export class FilesService {
  constructor(
    private readonly store: FileStore,
    private readonly users: AuthRepository,
    private readonly me: MeRepository,
    private readonly secret: string,
    private readonly uploadPrefix: string,
    private readonly now: () => number = Date.now,
  ) {}

  async requestUpload(idUser: string, input: FileUploadInput): Promise<UploadPermit> {
    await requireActiveUser(this.users, idUser);
    const kind = fileKind(input.purpose, input.contentType);
    if (!kind) throw invalid('Unsupported file type', 'contentType');
    if (input.size > kind.maxBytes) throw invalid(`The file cannot exceed ${kind.maxBytes} bytes`, 'size');
    if (!this.store.uploadsEnabled) throw new AppError('STORAGE_UNAVAILABLE', MESSAGES.STORAGE_UNAVAILABLE);

    const folder = FILE_PURPOSES[input.purpose].folder;
    const key = `${this.uploadPrefix}${userFolder(this.secret, idUser)}/${folder}/${randomUUID()}.${kind.extension}`;
    const ticket = signTicket(this.secret, {
      idUser,
      purpose: input.purpose,
      key,
      contentType: input.contentType,
      size: input.size,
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

  // Verifica lo subido contra lo firmado, lo publica y lo anota. Repetirla no duplica nada.
  async complete(idUser: string, input: FileCompleteInput): Promise<{ profileMedia: ProfileMediaItem[] }> {
    await requireActiveUser(this.users, idUser);
    const ticket = readTicket(this.secret, input.ticket, this.now());
    if (!ticket || ticket.idUser !== idUser) throw invalid('Invalid or expired upload ticket', 'ticket');

    const stored = await this.store.head(ticket.key);
    if (!stored) throw invalid('The file was not uploaded', 'ticket');
    if (stored.size !== ticket.size || stored.contentType !== ticket.contentType) {
      await this.store.deleteKeys([ticket.key]);
      throw invalid('The uploaded file does not match the request', 'ticket');
    }
    await this.store.makePublic(ticket.key);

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
}
