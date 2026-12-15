import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Db } from '../../core/db.js';
import type { MediaUpdate } from '../horses/horses.model.js';
import {
  ZERO_HORSE,
  type CommentRecord,
  type Cursor,
  type LapRow,
  type LosingViewer,
  type Marks,
  type NoticeSubject,
  type PushTarget,
  type ReceivedRow,
  type ShareLinkRow,
  type WorkoutChangeRow,
  type WorkoutContext,
  type WorkoutFields,
  type WorkoutRecord,
  type WorkoutsStore,
  type WorkoutWrite,
} from './workouts.model.js';

// El caballo del trabajo, solo si es uno de verdad: ni vacío ni el de ceros (04 § 3). Sin fila de `horse`, es «sin caballo».
const HORSE_JOIN = `LEFT JOIN horse h ON h.id = w.idHorse AND w.idHorse NOT IN ('', '${ZERO_HORSE}')
  LEFT JOIN userhorse uh ON uh.idHorse = h.id AND uh.idUser = ?`;

// ¿El trabajo es anterior a una fecha del acceso? Con su desfase (04 § 7.5), en hora exacta: los segundos UTC del trabajo
// (`date − utcOffset`) contra `UNIX_TIMESTAMP` de la fecha del acceso, que la base guarda en su propia zona (EST en el droplet).
// Sin desfase (los viejos y los del API 1), la regla de siempre: la hora del teléfono contra la de la base.
function before(access: string): string {
  return `IF(w.utcOffset IS NULL, w.date < ${access},
      TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', w.date) - w.utcOffset * 60 < UNIX_TIMESTAMP(${access}))`;
}

// Si un acceso deja ver el trabajo (04 § 3): Owner y Trainer, todos; el bloqueado o suspendido, los anteriores a su bloqueo; el
// Guest, desde su entrada. `alias` es la fila de `userhorse`. Las fechas del acceso con COALESCE, para las filas que cree el API
// actual sin los triggers de la 002b.
function accessSees(alias: string): string {
  return `(${alias}.accessType IN ('Owner', 'Trainer')
      OR (${alias}.accessType IN ('Blocked', 'Suspended') AND ${before(`COALESCE(${alias}.accessChangedAt, ${alias}.registerDate)`)})
      OR (${alias}.accessType NOT IN ('Owner', 'Trainer', 'Blocked', 'Suspended') AND NOT ${before(`COALESCE(${alias}.firstAccessAt, ${alias}.registerDate)`)}))`;
}

// Quién ve (04 § 3), con la fecha del trabajo como el API actual (searchWorkouts, línea 514). Lleva un parámetro: el usuario (el
// creador).
const VISIBLE = `w.status = 1 AND (
    (h.id IS NULL AND w.createdBy = ?)
    OR (uh.id IS NOT NULL AND ${accessSees('uh')})
  )`;

// 4.2b: ¿el usuario `a.idUser` vería el trabajo `w` en el caballo del parámetro? Lleva un parámetro: el caballo.
const SEES_IN = `EXISTS (SELECT 1 FROM userhorse s WHERE s.idHorse = ? AND s.idUser = a.idUser AND ${accessSees('s')})`;

// 4.2b: los usuarios del caballo de antes que lo ven y con el nuevo ya no. Parámetros: el de antes, el trabajo, el de antes y el
// nuevo.
const LOSING = `SELECT a.idUser FROM workout w JOIN (SELECT DISTINCT idUser FROM userhorse WHERE idHorse = ?) a
  WHERE w.id = ? AND ${SEES_IN} AND NOT ${SEES_IN}`;

const WORKOUT_COLUMNS = `w.id, w.idHorse, DATE_FORMAT(w.date, '%Y-%m-%dT%H:%i:%s') AS date, w.utcOffset, w.trainer, w.jockey, w.racecourse, w.surface,
  w.distance, w.workoutType, w.workoutTime, w.trackCondition, w.weatherData, w.media, w.customColor, w.isCalendar, w.comments,
  w.isVisibleComments, w.status, w.sessionId, w.actualDistanceFurlongs, UNIX_TIMESTAMP(w.registerDate) AS registerDateTs,
  w.createdBy, w.updatedBy, w.version, UNIX_TIMESTAMP(w.updatedAt) AS updatedAtTs,
  (SELECT TRIM(CONCAT(COALESCE(cu.firstName, ''), ' ', COALESCE(cu.lastName, ''))) FROM user cu WHERE cu.id = w.createdBy) AS createdByName`;

// Los cambios de un usuario (4.1): trabajos y comentarios que ve, y sus bajas. La hora de un trabajo es la mayor de la del
// trabajo, la de mi acceso (cuando mi ventana crece) y la de mis marcas. Margen de 2 segundos, como Caballos.
const CHANGES = `SELECT c.kind, c.id, c.idWorkout, c.entity, c.entityId, UNIX_TIMESTAMP(c.at) AS atTs,
    DATE_FORMAT(c.at, '%Y-%m-%d %H:%i:%s.%f') AS atKey
  FROM (
    SELECT 'workout' AS kind, w.id AS id, w.id AS idWorkout, NULL AS entity, NULL AS entityId,
           GREATEST(w.updatedAt, COALESCE(uh.updatedAt, w.updatedAt), COALESCE(m.at, w.updatedAt)) AS at
      FROM workout w ${HORSE_JOIN}
      LEFT JOIN (SELECT idWorkout, MAX(updatedAt) AS at FROM userhorseworkout WHERE idUser = ? GROUP BY idWorkout) m ON m.idWorkout = w.id
     WHERE ${VISIBLE}
    UNION ALL
    SELECT 'comment', wc.id, wc.idWorkout, NULL, NULL, GREATEST(wc.updatedAt, COALESCE(uh.updatedAt, wc.updatedAt))
      FROM workoutcomment wc JOIN workout w ON w.id = wc.idWorkout ${HORSE_JOIN}
     WHERE ${VISIBLE}
    UNION ALL
    SELECT 'removed', LPAD(t.id, 20, '0'),
           IF(t.entity = 'workout', t.entityId, JSON_UNQUOTE(JSON_EXTRACT(t.payload, '$.idWorkout'))), t.entity, t.entityId, t.deletedAt
      FROM sync_tombstone t
     WHERE t.idUser = ? AND t.entity IN ('workout', 'workoutcomment')
  ) c
  WHERE c.at < NOW(3) - INTERVAL 2 SECOND`;

const DUPLICATE = 'ER_DUP_ENTRY';

function isoFromUnix(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return new Date(Math.round(Number(value) * 1000)).toISOString();
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toWorkout(row: RowDataPacket): WorkoutRecord {
  return {
    id: String(row.id),
    idHorse: String(row.idHorse ?? ''),
    date: row.date ?? null,
    utcOffset: row.utcOffset === null || row.utcOffset === undefined ? null : Number(row.utcOffset),
    trainer: String(row.trainer ?? ''),
    jockey: String(row.jockey ?? ''),
    racecourse: String(row.racecourse ?? ''),
    surface: String(row.surface ?? ''),
    distance: String(row.distance ?? ''),
    workoutType: String(row.workoutType ?? ''),
    workoutTime: String(row.workoutTime ?? ''),
    trackCondition: row.trackCondition ?? null,
    weatherData: parseJson(row.weatherData),
    media: parseJson(row.media),
    customColor: String(row.customColor ?? ''),
    isCalendar: Number(row.isCalendar ?? 0),
    comments: String(row.comments ?? ''),
    isVisibleComments: Number(row.isVisibleComments ?? 0),
    status: Number(row.status ?? 1),
    sessionId: row.sessionId ?? null,
    actualDistanceFurlongs: row.actualDistanceFurlongs === null || row.actualDistanceFurlongs === undefined ? null : Number(row.actualDistanceFurlongs),
    registerDate: isoFromUnix(row.registerDateTs),
    createdBy: String(row.createdBy ?? ''),
    updatedBy: String(row.updatedBy ?? ''),
    version: Number(row.version),
    updatedAt: isoFromUnix(row.updatedAtTs) ?? '',
    createdByName: String(row.createdByName ?? ''),
  };
}

function toComment(row: RowDataPacket): CommentRecord {
  return {
    id: String(row.id),
    idWorkout: String(row.idWorkout),
    idUser: String(row.idUser),
    comments: String(row.comments ?? ''),
    isVisibleComments: Number(row.isVisibleComments ?? 0),
    updatedAt: isoFromUnix(row.updatedAtTs) ?? '',
    firstName: String(row.firstName ?? '').trim(),
    lastName: String(row.lastName ?? '').trim(),
  };
}

function isDuplicate(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === DUPLICATE;
}

// Las columnas que escribe el teléfono, como valores de la base. El clima va como texto JSON.
function columnValue(field: string, value: unknown): unknown {
  if (field === 'weatherData') return value === null || value === undefined ? null : JSON.stringify(value);
  return value;
}

export class WorkoutsRepository implements WorkoutsStore {
  constructor(private readonly db: Db) {}

  async context(idUser: string, idWorkout: string): Promise<WorkoutContext | null> {
    return (await this.contextsOf(idUser, [idWorkout], false))[0] ?? null;
  }

  async contexts(idUser: string, idWorkouts: string[]): Promise<WorkoutContext[]> {
    // Con la lista vacía no se consulta: nunca `IN ('')`.
    if (idWorkouts.length === 0) return [];
    return this.contextsOf(idUser, idWorkouts, true);
  }

  async horseAccess(idUser: string, idHorse: string): Promise<{ exists: boolean; accessType: string | null }> {
    if (idHorse === ZERO_HORSE) return { exists: false, accessType: null };
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT h.id, uh.accessType FROM horse h LEFT JOIN userhorse uh ON uh.idHorse = h.id AND uh.idUser = ? WHERE h.id = ?',
      [idUser, idHorse],
    );
    return { exists: rows.length > 0, accessType: rows[0]?.accessType ?? null };
  }

  // 4.2: el trabajo, sus lapsos y el reparto de `userhorseworkout`, en una transacción real.
  async createWorkout(idUser: string, idWorkout: string, write: WorkoutWrite): Promise<boolean> {
    try {
      await this.inTransaction(async (connection) => {
        const fields = Object.entries(write.fields).filter(([, value]) => value !== undefined);
        const columns = ['id', 'idHorse', 'createdBy', 'updatedBy', 'workoutTime', ...fields.map(([field]) => field)];
        const values = [idWorkout, write.idHorse ?? '', idUser, idUser, write.workoutTime ?? '', ...fields.map(([field, value]) => columnValue(field, value))];
        await connection.query(`INSERT INTO workout (${columns.join(', ')}) VALUES (?)`, [values]);
        await this.insertLaps(connection, idWorkout, write);
        await this.shareWithHorse(connection, idUser, idWorkout, write.idHorse ?? '');
      });
      return true;
    } catch (error) {
      if (isDuplicate(error)) return false;
      throw error;
    }
  }

  // 4.2: solo lo que vino, con `WHERE version = baseVersion`. Con la 003b, el trigger sube la versión; sin ella, este UPDATE.
  async updateWorkout(idUser: string, idWorkout: string, baseVersion: number, write: WorkoutWrite): Promise<boolean> {
    return this.inTransaction(async (connection) => {
      const sets = ['updatedBy = ?', 'version = version + 1'];
      const values: unknown[] = [idUser];
      const fields = write.takeover ? await this.takeOver(connection, idUser, idWorkout, baseVersion, write.fields) : write.fields;
      if (fields === null) return false;
      if (write.takeover) {
        sets.push('createdBy = ?');
        values.push(idUser);
      }
      for (const [field, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        sets.push(`${field} = ?`);
        values.push(columnValue(field, value));
      }
      if (write.idHorse !== undefined) {
        sets.push('idHorse = ?');
        values.push(write.idHorse);
      }
      if (write.workoutTime !== undefined) {
        sets.push('workoutTime = ?');
        values.push(write.workoutTime);
      }
      const [result] = await connection.query<ResultSetHeader>(`UPDATE workout SET ${sets.join(', ')} WHERE id = ? AND version = ?`, [
        ...values,
        idWorkout,
        baseVersion,
      ]);
      if (result.affectedRows === 0) return false;
      await this.insertLaps(connection, idWorkout, write);
      if (write.fromHorse) {
        // 4.2b, cambiar de caballo: una baja para cada uno que deja de verlo, así su teléfono lo quita; y fuera sus filas de
        // `userhorseworkout` si no tiene acceso al caballo nuevo. Va antes del reparto, que pasa las demás al caballo nuevo.
        const [from, to] = [write.fromHorse, write.idHorse ?? ''];
        await connection.query(
          `INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse)
           SELECT 'workout', w.id, a.idUser, ? FROM workout w JOIN (SELECT DISTINCT idUser FROM userhorse WHERE idHorse = ?) a
            WHERE w.id = ? AND ${SEES_IN} AND NOT ${SEES_IN}`,
          [from, from, idWorkout, from, to],
        );
        await connection.query(
          `DELETE FROM userhorseworkout
            WHERE idWorkout = ?
              AND idUser IN (SELECT idUser FROM (SELECT DISTINCT idUser FROM userhorse WHERE idHorse = ?) a)
              AND idUser NOT IN (SELECT idUser FROM (SELECT DISTINCT idUser FROM userhorse WHERE idHorse = ?) b)`,
          [idWorkout, from, to],
        );
      }
      if (write.idHorse) {
        // Asignar o cambiar el caballo: las filas que quedan pasan al caballo y se suman los usuarios que faltan, como el API actual.
        await connection.query('UPDATE userhorseworkout SET idHorse = ? WHERE idWorkout = ?', [write.idHorse, idWorkout]);
        await this.shareWithHorse(connection, idUser, idWorkout, write.idHorse);
      }
      return true;
    });
  }

  // 4.2c: el agendado pasa a ser de quien lo cronometró. El comentario de quien agendó se queda como suyo, en `workoutcomment`, con
  // su visibilidad. El mío, si ya había comentado, pasa al trabajo (salvo que mande otro, que lo reemplaza: uno por persona).
  // Devuelve los campos con el comentario que queda, o null si alguien escribió antes.
  private async takeOver(
    connection: PoolConnection,
    idUser: string,
    idWorkout: string,
    baseVersion: number,
    fields: WorkoutFields,
  ): Promise<WorkoutFields | null> {
    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT createdBy, comments, isVisibleComments FROM workout WHERE id = ? AND version = ? FOR UPDATE',
      [idWorkout, baseVersion],
    );
    const before = rows[0];
    if (!before) return null;
    const [own] = await connection.query<RowDataPacket[]>(
      'SELECT id, comments, isVisibleComments FROM workoutcomment WHERE idWorkout = ? AND idUser = ? FOR UPDATE',
      [idWorkout, idUser],
    );
    if (String(before.comments ?? '').trim() !== '') {
      // De la tabla `user`: un creador cuya cuenta ya no existe no puede tener comentario (llave foránea).
      await connection.query(
        `INSERT INTO workoutcomment (id, idWorkout, idUser, comments, isVisibleComments)
         SELECT UUID(), ?, u.id, ?, ? FROM user u WHERE u.id = ?
         ON DUPLICATE KEY UPDATE comments = VALUES(comments), isVisibleComments = VALUES(isVisibleComments)`,
        [idWorkout, before.comments, Number(before.isVisibleComments ?? 0), before.createdBy],
      );
    }
    const mine = own[0];
    if (mine) await this.removeComment(connection, idWorkout, String(mine.id));
    const sent = String(fields.comments ?? '').trim() !== '';
    return {
      ...fields,
      comments: sent ? fields.comments : (mine?.comments ?? ''),
      isVisibleComments: sent ? (fields.isVisibleComments ?? 0) : Number(mine?.isVisibleComments ?? 0),
    };
  }

  // 4.2b: quién deja de verlo, con la cuenta activa, para la hoja de confirmar.
  async losingViewers(idWorkout: string, fromHorse: string, toHorse: string): Promise<LosingViewer[]> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT u.id AS idUser, u.firstName, u.lastName FROM user u JOIN (${LOSING}) l ON l.idUser = u.id
        WHERE u.status = 1 ORDER BY u.firstName, u.lastName, u.id`,
      [fromHorse, idWorkout, fromHorse, toHorse],
    );
    return rows.map((row) => ({ idUser: String(row.idUser), firstName: String(row.firstName ?? '').trim(), lastName: String(row.lastName ?? '').trim() }));
  }

  // 4.6: la lista de archivos, con la fila bloqueada mientras se decide.
  async updateMedia(idUser: string, idWorkout: string, update: MediaUpdate): Promise<boolean> {
    return this.inTransaction(async (connection) => {
      const [rows] = await connection.query<RowDataPacket[]>('SELECT media FROM workout WHERE id = ? FOR UPDATE', [idWorkout]);
      if (rows.length === 0) return false;
      const next = update(parseJson(rows[0]!.media));
      if (next === null) return false;
      await connection.query('UPDATE workout SET media = ?, updatedBy = ?, version = version + 1 WHERE id = ?', [
        JSON.stringify(next),
        idUser,
        idWorkout,
      ]);
      return true;
    });
  }

  // 4.3: escribe en todas mis filas de ese trabajo (hay repetidas); si no tengo ninguna, crea una.
  // Una sola ida si ya tengo fila (lo normal). Sin fila (un trabajo sin caballo ajeno, o una fila perdida), se inserta solo si sigue
  // sin haber ninguna: dos toques a la vez no la duplican.
  async setMarks(idUser: string, idWorkout: string, marks: { isFavorite?: boolean; isNew?: boolean }): Promise<void> {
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
    // mysql2 conecta con FOUND_ROWS: `affectedRows` cuenta las filas encontradas, aunque el valor no cambie.
    const [updated] = await this.db.query<ResultSetHeader>(
      `UPDATE userhorseworkout SET ${sets.join(', ')} WHERE idUser = ? AND idWorkout = ?`,
      [...values, idUser, idWorkout],
    );
    if (updated.affectedRows > 0) return;
    await this.db.query(
      `INSERT INTO userhorseworkout (id, idUser, idHorse, idWorkout, isNew, isFavorite)
       SELECT UUID(), ?, IF(h.id IS NULL, '', h.id), w.id, ?, ?
         FROM workout w LEFT JOIN horse h ON h.id = w.idHorse AND w.idHorse NOT IN ('', '${ZERO_HORSE}')
        WHERE w.id = ? AND NOT EXISTS (SELECT 1 FROM userhorseworkout x WHERE x.idUser = ? AND x.idWorkout = ?)`,
      [idUser, marks.isNew ? 1 : 0, marks.isFavorite ? 1 : 0, idWorkout, idUser, idWorkout],
    );
  }

  async findComment(idWorkout: string, idUser: string): Promise<CommentRecord | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT wc.id, wc.idWorkout, wc.idUser, wc.comments, wc.isVisibleComments, UNIX_TIMESTAMP(wc.updatedAt) AS updatedAtTs, u.firstName, u.lastName
         FROM workoutcomment wc LEFT JOIN user u ON u.id = wc.idUser WHERE wc.idWorkout = ? AND wc.idUser = ?`,
      [idWorkout, idUser],
    );
    return rows[0] ? toComment(rows[0]) : null;
  }

  // 4.4: uno por persona. Se busca por (trabajo, usuario), nunca por el id: un id repetido no pisa el comentario de otro.
  async putComment(idWorkout: string, idUser: string, id: string, comments: string, isVisibleComments: number): Promise<void> {
    await this.inTransaction(async (connection) => {
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM workoutcomment WHERE idWorkout = ? AND idUser = ? FOR UPDATE',
        [idWorkout, idUser],
      );
      if (rows.length > 0) {
        await connection.query('UPDATE workoutcomment SET comments = ?, isVisibleComments = ? WHERE idWorkout = ? AND idUser = ?', [
          comments,
          isVisibleComments,
          idWorkout,
          idUser,
        ]);
        return;
      }
      await connection.query('INSERT INTO workoutcomment (id, idWorkout, idUser, comments, isVisibleComments) VALUES (?, ?, ?, ?, ?)', [
        id,
        idWorkout,
        idUser,
        comments,
        isVisibleComments,
      ]);
    });
  }

  // 4.4: la baja va a quienes ven el trabajo (los del caballo y el creador), con el trabajo en la copia.
  async deleteComment(idWorkout: string, idUser: string): Promise<boolean> {
    return this.inTransaction(async (connection) => {
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM workoutcomment WHERE idWorkout = ? AND idUser = ? FOR UPDATE',
        [idWorkout, idUser],
      );
      const found = rows[0];
      if (!found) return false;
      await this.removeComment(connection, idWorkout, String(found.id));
      return true;
    });
  }

  // Quita un comentario con su baja para quienes ven el trabajo.
  private async removeComment(connection: PoolConnection, idWorkout: string, id: string): Promise<void> {
    await connection.query(
      `INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse, payload)
       SELECT 'workoutcomment', ?, viewers.idUser, NULLIF(w.idHorse, ''), JSON_OBJECT('idWorkout', w.id)
         FROM workout w
         JOIN (SELECT uh.idUser FROM userhorse uh JOIN workout x ON x.idHorse = uh.idHorse WHERE x.id = ?
               UNION SELECT createdBy FROM workout WHERE id = ?) viewers
        WHERE w.id = ?`,
      [id, idWorkout, idWorkout, idWorkout],
    );
    await connection.query('DELETE FROM workoutcomment WHERE id = ?', [id]);
  }

  // 4.5: la baja con la copia del trabajo y sus lapsos, una por cada usuario que lo veía; después el trabajo. Los lapsos y los
  // comentarios se van por la cascada, así la copia los alcanza a leer (y el trigger de la 003b también).
  async deleteWorkout(idWorkout: string): Promise<Record<string, number> | null> {
    return this.inTransaction(async (connection) => {
      const [found] = await connection.query<RowDataPacket[]>('SELECT id FROM workout WHERE id = ? FOR UPDATE', [idWorkout]);
      if (!found[0]) return null;
      const deleted: Record<string, number> = {};
      const run = async (label: string, sql: string, values: unknown[]) => {
        const [result] = await connection.query<ResultSetHeader>(sql, values);
        deleted[label] = (deleted[label] ?? 0) + result.affectedRows;
      };
      await run(
        'sync_tombstone',
        `INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse, payload)
         SELECT 'workout', w.id, NULL, NULLIF(w.idHorse, ''),
                JSON_OBJECT('id', w.id, 'idHorse', w.idHorse, 'date', w.date, 'utcOffset', w.utcOffset, 'trainer', w.trainer, 'jockey', w.jockey,
                            'racecourse', w.racecourse, 'surface', w.surface, 'distance', w.distance, 'workoutType', w.workoutType,
                            'workoutTime', w.workoutTime, 'speed', w.speed, 'trackCondition', w.trackCondition,
                            'weatherData', w.weatherData, 'media', w.media, 'customColor', w.customColor, 'isCalendar', w.isCalendar,
                            'comments', w.comments, 'isVisibleComments', w.isVisibleComments, 'status', w.status,
                            'registerDate', w.registerDate, 'createdBy', w.createdBy, 'updatedBy', w.updatedBy,
                            'sessionId', w.sessionId, 'actualDistanceFurlongs', w.actualDistanceFurlongs,
                            'laps', (SELECT JSON_ARRAYAGG(JSON_OBJECT('id', t.id, 'lap', t.lap, 'time', t.time, 'total', t.total))
                                       FROM workouttime t WHERE t.idWorkout = w.id))
           FROM workout w WHERE w.id = ?`,
        [idWorkout],
      );
      await run(
        'sync_tombstone',
        `INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse)
         SELECT 'workout', w.id, viewers.idUser, NULLIF(w.idHorse, '')
           FROM workout w
           JOIN (SELECT uh.idUser FROM userhorse uh JOIN workout x ON x.idHorse = uh.idHorse WHERE x.id = ?
                 UNION SELECT createdBy FROM workout WHERE id = ?) viewers
          WHERE w.id = ? AND viewers.idUser <> ''`,
        [idWorkout, idWorkout, idWorkout],
      );
      // Lo recibido por sus enlaces (4.7b), antes que los enlaces.
      await run('workout_received', 'DELETE FROM workout_received WHERE idWorkout = ?', [idWorkout]);
      await run('shareworkout', 'DELETE FROM shareworkout WHERE idWorkout = ?', [idWorkout]);
      await run('userhorseworkout', 'DELETE FROM userhorseworkout WHERE idWorkout = ?', [idWorkout]);
      await run('workout', 'DELETE FROM workout WHERE id = ?', [idWorkout]);
      return deleted;
    });
  }

  async changes(idUser: string, after: Cursor | null, limit: number): Promise<WorkoutChangeRow[]> {
    const page = after ? ' AND (c.at, c.kind, c.id) > (CAST(? AS DATETIME(3)), ?, ?)' : '';
    // En el orden de los «?»: trabajos (acceso, marcas, creador), comentarios (acceso, creador) y bajas.
    const values: unknown[] = [idUser, idUser, idUser, idUser, idUser, idUser, ...(after ? [after.at, after.kind, after.id] : []), limit];
    const [rows] = await this.db.query<RowDataPacket[]>(`${CHANGES}${page} ORDER BY c.at, c.kind, c.id LIMIT ?`, values);
    return rows.map((row) => ({
      kind: row.kind as WorkoutChangeRow['kind'],
      id: String(row.id),
      at: isoFromUnix(row.atTs) ?? '',
      atKey: String(row.atKey),
      idWorkout: String(row.idWorkout ?? ''),
      reason: row.kind === 'removed' ? (row.entity === 'workout' ? 'workout' : 'comment') : null,
      // La baja de un comentario dice cuál: sin esto, el teléfono no sabría cuál quitar (8-Dic, al construir la app).
      idComment: row.kind === 'removed' && row.entity !== 'workout' ? String(row.entityId ?? '') : null,
    }));
  }

  async comments(ids: string[]): Promise<CommentRecord[]> {
    if (ids.length === 0) return [];
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT wc.id, wc.idWorkout, wc.idUser, wc.comments, wc.isVisibleComments, UNIX_TIMESTAMP(wc.updatedAt) AS updatedAtTs, u.firstName, u.lastName
         FROM workoutcomment wc LEFT JOIN user u ON u.id = wc.idUser WHERE wc.id IN (?)`,
      [ids],
    );
    return rows.map(toComment);
  }

  // El trabajo con mi nivel, si lo veo, sus lapsos y mis marcas. `onlyVisible` para /sync/changes.
  // Las tres consultas van a la vez: los ids ya se conocen, y cada ida a la base cuenta (04, sección 10, tiempos). Los lapsos y las
  // marcas de un trabajo que no se ve se leen de más y se descartan abajo.
  // 4.2, el aviso. El trabajo con su caballo y el nombre de quien lo hizo (API 1: getUserInfo y getHorseName).
  async noticeSubject(idActor: string, idWorkout: string): Promise<NoticeSubject | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT w.id, DATE_FORMAT(w.date, '%Y-%m-%dT%H:%i:%s') AS date, w.utcOffset, IF(h.id IS NULL, '', h.id) AS idHorse, h.name AS horseName, w.media,
              TRIM(CONCAT(COALESCE(u.firstName, ''), ' ', COALESCE(u.lastName, ''))) AS actorName
         FROM workout w
         LEFT JOIN horse h ON h.id = w.idHorse AND w.idHorse NOT IN ('', '${ZERO_HORSE}')
         LEFT JOIN user u ON u.id = ?
        WHERE w.id = ?`,
      [idActor, idWorkout],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      idWorkout: String(row.id),
      date: String(row.date ?? ''),
      utcOffset: row.utcOffset === null || row.utcOffset === undefined ? null : Number(row.utcOffset),
      idHorse: String(row.idHorse ?? ''),
      horseName: row.horseName === null || row.horseName === undefined ? null : String(row.horseName),
      media: row.media,
      actorName: String(row.actorName ?? ''),
    };
  }

  // Quienes ven el trabajo (04 § 3), con la cuenta activa, menos quien lo hizo. El API 1 avisaba a todos los del caballo, también
  // al bloqueado y al Guest que no lo ve. Sin caballo, a nadie: solo lo ve su creador.
  async noticeRecipients(idActor: string, idWorkout: string): Promise<string[]> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT DISTINCT uh.idUser
         FROM workout w
         JOIN horse h ON h.id = w.idHorse AND w.idHorse NOT IN ('', '${ZERO_HORSE}')
         JOIN userhorse uh ON uh.idHorse = h.id
         JOIN user u ON u.id = uh.idUser AND u.status = 1
        WHERE w.id = ? AND uh.idUser <> ? AND ${VISIBLE}`,
      [idWorkout, idActor, idActor],
    );
    return rows.map((row) => String(row.idUser));
  }

  // Una fila por destinatario, como saveNotificationToDatabase del API 1: la 2.3.1 las lee en su lista de notificaciones. Todas
  // con el mismo `idNotification`, que también va en el push: tocarlo marca leída la fila de quien lo toca (08-AVISOS, § 4).
  async saveNotices(idUsers: string[], idNotification: string, title: string, body: string, payload: string): Promise<void> {
    if (idUsers.length === 0) return;
    await this.db.query(
      `INSERT INTO notification (idUser, idNotification, title, body, payload, token, registerDate, lastAccessDate, status)
       SELECT u.id, ?, ?, ?, ?, '', NOW(), NOW(), 0 FROM user u WHERE u.id IN (?)`,
      [idNotification, title, body, payload, idUsers],
    );
  }

  // Una fila por teléfono, con los avisos sin leer de su usuario (los mismos que cuenta la bandeja). Un token en dos cuentas no
  // recibe el aviso dos veces.
  async pushTargets(idUsers: string[]): Promise<PushTarget[]> {
    if (idUsers.length === 0) return [];
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT t.token, COALESCE(n.unread, 0) AS unread
         FROM usertoken t
         LEFT JOIN (SELECT idUser, COUNT(*) AS unread FROM notification
                     WHERE idUser IN (?) AND status = 0 AND archivedAt IS NULL GROUP BY idUser) n ON n.idUser = t.idUser
        WHERE t.idUser IN (?) AND t.tokenType = 'fcm'`,
      [idUsers, idUsers],
    );
    // Aquí y no en la consulta: la columna no distingue mayúsculas, y los tokens sí.
    const byToken = new Map<string, number>();
    for (const row of rows) byToken.set(String(row.token), Math.max(byToken.get(String(row.token)) ?? 0, Number(row.unread)));
    return [...byToken].map(([token, unread]) => ({ token, unread }));
  }

  // 4.7: el enlace por su huella. `shareBasicI` va siempre en 1 y `idUserShared` vacío, como los deja la 2.3.1.
  async findShareLink(tokenHash: string): Promise<ShareLinkRow | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT id, idUser, idWorkout, tokenHash, sharePhoto, shareVideo, shareAudio, shareMoreI,
              DATE_FORMAT(registerDate, '%Y-%m-%dT%H:%i:%s') AS registerDate
         FROM shareworkout WHERE tokenHash = ? LIMIT 1`,
      [tokenHash],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      idUser: String(row.idUser),
      idWorkout: String(row.idWorkout),
      tokenHash: String(row.tokenHash),
      sharePhoto: Number(row.sharePhoto),
      shareVideo: Number(row.shareVideo),
      shareAudio: Number(row.shareAudio),
      shareMoreI: Number(row.shareMoreI),
      registerDate: String(row.registerDate),
    };
  }

  // La huella es única: si dos toques llegan a la vez, el segundo no inserta y los dos devuelven el mismo enlace.
  async createShareLink(row: Omit<ShareLinkRow, 'registerDate'>): Promise<void> {
    await this.db.query(
      `INSERT IGNORE INTO shareworkout (id, idUser, idWorkout, surfaceUrl, sharePhoto, shareVideo, shareAudio, shareBasicI, shareMoreI, idUserShared, tokenHash)
       VALUES (?, ?, ?, '', ?, ?, ?, 1, ?, '', ?)`,
      [row.id, row.idUser, row.idWorkout, row.sharePhoto, row.shareVideo, row.shareAudio, row.shareMoreI, row.tokenHash],
    );
  }

  async sharer(idUser: string): Promise<{ firstName: string; lastName: string; status: number } | null> {
    const [rows] = await this.db.query<RowDataPacket[]>('SELECT firstName, lastName, status FROM user WHERE id = ?', [idUser]);
    const row = rows[0];
    return row ? { firstName: String(row.firstName ?? ''), lastName: String(row.lastName ?? ''), status: Number(row.status) } : null;
  }

  // Los datos del caballo que la página pública puede mostrar: los «datos del caballo» de la 2.3.1, sin fotos ni notas.
  async publicHorse(idHorse: string): Promise<Record<string, unknown> | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      "SELECT name, breed, gender, color, DATE_FORMAT(dob, '%Y-%m-%d') AS dob, sire, dame FROM horse WHERE id = ?",
      [idHorse],
    );
    return rows[0] ? { ...rows[0] } : null;
  }

  // 4.7b: solo las filas cuyo enlace sigue existiendo.
  async receivedRows(idUser: string, idWorkout?: string): Promise<ReceivedRow[]> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT s.id, s.idUser, s.idWorkout, s.tokenHash, s.sharePhoto, s.shareVideo, s.shareAudio, s.shareMoreI,
              DATE_FORMAT(s.registerDate, '%Y-%m-%dT%H:%i:%s') AS registerDate, r.isFavorite,
              DATE_FORMAT(r.createdAt, '%Y-%m-%dT%H:%i:%s.%f') AS createdAt
         FROM workout_received r JOIN shareworkout s ON s.id = r.idShare
        WHERE r.idUser = ?${idWorkout === undefined ? '' : ' AND r.idWorkout = ?'}
        ORDER BY r.createdAt, s.id`,
      idWorkout === undefined ? [idUser] : [idUser, idWorkout],
    );
    return rows.map((row) => ({
      link: {
        id: String(row.id),
        idUser: String(row.idUser),
        idWorkout: String(row.idWorkout),
        tokenHash: String(row.tokenHash ?? ''),
        sharePhoto: Number(row.sharePhoto),
        shareVideo: Number(row.shareVideo),
        shareAudio: Number(row.shareAudio),
        shareMoreI: Number(row.shareMoreI),
        registerDate: String(row.registerDate ?? ''),
      },
      isFavorite: Number(row.isFavorite),
      createdAt: String(row.createdAt),
    }));
  }

  async addReceived(idUser: string, link: ShareLinkRow): Promise<void> {
    await this.db.query('INSERT IGNORE INTO workout_received (idUser, idShare, idWorkout) VALUES (?, ?, ?)', [idUser, link.id, link.idWorkout]);
  }

  async removeReceived(idUser: string, idWorkout: string): Promise<number> {
    const [result] = await this.db.query<ResultSetHeader>('DELETE FROM workout_received WHERE idUser = ? AND idWorkout = ?', [idUser, idWorkout]);
    return result.affectedRows;
  }

  async setReceivedFavorite(idUser: string, idWorkout: string, isFavorite: boolean): Promise<void> {
    await this.db.query('UPDATE workout_received SET isFavorite = ? WHERE idUser = ? AND idWorkout = ?', [isFavorite ? 1 : 0, idUser, idWorkout]);
  }

  private async contextsOf(idUser: string, ids: string[], onlyVisible: boolean): Promise<WorkoutContext[]> {
    const [[rows], [lapRows], [markRows]] = await Promise.all([
      this.db.query<RowDataPacket[]>(
        `SELECT ${WORKOUT_COLUMNS}, uh.accessType, (h.id IS NULL) AS horseless, (${VISIBLE}) AS visible
           FROM workout w ${HORSE_JOIN}
          WHERE w.id IN (?)${onlyVisible ? ` AND ${VISIBLE}` : ''}`,
        [idUser, idUser, ids, ...(onlyVisible ? [idUser] : [])],
      ),
      this.db.query<RowDataPacket[]>('SELECT id, idWorkout, lap, time, total FROM workouttime WHERE idWorkout IN (?)', [ids]),
      // Mis marcas: la fila más reciente de cada trabajo (hay repetidas).
      this.db.query<RowDataPacket[]>(
        `SELECT idWorkout, isFavorite, isNew FROM userhorseworkout WHERE idUser = ? AND idWorkout IN (?)
          ORDER BY updatedAt DESC, registerDate DESC`,
        [idUser, ids],
      ),
    ]);
    if (rows.length === 0) return [];
    const laps = new Map<string, LapRow[]>();
    for (const row of lapRows) {
      const list = laps.get(String(row.idWorkout)) ?? [];
      list.push({ id: String(row.id), lap: String(row.lap ?? ''), time: String(row.time ?? ''), total: String(row.total ?? '') });
      laps.set(String(row.idWorkout), list);
    }
    const marks = new Map<string, Marks>();
    for (const row of markRows) {
      if (!marks.has(String(row.idWorkout))) marks.set(String(row.idWorkout), { isFavorite: Number(row.isFavorite), isNew: Number(row.isNew) });
    }
    return rows.map((row) => ({
      workout: toWorkout(row),
      laps: laps.get(String(row.id)) ?? [],
      marks: marks.get(String(row.id)) ?? null,
      accessType: row.accessType ?? null,
      horseless: Number(row.horseless) === 1,
      visible: Number(row.visible) === 1,
    }));
  }

  private async insertLaps(connection: PoolConnection, idWorkout: string, write: WorkoutWrite): Promise<void> {
    if (!write.laps || write.laps.length === 0) return;
    await connection.query('INSERT INTO workouttime (id, idWorkout, lap, time, total) VALUES ?', [
      write.laps.map((lap) => [lap.id, idWorkout, lap.lap, lap.time, lap.total]),
    ]);
  }

  // El reparto de `userhorseworkout`: una fila por usuario del caballo y el creador, **una sola vez** cada uno (el API actual
  // repite al creador, 04 § 6.3). «Nuevo» para todos menos el creador. Sin caballo, solo el creador.
  private async shareWithHorse(connection: PoolConnection, idUser: string, idWorkout: string, idHorse: string): Promise<void> {
    const realHorse = idHorse !== '' && idHorse !== ZERO_HORSE;
    await connection.query(
      `INSERT INTO userhorseworkout (id, idUser, idHorse, idWorkout, isNew, isFavorite)
       SELECT UUID(), people.idUser, ?, ?, IF(people.idUser = ?, 0, 1), 0
         FROM (SELECT idUser FROM userhorse WHERE idHorse = ? AND ? UNION SELECT ?) people
        WHERE NOT EXISTS (SELECT 1 FROM userhorseworkout x WHERE x.idWorkout = ? AND x.idUser = people.idUser)`,
      [realHorse ? idHorse : '', idWorkout, idUser, idHorse, realHorse ? 1 : 0, idUser, idWorkout],
    );
    // Como el API actual: quien crea en un caballo deja de verlo como «Nuevo». Solo si hace falta, para no mover su versión.
    if (realHorse) {
      await connection.query('UPDATE userhorse SET isNew = 0, registerDate = registerDate WHERE idUser = ? AND idHorse = ? AND isNew <> 0', [
        idUser,
        idHorse,
      ]);
    }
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
