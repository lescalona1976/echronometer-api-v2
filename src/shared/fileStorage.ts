import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectAclCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Logger } from 'pino';
import type { Config } from '../core/config.js';
import { AppError } from '../core/errors.js';
import { MESSAGES } from './messages.js';

export type StoredObject = { size: number; contentType: string };

// La interfaz de eAuction 2.0 (`shared/fileStorage.ts`): lo que usan las subidas de la app. Una implementación falsa la
// sustituye en las pruebas.
export type FileStore = {
  readonly uploadsEnabled: boolean;
  // La URL pública de una clave, la que guarda `workout.media` para la 2.3.1.
  publicUrl(key: string): string;
  presignPut(key: string, contentType: string, size: number, expiresInSeconds: number): Promise<string>;
  head(key: string): Promise<StoredObject | null>;
  makePublic(key: string): Promise<void>;
  // Copia dentro del bucket, ya pública: las fotos de una transmisión pasan al trabajo sin subirlas otra vez (09-EN_VIVO).
  copyPublic(from: string, to: string): Promise<void>;
  deleteKeys(keys: string[]): Promise<void>;
  // Al borrar la cuenta (02-MAS, 3.8), con su propio interruptor: todas las claves de una carpeta, y el borrado por lotes.
  readonly accountDeleteEnabled: boolean;
  listKeys(prefix: string): Promise<string[]>;
  deleteAccountKeys(keys: string[]): Promise<void>;
};

// S3 acepta mil por lote, pero Spaces los borra de uno en uno: mil tardaron 9 s; en diez lotes de 100 a la vez, 1,3 s (13-Dic). La
// cuenta se borra con la transacción abierta y la app espera 30 s.
const DELETE_BATCH = 100;
const DELETE_AT_ONCE = 10;

const unavailable = () => new AppError('STORAGE_UNAVAILABLE', MESSAGES.STORAGE_UNAVAILABLE);

// El SDK añade por omisión una suma de comprobación calculada sobre un cuerpo vacío al firmar, que no coincidiría con el archivo
// que sube la app. Spaces no la necesita (eAuction, ensayo del 5-Nov-2026).
const CHECKSUMS = { requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' } as const;

type StorageClient = Pick<S3Client, 'send'>;

// Spaces, de `FileStorage` de eAuction 2.0, sin la réplica: el bucket de la 2.3.1 no tiene copia. Sin llave, todo responde
// 503 (`uploadsEnabled` falso). El borrado solo con `SPACES_DELETE_ENABLED`: mientras viva la 2.3.1, nada se borra del bucket
// (04-TRABAJOS, 4.5); con él apagado, borrar solo se anota.
export class SpacesFileStore implements FileStore {
  private readonly client: StorageClient | null;
  readonly uploadsEnabled: boolean;
  readonly accountDeleteEnabled: boolean;

  constructor(
    private readonly config: Config['spaces'],
    private readonly logger: Logger,
    client?: StorageClient,
  ) {
    this.accountDeleteEnabled = config.accountDeleteEnabled;
    this.uploadsEnabled = Boolean(client) || Boolean(config.key && config.secret);
    this.client =
      client ??
      (this.uploadsEnabled
        ? new S3Client({
            endpoint: config.endpoint,
            region: 'us-east-1',
            credentials: { accessKeyId: config.key, secretAccessKey: config.secret },
            ...CHECKSUMS,
          })
        : null);
  }

  publicUrl(key: string): string {
    return `${this.config.publicOrigin}/${key}`;
  }

  // Enlace de subida directa. Quedan firmados el tamaño y el tipo: si la app sube otra cosa, Spaces la rechaza. El objeto nace
  // privado; se hace público al confirmar, después de verificarlo.
  async presignPut(key: string, contentType: string, size: number, expiresInSeconds: number): Promise<string> {
    const client = this.require();
    return getSignedUrl(
      client as S3Client,
      new PutObjectCommand({ Bucket: this.config.bucket, Key: key, ContentType: contentType, ContentLength: size }),
      { expiresIn: expiresInSeconds, signableHeaders: new Set(['content-type']) },
    );
  }

  async head(key: string): Promise<StoredObject | null> {
    const client = this.require();
    try {
      const object = await client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }));
      return { size: Number(object.ContentLength ?? 0), contentType: String(object.ContentType ?? '') };
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
      this.logger.error({ err: error }, 'File lookup failed');
      throw unavailable();
    }
  }

  // Mientras conviva la 2.3.1, que arma URL públicas, lo confirmado se publica (como eAuction con su 1.0).
  async makePublic(key: string): Promise<void> {
    const client = this.require();
    try {
      await client.send(new PutObjectAclCommand({ Bucket: this.config.bucket, Key: key, ACL: 'public-read' }));
    } catch (error) {
      this.logger.error({ err: error }, 'File publish failed');
      throw unavailable();
    }
  }

  async copyPublic(from: string, to: string): Promise<void> {
    const client = this.require();
    const { bucket } = this.config;
    try {
      // El tipo del archivo se conserva con sus metadatos. Las claves son hex, guiones y barras: no hay que escaparlas.
      await client.send(new CopyObjectCommand({ Bucket: bucket, Key: to, CopySource: `${bucket}/${from}`, ACL: 'public-read' }));
    } catch (error) {
      this.logger.error({ err: error }, 'File copy failed');
      throw unavailable();
    }
  }

  // Borrar un archivo que ya no existe no es un error: repetir es seguro.
  async deleteKeys(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    if (!this.config.deleteEnabled) {
      this.logger.warn({ files: keys.length }, 'File deletion disabled, files kept');
      return;
    }
    const client = this.require();
    this.requireDeletable(keys);
    try {
      for (const key of keys) await client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
    } catch (error) {
      this.logger.error({ err: error }, 'File deletion failed');
      throw unavailable();
    }
  }

  async listKeys(prefix: string): Promise<string[]> {
    const client = this.require();
    const keys: string[] = [];
    try {
      let token: string | undefined;
      do {
        const page = await (client as S3Client).send(new ListObjectsV2Command({ Bucket: this.config.bucket, Prefix: prefix, ContinuationToken: token }));
        for (const object of page.Contents ?? []) if (object.Key) keys.push(object.Key);
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    } catch (error) {
      this.logger.error({ err: error }, 'File listing failed');
      throw unavailable();
    }
    return keys;
  }

  // Lo borrado no vuelve: el bucket no tiene copia. Si un lote falla, aunque sea en un archivo, falla todo y quien llama no confirma.
  async deleteAccountKeys(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    if (!this.accountDeleteEnabled) {
      this.logger.warn({ files: keys.length }, 'Account file deletion disabled, files kept');
      return;
    }
    const client = this.require();
    this.requireDeletable(keys);
    try {
      const batches: string[][] = [];
      for (let start = 0; start < keys.length; start += DELETE_BATCH) batches.push(keys.slice(start, start + DELETE_BATCH));
      for (let start = 0; start < batches.length; start += DELETE_AT_ONCE) {
        const results = await Promise.all(
          batches.slice(start, start + DELETE_AT_ONCE).map((batch) =>
            (client as S3Client).send(
              new DeleteObjectsCommand({ Bucket: this.config.bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }),
            ),
          ),
        );
        // Uno que ya no estaba no es un error.
        const failed = results.flatMap((result) => result.Errors ?? []).filter((error) => error.Code !== 'NoSuchKey');
        if (failed.length > 0) throw new Error(`${failed.length} files not deleted: ${failed[0]!.Code ?? 'unknown'}`);
      }
    } catch (error) {
      this.logger.error({ err: error }, 'Account file deletion failed');
      throw unavailable();
    }
  }

  // Fuera de producción solo se borra lo de las pruebas.
  private requireDeletable(keys: string[]): void {
    const prefix = this.config.deletablePrefix;
    if (keys.some((key) => !key.startsWith(prefix))) throw new Error(`Refusing to delete files outside ${prefix}`);
  }

  private require(): StorageClient {
    if (!this.client) throw unavailable();
    return this.client;
  }
}
