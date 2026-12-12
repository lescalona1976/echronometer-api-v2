import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Db } from '../../core/db.js';
import { NOTIFICATIONS_PAGE_SIZE } from './notifications.schema.js';

// La tabla `notification`, la misma del API 1 y la 2.3.1 (08-AVISOS). La escriben el aviso de un trabajo (4.2) y el panel PHP;
// aquí solo se lee y se cambia el estado: leída (`status = 1`, como el API 1) y archivada (`archivedAt`, migración 005). Siempre
// con el usuario del token, y por `idNotification`, nunca por el `id` autoincremental.
export class NotificationsRepository {
  constructor(private readonly db: Db) {}

  async list(idUser: string, archived: boolean, page: number): Promise<{ total: number; rows: RowDataPacket[] }> {
    const where = `idUser = ? AND archivedAt IS ${archived ? 'NOT NULL' : 'NULL'}`;
    const [[count], [rows]] = await Promise.all([
      this.db.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM notification WHERE ${where}`, [idUser]),
      // La hora como segundos desde 1970: la base está en la hora de Nueva York y el API devuelve UTC, como eAuction.
      this.db.query<RowDataPacket[]>(
        `SELECT idNotification, title, body, payload, UNIX_TIMESTAMP(registerDate) AS sentAt, status, archivedAt IS NOT NULL AS archived
           FROM notification WHERE ${where}
          ORDER BY registerDate DESC, id DESC LIMIT ? OFFSET ?`,
        [idUser, NOTIFICATIONS_PAGE_SIZE, (page - 1) * NOTIFICATIONS_PAGE_SIZE],
      ),
    ]);
    return { total: Number(count[0]?.total ?? 0), rows };
  }

  // No leídas y no archivadas.
  async unread(idUser: string): Promise<number> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS total FROM notification WHERE idUser = ? AND status = 0 AND archivedAt IS NULL',
      [idUser],
    );
    return Number(rows[0]?.total ?? 0);
  }

  // Si existe y es tuyo. `affectedRows` no sirve para eso: no cuenta las filas que ya estaban así.
  private async exists(idUser: string, idNotification: string): Promise<boolean> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT 1 FROM notification WHERE idUser = ? AND idNotification = ? LIMIT 1',
      [idUser, idNotification],
    );
    return rows.length > 0;
  }

  // Leída. False si no existe o no es tuya; repetirla da lo mismo.
  async markRead(idUser: string, idNotification: string): Promise<boolean> {
    if (!(await this.exists(idUser, idNotification))) return false;
    await this.db.query('UPDATE notification SET status = 1 WHERE idUser = ? AND idNotification = ? AND status <> 1', [idUser, idNotification]);
    return true;
  }

  // Todas las no leídas y no archivadas, como las cuenta el contador.
  async markAllRead(idUser: string): Promise<number> {
    const [result] = await this.db.query<ResultSetHeader>(
      'UPDATE notification SET status = 1 WHERE idUser = ? AND status = 0 AND archivedAt IS NULL',
      [idUser],
    );
    return result.affectedRows;
  }

  // Archivar o deshacer: conserva la primera hora de archivado. False si no existe o no es tuya.
  async setArchived(idUser: string, idNotification: string, archived: boolean): Promise<boolean> {
    if (!(await this.exists(idUser, idNotification))) return false;
    await this.db.query(
      `UPDATE notification SET archivedAt = ${archived ? 'COALESCE(archivedAt, NOW())' : 'NULL'} WHERE idUser = ? AND idNotification = ?`,
      [idUser, idNotification],
    );
    return true;
  }

  // Archivar varias, todo o nada: si alguna no existe o no es tuya, no se archiva ninguna (null).
  async archiveMany(idUser: string, ids: string[]): Promise<number | null> {
    const connection = await this.db.getConnection();
    try {
      await connection.beginTransaction();
      const [found] = await connection.query<RowDataPacket[]>(
        'SELECT DISTINCT idNotification FROM notification WHERE idUser = ? AND idNotification IN (?) FOR UPDATE',
        [idUser, ids],
      );
      if (found.length !== ids.length) {
        await connection.rollback();
        return null;
      }
      const [result] = await connection.query<ResultSetHeader>(
        'UPDATE notification SET archivedAt = NOW() WHERE idUser = ? AND idNotification IN (?) AND archivedAt IS NULL',
        [idUser, ids],
      );
      await connection.commit();
      return result.affectedRows;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}
