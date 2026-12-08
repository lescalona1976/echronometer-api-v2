import { AppError } from '../core/errors.js';
import { MESSAGES } from './messages.js';

export type StoredObject = { size: number; contentType: string };

// La interfaz de eAuction 2.0 (`shared/fileStorage.ts`): lo que usan las subidas de la app. Una implementación falsa la
// sustituye en las pruebas.
export type FileStore = {
  readonly uploadsEnabled: boolean;
  presignPut(key: string, contentType: string, size: number, expiresInSeconds: number): Promise<string>;
  head(key: string): Promise<StoredObject | null>;
  makePublic(key: string): Promise<void>;
  deleteKeys(keys: string[]): Promise<void>;
};

const unavailable = () => new AppError('STORAGE_UNAVAILABLE', MESSAGES.STORAGE_UNAVAILABLE);

// Sin almacenamiento real todavía (02-MAS, 3.7, abierto 1): nada se sube a Spaces sin el sí de Luis. Las subidas
// responden 503 y no se borra ningún archivo.
export class UnavailableFileStore implements FileStore {
  readonly uploadsEnabled = false;

  async presignPut(): Promise<string> {
    throw unavailable();
  }

  async head(): Promise<StoredObject | null> {
    throw unavailable();
  }

  async makePublic(): Promise<void> {
    throw unavailable();
  }

  async deleteKeys(): Promise<void> {
    throw unavailable();
  }
}
