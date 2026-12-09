import { randomUUID } from 'node:crypto';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Db } from '../../core/db.js';
import {
  type MediaUpdate,
  HORSE_FIELDS,
  compareUsers,
  shareOutcome,
  type AccessRecord,
  type AssignableAccess,
  type ChangeRow,
  type Cursor,
  type GrantableAccess,
  type HorseFields,
  type HorseRecord,
  type HorsesStore,
  type HorseUser,
  type RemoveResult,
  type SetAccessResult,
  type ShareLinkRecord,
  type ShareOutcome,
} from './horses.model.js';

// La base guarda las horas en la zona del servidor (`@@time_zone = SYSTEM`). Salen como segundos UNIX, que no dependen de
// zonas, y se entregan en ISO UTC.
const HORSE_COLUMNS = `h.id, h.name, h.registrationNumber, h.gender, h.color, h.breed, h.sire, h.dame,
  DATE_FORMAT(h.dob, '%Y-%m-%d') AS dob, h.weight, h.height, h.media, h.status, UNIX_TIMESTAMP(h.registerDate) AS registerDateTs,
  h.createdBy, h.updatedBy, h.version, UNIX_TIMESTAMP(h.updatedAt) AS updatedAtTs`;

// Las fechas con COALESCE: las filas que cree el API actual sin los triggers de la 002b no las traen (03-CABALLOS, 7.1).
const ACCESS_COLUMNS = `uh.id, uh.idUser, uh.idHorse, uh.accessType, uh.isNew, uh.isFavorite, uh.createdBy, uh.version,
  UNIX_TIMESTAMP(COALESCE(uh.firstAccessAt, uh.registerDate)) AS firstAccessAtTs,
  UNIX_TIMESTAMP(COALESCE(uh.accessChangedAt, uh.registerDate)) AS accessChangedAtTs,
  UNIX_TIMESTAMP(uh.updatedAt) AS updatedAtTs`;

// La copia de un acceso que se borra, para `sync_tombstone.payload`.
const ACCESS_PAYLOAD = `JSON_OBJECT('id', id, 'idUser', idUser, 'idHorse', idHorse, 'accessType', accessType, 'isNew', isNew,
  'isFavorite', isFavorite, 'registerDate', registerDate, 'createdBy', createdBy, 'firstAccessAt', firstAccessAt)`;

// Los cambios de un usuario (4.1): sus accesos con su caballo, y sus bajas de caballo y de acceso. Las de trabajos y
// comentarios las da la fuente de Trabajos (04-TRABAJOS, 4.1): sin este filtro, una baja de trabajo se leería como «se quitó
// el caballo».
// Margen de 2 segundos: una transacción que confirma
// tarde con una hora anterior no se pierde.
const CHANGES = `SELECT c.kind, c.id, c.idHorse, c.entity, UNIX_TIMESTAMP(c.at) AS atTs,
    DATE_FORMAT(c.at, '%Y-%m-%d %H:%i:%s.%f') AS atKey
  FROM (
    SELECT 'horse' AS kind, h.id AS id, GREATEST(uh.updatedAt, h.updatedAt) AS at, h.id AS idHorse, NULL AS entity
      FROM userhorse uh JOIN horse h ON h.id = uh.idHorse
     WHERE uh.idUser = ?
    UNION ALL
    SELECT 'removed', LPAD(t.id, 20, '0'), t.deletedAt, t.idHorse, t.entity
      FROM sync_tombstone t
     WHERE t.idUser = ? AND t.entity IN ('horse', 'userhorse')
  ) c
  WHERE c.at < NOW(3) - INTERVAL 2 SECOND`;

const DUPLICATE = 'ER_DUP_ENTRY';

function isoFromUnix(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return new Date(Math.round(Number(value) * 1000)).toISOString();
}

function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

// mysql2 entrega la columna JSON ya leída; un valor de texto se interpreta por si acaso.
function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toHorse(row: RowDataPacket): HorseRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    registrationNumber: row.registrationNumber ?? null,
    gender: String(row.gender),
    color: String(row.color ?? ''),
    breed: row.breed ?? null,
    sire: String(row.sire ?? ''),
    dame: String(row.dame ?? ''),
    dob: row.dob ?? null,
    weight: numberOrNull(row.weight),
    height: numberOrNull(row.height),
    media: parseJson(row.media),
    status: Number(row.status),
    registerDate: isoFromUnix(row.registerDateTs),
    createdBy: String(row.createdBy),
    updatedBy: String(row.updatedBy),
    version: Number(row.version),
    updatedAt: isoFromUnix(row.updatedAtTs) ?? '',
  };
}

function toAccess(row: RowDataPacket): AccessRecord {
  return {
    id: String(row.id),
    idUser: String(row.idUser),
    idHorse: String(row.idHorse),
    accessType: String(row.accessType),
    isNew: Number(row.isNew),
    isFavorite: Number(row.isFavorite),
    firstAccessAt: isoFromUnix(row.firstAccessAtTs),
    accessChangedAt: isoFromUnix(row.accessChangedAtTs),
    createdBy: String(row.createdBy),
    version: Number(row.version),
    updatedAt: isoFromUnix(row.updatedAtTs) ?? '',
  };
}

function isDuplicate(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === DUPLICATE;
}

export class HorsesRepository implements HorsesStore {
  constructor(private readonly db: Db) {}

  async findHorse(idHorse: string): Promise<HorseRecord | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(`SELECT ${HORSE_COLUMNS} FROM horse h WHERE h.id = ? LIMIT 1`, [idHorse]);
    return rows[0] ? toHorse(rows[0]) : null;
  }

  async findAccess(idUser: string, idHorse: string): Promise<AccessRecord | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT ${ACCESS_COLUMNS} FROM userhorse uh WHERE uh.idUser = ? AND uh.idHorse = ? LIMIT 1`,
      [idUser, idHorse],
    );
    return rows[0] ? toAccess(rows[0]) : null;
  }

  // El caballo y el acceso Owner de quien lo crea, juntos o ninguno (4.2). `isNew = 0`: lo creó él.
  async createHorse(idUser: string, idHorse: string, idAccess: string, fields: HorseFields): Promise<boolean> {
    const columns = HORSE_FIELDS.filter((field) => fields[field] !== undefined);
    try {
      await this.inTransaction(async (connection) => {
        await connection.query(
          `INSERT INTO horse (id, ${columns.join(', ')}, createdBy, updatedBy) VALUES (?, ${columns.map(() => '?').join(', ')}, ?, ?)`,
          [idHorse, ...columns.map((field) => fields[field]), idUser, idUser],
        );
        await connection.query(
          `INSERT INTO userhorse (id, idUser, idHorse, accessType, isNew, isFavorite, createdBy, firstAccessAt)
           VALUES (?, ?, ?, 'Owner', 0, 0, ?, NOW())`,
          [idAccess, idUser, idHorse, idUser],
        );
      });
      return true;
    } catch (error) {
      if (isDuplicate(error)) return false;
      throw error;
    }
  }

  // Solo los campos que vinieron. La versión sube aquí; si están los triggers de la 002b, dejan el mismo valor.
  async updateHorse(idUser: string, idHorse: string, baseVersion: number, fields: HorseFields): Promise<boolean> {
    const columns = HORSE_FIELDS.filter((field) => fields[field] !== undefined);
    const [result] = await this.db.query<ResultSetHeader>(
      `UPDATE horse SET ${columns.map((field) => `${field} = ?, `).join('')}updatedBy = ?, version = version + 1
        WHERE id = ? AND version = ?`,
      [...columns.map((field) => fields[field]), idUser, idHorse, baseVersion],
    );
    return result.affectedRows === 1;
  }

  // La foto: la fila bloqueada mientras se decide, así dos subidas a la vez no se pisan.
  async updateMedia(idUser: string, idHorse: string, update: MediaUpdate): Promise<boolean> {
    return this.inTransaction(async (connection) => {
      const [rows] = await connection.query<RowDataPacket[]>('SELECT media FROM horse WHERE id = ? FOR UPDATE', [idHorse]);
      if (rows.length === 0) return false;
      const next = update(parseJson(rows[0]!.media));
      if (next === null) return false;
      await connection.query('UPDATE horse SET media = ?, updatedBy = ?, version = version + 1 WHERE id = ?', [
        JSON.stringify(next),
        idUser,
        idHorse,
      ]);
      return true;
    });
  }

  // `registerDate = registerDate`: su ON UPDATE no la pisa.
  async updateMarks(idUser: string, idHorse: string, marks: { isFavorite?: boolean; isNew?: boolean }): Promise<void> {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (marks.isFavorite !== undefined) {
      sets.push('isFavorite = ?');
      values.push(marks.isFavorite ? 1 : 0);
    }
    if (marks.isNew !== undefined) {
      sets.push('isNew = ?');
      values.push(marks.isNew ? 1 : 0);
    }
    if (sets.length === 0) return;
    await this.db.query(
      `UPDATE userhorse SET ${sets.join(', ')}, registerDate = registerDate, version = version + 1 WHERE idUser = ? AND idHorse = ?`,
      [...values, idUser, idHorse],
    );
  }

  // 4.4 y 4.9: su acceso, su lista de trabajos de ese caballo y la baja, en una transacción. Los Owner se bloquean para
  // escritura: dos Owner que se quitan a la vez no dejan el caballo sin ninguno.
  async removeAccess(idUser: string, idHorse: string): Promise<RemoveResult> {
    return this.inTransaction(async (connection) => {
      const [owners] = await connection.query<RowDataPacket[]>(
        "SELECT id FROM userhorse WHERE idHorse = ? AND accessType = 'Owner' FOR UPDATE",
        [idHorse],
      );
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id, accessType FROM userhorse WHERE idUser = ? AND idHorse = ? FOR UPDATE',
        [idUser, idHorse],
      );
      const access = rows[0];
      if (!access) return 'absent';
      if (access.accessType === 'Owner' && owners.length <= 1) return 'lastOwner';

      await connection.query(
        `INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse, payload)
         SELECT 'userhorse', id, idUser, idHorse, ${ACCESS_PAYLOAD} FROM userhorse WHERE id = ?`,
        [access.id],
      );
      await connection.query('DELETE FROM userhorseworkout WHERE idUser = ? AND idHorse = ?', [idUser, idHorse]);
      await connection.query('DELETE FROM userhorse WHERE id = ?', [access.id]);
      return 'removed';
    });
  }

  // 4.8: un solo UPDATE que conserva `registerDate`, pone la fecha del cambio y sube la versión.
  async setAccessType(idUser: string, idHorse: string, accessType: AssignableAccess): Promise<SetAccessResult> {
    return this.inTransaction(async (connection) => {
      const [owners] = await connection.query<RowDataPacket[]>(
        "SELECT id FROM userhorse WHERE idHorse = ? AND accessType = 'Owner' FOR UPDATE",
        [idHorse],
      );
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id, accessType FROM userhorse WHERE idUser = ? AND idHorse = ? FOR UPDATE',
        [idUser, idHorse],
      );
      const access = rows[0];
      if (!access) return 'absent';
      if (access.accessType === accessType) return 'same';
      if (access.accessType === 'Owner' && owners.length <= 1) return 'lastOwner';

      await connection.query(
        `UPDATE userhorse SET accessType = ?, accessChangedAt = NOW(), registerDate = registerDate, version = version + 1
          WHERE id = ?`,
        [accessType, access.id],
      );
      return 'changed';
    });
  }

  async impact(idHorse: string): Promise<{ users: number; workouts: number }> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT (SELECT COUNT(*) FROM userhorse WHERE idHorse = ?) AS users,
              (SELECT COUNT(*) FROM workout WHERE idHorse = ? AND status = 1) AS workouts`,
      [idHorse, idHorse],
    );
    return { users: Number(rows[0]?.users ?? 0), workouts: Number(rows[0]?.workouts ?? 0) };
  }

  // 4.6: todo a la vista, en una transacción real, sin depender de las cascadas (los triggers no las ven).
  async deleteHorse(idHorse: string): Promise<Record<string, number> | null> {
    return this.inTransaction(async (connection) => {
      const [found] = await connection.query<RowDataPacket[]>('SELECT id FROM horse WHERE id = ? FOR UPDATE', [idHorse]);
      if (!found[0]) return null;

      const deleted: Record<string, number> = {};
      const run = async (label: string, sql: string, values: unknown[]) => {
        const [result] = await connection.query<ResultSetHeader>(sql, values);
        deleted[label] = (deleted[label] ?? 0) + result.affectedRows;
      };

      // 1. Las bajas: la copia del caballo y una por cada usuario que lo tenía.
      await run(
        'sync_tombstone',
        `INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse, payload)
         SELECT 'horse', id, NULL, id,
                JSON_OBJECT('id', id, 'name', name, 'registrationNumber', registrationNumber, 'gender', gender, 'color', color,
                            'breed', breed, 'sire', sire, 'dame', dame, 'dob', dob, 'weight', weight, 'height', height,
                            'media', media, 'status', status, 'registerDate', registerDate, 'createdBy', createdBy,
                            'updatedBy', updatedBy)
           FROM horse WHERE id = ?`,
        [idHorse],
      );
      await run(
        'sync_tombstone',
        "INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse) SELECT 'horse', idHorse, idUser, idHorse FROM userhorse WHERE idHorse = ?",
        [idHorse],
      );

      // 2. Los trabajos. Con la lista vacía, la parte `IN (...)` no se ejecuta: nunca se rellena con ''.
      const [workoutRows] = await connection.query<RowDataPacket[]>('SELECT id FROM workout WHERE idHorse = ?', [idHorse]);
      const workouts = workoutRows.map((row) => String(row.id));
      if (workouts.length > 0) {
        await run('shareworkout', 'DELETE FROM shareworkout WHERE idWorkout IN (?)', [workouts]);
        await run('userhorseworkout', 'DELETE FROM userhorseworkout WHERE idWorkout IN (?)', [workouts]);
        await run('workouttime', 'DELETE FROM workouttime WHERE idWorkout IN (?)', [workouts]);
        await run('workout', 'DELETE FROM workout WHERE id IN (?)', [workouts]);
      }
      await run('userhorseworkout', 'DELETE FROM userhorseworkout WHERE idHorse = ?', [idHorse]);

      // 3. Las transmisiones.
      await run(
        'workouttimestream',
        'DELETE FROM workouttimestream WHERE idWorkout IN (SELECT id FROM workoutstream WHERE idHorse = ?)',
        [idHorse],
      );
      await run('workoutstream', 'DELETE FROM workoutstream WHERE idHorse = ?', [idHorse]);

      // 4. Los enlaces, los accesos y el caballo.
      await run('sharehorse', 'DELETE FROM sharehorse WHERE idHorse = ?', [idHorse]);
      await run('userhorse', 'DELETE FROM userhorse WHERE idHorse = ?', [idHorse]);
      await run('horse', 'DELETE FROM horse WHERE id = ?', [idHorse]);
      return deleted;
    });
  }

  // 4.7: sin correos, solo cuentas activas, como el API actual.
  async listUsers(idHorse: string): Promise<HorseUser[]> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT uh.idUser, u.firstName, u.lastName, u.profileMedia, uh.accessType,
              UNIX_TIMESTAMP(COALESCE(uh.firstAccessAt, uh.registerDate)) AS firstAccessAtTs,
              UNIX_TIMESTAMP(COALESCE(uh.accessChangedAt, uh.registerDate)) AS accessChangedAtTs
         FROM userhorse uh JOIN user u ON u.id = uh.idUser
        WHERE uh.idHorse = ? AND u.status = 1`,
      [idHorse],
    );
    return rows
      .map((row) => ({
        idUser: String(row.idUser),
        firstName: String(row.firstName ?? ''),
        lastName: String(row.lastName ?? ''),
        profileMedia: parseJson(row.profileMedia),
        accessType: String(row.accessType),
        firstAccessAt: isoFromUnix(row.firstAccessAtTs),
        accessChangedAt: isoFromUnix(row.accessChangedAtTs),
      }))
      .sort(compareUsers);
  }

  // 4.10: en `sharehorse`, para que el panel y la limpieza de cuentas lo sigan viendo. Solo la huella del código.
  async createShareLink(idUser: string, idHorse: string, accessType: GrantableAccess, tokenHash: string): Promise<{ expiresAt: string }> {
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO sharehorse (id, idUser, idHorse, accessType, tokenHash, expiresAt)
       VALUES (?, ?, ?, ?, ?, NOW() + INTERVAL 72 HOUR)`,
      [id, idUser, idHorse, accessType, tokenHash],
    );
    const [rows] = await this.db.query<RowDataPacket[]>('SELECT UNIX_TIMESTAMP(expiresAt) AS expiresAtTs FROM sharehorse WHERE id = ?', [id]);
    return { expiresAt: isoFromUnix(rows[0]?.expiresAtTs) ?? '' };
  }

  async findShareLink(tokenHash: string): Promise<ShareLinkRecord | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT id, idUser, idHorse, accessType, UNIX_TIMESTAMP(expiresAt) AS expiresAtTs, (expiresAt <= NOW()) AS expired
         FROM sharehorse WHERE tokenHash = ? LIMIT 1`,
      [tokenHash],
    );
    const row = rows[0];
    return row ? this.toLink(row) : null;
  }

  // 4.12: solo las filas de la 2.3.1 (sin huella). No vencen.
  async findLegacyShareLink(ref: string): Promise<ShareLinkRecord | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT id, idUser, idHorse, accessType, NULL AS expiresAtTs, 0 AS expired
         FROM sharehorse WHERE id = ? AND tokenHash IS NULL LIMIT 1`,
      [ref],
    );
    const row = rows[0];
    return row ? this.toLink(row) : null;
  }

  // 4.11: se decide con mi acceso bloqueado para escritura. Nunca baja un nivel ni desbloquea.
  async acceptShare(link: ShareLinkRecord, idUser: string, accessType: GrantableAccess): Promise<ShareOutcome> {
    return this.inTransaction(async (connection) => {
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id, accessType FROM userhorse WHERE idUser = ? AND idHorse = ? FOR UPDATE',
        [idUser, link.idHorse],
      );
      const current = rows[0];
      const outcome = shareOutcome(current ? String(current.accessType) : null, accessType);
      if (outcome === 'blocked') return outcome;

      if (outcome === 'new') {
        await connection.query(
          `INSERT INTO userhorse (id, idUser, idHorse, accessType, isNew, isFavorite, createdBy, firstAccessAt)
           VALUES (?, ?, ?, ?, 1, 0, ?, NOW())`,
          [randomUUID(), idUser, link.idHorse, accessType, link.idUser],
        );
      } else if (outcome === 'upgrade' && current) {
        await connection.query(
          `UPDATE userhorse SET accessType = ?, accessChangedAt = NOW(), registerDate = registerDate, version = version + 1
            WHERE id = ?`,
          [accessType, current.id],
        );
      }

      // Mi id en la lista CSV del API actual, si no estaba.
      await connection.query(
        `UPDATE sharehorse
            SET idUserShared = IF(idUserShared IS NULL OR idUserShared = '', ?, CONCAT(idUserShared, ',', ?))
          WHERE id = ? AND (idUserShared IS NULL OR FIND_IN_SET(?, idUserShared) = 0)`,
        [idUser, idUser, link.id, idUser],
      );
      return outcome;
    });
  }

  async changes(idUser: string, after: Cursor | null, limit: number): Promise<ChangeRow[]> {
    const page = after
      ? ` AND (c.at, c.kind, c.id) > (CAST(? AS DATETIME(3)), ?, ?)`
      : '';
    const values: unknown[] = [idUser, idUser, ...(after ? [after.at, after.kind, after.id] : []), limit];
    const [rows] = await this.db.query<RowDataPacket[]>(`${CHANGES}${page} ORDER BY c.at, c.kind, c.id LIMIT ?`, values);
    return rows.map((row) => ({
      kind: row.kind === 'removed' ? 'removed' : 'horse',
      id: String(row.id),
      at: isoFromUnix(row.atTs) ?? '',
      atKey: String(row.atKey),
      idHorse: String(row.idHorse ?? ''),
      reason: row.kind === 'removed' ? (row.entity === 'horse' ? 'horse' : 'access') : null,
    }));
  }

  async horsesFor(idUser: string, idHorses: string[]): Promise<{ horses: HorseRecord[]; access: AccessRecord[] }> {
    // Con la lista vacía no se consulta: nunca `IN ('')`.
    if (idHorses.length === 0) return { horses: [], access: [] };
    const [horses] = await this.db.query<RowDataPacket[]>(`SELECT ${HORSE_COLUMNS} FROM horse h WHERE h.id IN (?)`, [idHorses]);
    const [access] = await this.db.query<RowDataPacket[]>(
      `SELECT ${ACCESS_COLUMNS} FROM userhorse uh WHERE uh.idUser = ? AND uh.idHorse IN (?)`,
      [idUser, idHorses],
    );
    return { horses: horses.map(toHorse), access: access.map(toAccess) };
  }

  private toLink(row: RowDataPacket): ShareLinkRecord {
    return {
      id: String(row.id),
      idUser: String(row.idUser ?? ''),
      idHorse: String(row.idHorse ?? ''),
      accessType: String(row.accessType ?? ''),
      expiresAt: isoFromUnix(row.expiresAtTs),
      expired: Number(row.expired) === 1,
    };
  }

  private async inTransaction<T>(work: (connection: PoolConnection) => Promise<T>): Promise<T> {
    const connection = await this.db.getConnection();
    try {
      await connection.beginTransaction();
      const result = await work(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}
