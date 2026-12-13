import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Db } from '../core/db.js';
import { AppError } from '../core/errors.js';
import { MESSAGES } from './messages.js';

// Si la señal cae justo al responder, la app reintenta con el token que ya gastó. Dentro de esta
// ventana es un reintento, no un robo: eAuction 1.0 enseñó que un tropiezo de red no debe sacar a nadie.
const RETRY_WINDOW_SECONDS = 30;

// Lo que queda al borrar una cuenta, en `sync_tombstone`: una fila por sesión abierta, con media huella de su token (144 bits, lo
// que cabe en la columna). Solo el teléfono que tenía esa sesión puede probar que su cuenta se borró, y entonces quita su copia.
// Un token vencido, liberado o inventado nunca da esa respuesta: borrar los datos de un teléfono pide una prueba.
export const ACCOUNT_TOMBSTONE = 'account';
const TOMBSTONE_ID_LENGTH = 36;
export const tombstoneId = (tokenHash: string) => tokenHash.slice(0, TOMBSTONE_ID_LENGTH);

export type RefreshOwner = { idUser: string; deviceId: string };
export type RotatedToken = RefreshOwner & { refreshToken: string };

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function invalidToken(): AppError {
  return new AppError('INVALID_REFRESH_TOKEN', MESSAGES.INVALID_REFRESH_TOKEN);
}

export class RefreshTokens {
  constructor(
    private readonly db: Db,
    private readonly ttlDays: number,
  ) {}

  async issue(owner: RefreshOwner): Promise<string> {
    return this.insert(this.db, owner, randomUUID());
  }

  async rotate(token: string): Promise<RotatedToken> {
    const connection = await this.db.getConnection();
    let reused: string | null = null;

    try {
      await connection.beginTransaction();

      // El bloqueo evita que dos renovaciones simultáneas gasten el mismo token. Los tiempos los
      // calcula MySQL: comparar su hora con la de Node falla si las zonas horarias difieren.
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT id, idUser, deviceId, familyId, revokedAt,
                expiresAt <= NOW() AS expired,
                TIMESTAMPDIFF(SECOND, usedAt, NOW()) AS usedSecondsAgo
           FROM user_refresh_token WHERE tokenHash = ? FOR UPDATE`,
        [hash(token)],
      );
      const row = rows[0];
      if (!row) {
        const [deleted] = await connection.query<RowDataPacket[]>(
          'SELECT id FROM sync_tombstone WHERE entity = ? AND entityId = ? LIMIT 1',
          [ACCOUNT_TOMBSTONE, tombstoneId(hash(token))],
        );
        if (deleted.length > 0) throw new AppError('ACCOUNT_DELETED', MESSAGES.ACCOUNT_DELETED);
      }
      if (!row || row.revokedAt || Number(row.expired) === 1) throw invalidToken();

      const owner = { idUser: String(row.idUser), deviceId: String(row.deviceId) };

      if (row.usedSecondsAgo !== null && Number(row.usedSecondsAgo) > RETRY_WINDOW_SECONDS) {
        // Un token gastado que reaparece puede ser robado: se cierra toda su familia.
        reused = String(row.familyId);
        throw invalidToken();
      }

      await connection.query('UPDATE user_refresh_token SET usedAt = COALESCE(usedAt, NOW()) WHERE id = ?', [row.id]);
      const refreshToken = await this.insert(connection, owner, String(row.familyId));

      await connection.commit();
      return { ...owner, refreshToken };
    } catch (error) {
      await connection.rollback();
      if (reused) {
        await this.db.query('UPDATE user_refresh_token SET revokedAt = NOW() WHERE familyId = ? AND revokedAt IS NULL', [
          reused,
        ]);
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  async findOwner(token: string): Promise<RefreshOwner | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT idUser, deviceId FROM user_refresh_token WHERE tokenHash = ? LIMIT 1',
      [hash(token)],
    );
    const row = rows[0];
    return row ? { idUser: String(row.idUser), deviceId: String(row.deviceId) } : null;
  }

  async revokeDevice({ idUser, deviceId }: RefreshOwner): Promise<void> {
    await this.db.query(
      'UPDATE user_refresh_token SET revokedAt = NOW() WHERE idUser = ? AND deviceId = ? AND revokedAt IS NULL',
      [idUser, deviceId],
    );
  }

  async revokeOtherDevices(idUser: string, deviceId: string): Promise<void> {
    await this.db.query(
      'UPDATE user_refresh_token SET revokedAt = NOW() WHERE idUser = ? AND deviceId <> ? AND revokedAt IS NULL',
      [idUser, deviceId],
    );
  }

  private async insert(executor: Db | PoolConnection, owner: RefreshOwner, familyId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await executor.query(
      `INSERT INTO user_refresh_token (id, idUser, deviceId, familyId, tokenHash, expiresAt)
       VALUES (?, ?, ?, ?, ?, NOW() + INTERVAL ? DAY)`,
      [randomUUID(), owner.idUser, owner.deviceId, familyId, hash(token), this.ttlDays],
    );
    return token;
  }
}
