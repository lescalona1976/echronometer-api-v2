import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Db } from '../../core/db.js';
import {
  LIVE_TIMEOUT_SECONDS,
  MAX_LIVE_FILES,
  VIEWER_SECONDS,
  type LiveEndReason,
  type LiveFile,
  type LiveHorse,
  type LiveHorseInput,
  type LiveRecipient,
  type LiveRecord,
  type LiveSnapshot,
  type LiveStore,
  type SaveResult,
} from './live.model.js';

// Quien ve un caballo en vivo: Owner, Trainer y Guest. El bloqueado y el suspendido, no. `alias` es la fila de `userhorse`.
const watches = (alias: string) => `${alias}.accessType NOT IN ('Blocked', 'Suspended')`;

// La falta de señal la mide la base, con su propio reloj.
const LIVE_COLUMNS = `l.id, l.createdBy, l.seq, l.phase, l.distance, l.surface, l.customColor, l.elapsedMs, l.laps, l.weatherData, l.comments,
  l.isVisibleComments, UNIX_TIMESTAMP(l.registerDate) AS registerDateTs, UNIX_TIMESTAMP(l.endedAt) AS endedAtTs, l.endReason,
  TIMESTAMPDIFF(MICROSECOND, l.receivedAt, NOW(3)) DIV 1000 AS signalAgeMs,
  (SELECT TRIM(CONCAT(COALESCE(u.firstName, ''), ' ', COALESCE(u.lastName, ''))) FROM user u WHERE u.id = l.createdBy) AS createdByName`;

const isoFromUnix = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(Math.round(Number(value) * 1000)).toISOString();

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toLive(row: RowDataPacket): LiveRecord {
  const laps = parseJson(row.laps);
  return {
    id: String(row.id),
    createdBy: String(row.createdBy),
    createdByName: String(row.createdByName ?? ''),
    registerDate: isoFromUnix(row.registerDateTs) ?? '',
    endedAt: isoFromUnix(row.endedAtTs),
    endReason: row.endReason ?? null,
    signalAgeMs: Math.max(0, Number(row.signalAgeMs)),
    seq: Number(row.seq),
    phase: row.phase,
    distance: String(row.distance),
    surface: String(row.surface),
    customColor: String(row.customColor),
    elapsedMs: Number(row.elapsedMs),
    laps: Array.isArray(laps) ? laps.map(Number) : [],
    weatherData: parseJson(row.weatherData),
    comments: String(row.comments),
    isVisibleComments: Number(row.isVisibleComments),
  };
}

const toFile = (row: RowDataPacket): LiveFile => ({ key: String(row.key), type: String(row.type), uploadedAt: isoFromUnix(row.uploadedAtTs) ?? '' });

const errorCode = (error: unknown) => (typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined);

export class LiveRepository implements LiveStore {
  constructor(private readonly db: Db) {}

  async save(idUser: string, idLive: string, snapshot: LiveSnapshot, horses: LiveHorseInput[]): Promise<SaveResult> {
    try {
      return await this.inTransaction((connection) => this.write(connection, idUser, idLive, snapshot, horses));
    } catch (error) {
      // Dos envíos de la misma transmisión nueva a la vez: el segundo ya la encuentra hecha.
      if (errorCode(error) !== 'ER_DUP_ENTRY' && errorCode(error) !== 'ER_LOCK_DEADLOCK') throw error;
      return this.inTransaction((connection) => this.write(connection, idUser, idLive, snapshot, horses));
    }
  }

  private async write(connection: PoolConnection, idUser: string, idLive: string, snapshot: LiveSnapshot, horses: LiveHorseInput[]): Promise<SaveResult> {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT createdBy, seq, endReason FROM live WHERE id = ? FOR UPDATE', [idLive]);
    const before = rows[0];
    if (before && String(before.createdBy) !== idUser) return { status: 'not_found' };
    if (before?.endReason) return { status: 'ended' };

    const people = await this.audience(connection, idUser, horses.map((horse) => horse.idHorse));
    if (!before && people.length === 0) return { status: 'no_audience' };
    // Una foto vieja que llega tarde no pisa a la nueva.
    if (before && Number(before.seq) >= snapshot.seq) {
      return { status: 'ok', created: false, applied: false, seq: Number(before.seq), notify: [], audience: people.length, viewers: await this.viewers(idLive, connection) };
    }

    const values = {
      seq: snapshot.seq,
      phase: snapshot.phase,
      distance: snapshot.distance,
      surface: snapshot.surface,
      customColor: snapshot.customColor,
      elapsedMs: snapshot.elapsedMs,
      laps: JSON.stringify(snapshot.laps),
      weatherData: snapshot.weatherData === null ? null : JSON.stringify(snapshot.weatherData),
      comments: snapshot.comments,
      isVisibleComments: snapshot.isVisibleComments,
    };
    if (before) await connection.query('UPDATE live SET ?, receivedAt = NOW(3) WHERE id = ?', [values, idLive]);
    else await connection.query('INSERT INTO live SET ?', [{ id: idLive, createdBy: idUser, ...values }]);

    const ids = horses.map((horse) => horse.idHorse);
    if (before) await connection.query('DELETE FROM livehorse WHERE idLive = ? AND idHorse NOT IN (?)', [idLive, ids]);
    await connection.query(
      `INSERT INTO livehorse (idLive, idHorse, position, idScheduled) VALUES ?
       ON DUPLICATE KEY UPDATE position = VALUES(position), idScheduled = VALUES(idScheduled)`,
      [horses.map((horse, position) => [idLive, horse.idHorse, position, horse.idScheduled])],
    );

    // Un aviso por persona en toda la transmisión, aunque se agregue otro caballo suyo. A quien ya entró a mirar no se le avisa, ni
    // a nadie cuando el trabajo ya se detuvo.
    let notify: LiveRecipient[] = [];
    if (people.length > 0 && snapshot.phase !== 'stopped') {
      const [known] = await connection.query<RowDataPacket[]>('SELECT idUser FROM liveviewer WHERE idLive = ?', [idLive]);
      const skip = new Set(known.map((row) => String(row.idUser)));
      notify = people.filter((person) => !skip.has(person.idUser));
      if (notify.length > 0) {
        await connection.query(
          `INSERT INTO liveviewer (idLive, idUser, notifiedAt) SELECT ?, id, NOW(3) FROM user WHERE id IN (?)
           ON DUPLICATE KEY UPDATE notifiedAt = VALUES(notifiedAt)`,
          [idLive, notify.map((person) => person.idUser)],
        );
      }
    }
    return { status: 'ok', created: !before, applied: true, seq: snapshot.seq, notify, audience: people.length, viewers: before ? await this.viewers(idLive, connection) : 0 };
  }

  // Todos los que pueden ver alguno de los caballos, con la cuenta activa, menos quien transmite.
  private async audience(connection: PoolConnection, idUser: string, idHorses: string[]): Promise<LiveRecipient[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT DISTINCT uh.idUser, h.id AS idHorse, h.name
         FROM userhorse uh
         JOIN horse h ON h.id = uh.idHorse
         JOIN user u ON u.id = uh.idUser AND u.status = 1
        WHERE uh.idHorse IN (?) AND uh.idUser <> ? AND ${watches('uh')}`,
      [idHorses, idUser],
    );
    const people = new Map<string, LiveRecipient>();
    // En el orden en que los eligió quien cronometra.
    for (const idHorse of idHorses) {
      for (const row of rows.filter((item) => item.idHorse === idHorse)) {
        const person = people.get(String(row.idUser)) ?? { idUser: String(row.idUser), horses: [] };
        person.horses.push({ idHorse, name: String(row.name ?? '') });
        people.set(person.idUser, person);
      }
    }
    return [...people.values()];
  }

  async find(idLive: string): Promise<LiveRecord | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(`SELECT ${LIVE_COLUMNS} FROM live l WHERE l.id = ?`, [idLive]);
    return rows[0] ? toLive(rows[0]) : null;
  }

  async levels(idUser: string, idHorses: string[]): Promise<Map<string, string>> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT h.id, uh.accessType FROM horse h JOIN userhorse uh ON uh.idHorse = h.id AND uh.idUser = ? WHERE h.id IN (?)',
      [idUser, idHorses],
    );
    return new Map(rows.map((row) => [String(row.id), String(row.accessType)]));
  }

  async horses(idUser: string, idLives: string[], all: boolean): Promise<Map<string, LiveHorse[]>> {
    const byLive = new Map<string, LiveHorse[]>();
    if (idLives.length === 0) return byLive;
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT lh.idLive, h.id AS idHorse, h.name, h.sire, h.dame, h.gender, h.color, h.media, lh.idScheduled, lh.idWorkout,
              EXISTS (SELECT 1 FROM workout w WHERE w.id = lh.idWorkout AND w.idHorse = lh.idHorse AND w.status = 1) AS saved
         FROM livehorse lh JOIN horse h ON h.id = lh.idHorse
        WHERE lh.idLive IN (?)
          AND (? OR EXISTS (SELECT 1 FROM userhorse uh WHERE uh.idHorse = lh.idHorse AND uh.idUser = ? AND ${watches('uh')}))
        ORDER BY lh.position`,
      [idLives, all ? 1 : 0, idUser],
    );
    for (const row of rows) {
      const list = byLive.get(String(row.idLive)) ?? [];
      list.push({
        idHorse: String(row.idHorse),
        name: String(row.name ?? ''),
        sire: String(row.sire ?? ''),
        dame: String(row.dame ?? ''),
        gender: String(row.gender ?? ''),
        color: String(row.color ?? ''),
        media: parseJson(row.media),
        idScheduled: row.idScheduled ?? null,
        idWorkout: row.idWorkout ?? null,
        saved: Number(row.saved) === 1,
      });
      byLive.set(String(row.idLive), list);
    }
    return byLive;
  }

  async open(idUser: string): Promise<LiveRecord[]> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      `SELECT ${LIVE_COLUMNS} FROM live l
        WHERE l.endedAt IS NULL AND l.receivedAt > NOW(3) - INTERVAL ? SECOND
          AND (l.createdBy = ? OR EXISTS (
            SELECT 1 FROM livehorse lh JOIN userhorse uh ON uh.idHorse = lh.idHorse AND uh.idUser = ? AND ${watches('uh')} WHERE lh.idLive = l.id))
        ORDER BY l.registerDate DESC, l.id LIMIT 50`,
      [LIVE_TIMEOUT_SECONDS, idUser, idUser],
    );
    return rows.map(toLive);
  }

  async files(idLive: string): Promise<LiveFile[]> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT `key`, type, UNIX_TIMESTAMP(uploadedAt) AS uploadedAtTs FROM livefile WHERE idLive = ? ORDER BY uploadedAt, `key`',
      [idLive],
    );
    return rows.map(toFile);
  }

  async viewers(idLive: string, connection: Pick<PoolConnection, 'query'> = this.db): Promise<number> {
    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM liveviewer WHERE idLive = ? AND lastSeenAt > NOW(3) - INTERVAL ? SECOND',
      [idLive, VIEWER_SECONDS],
    );
    return Number(rows[0]!.n);
  }

  async seen(idLive: string, idUser: string): Promise<void> {
    await this.db.query(
      `INSERT INTO liveviewer (idLive, idUser, firstSeenAt, lastSeenAt) VALUES (?, ?, NOW(3), NOW(3))
       ON DUPLICATE KEY UPDATE firstSeenAt = COALESCE(firstSeenAt, NOW(3)), lastSeenAt = NOW(3)`,
      [idLive, idUser],
    );
  }

  async end(idLive: string, reason: LiveEndReason, workouts: { idHorse: string; idWorkout: string }[]): Promise<boolean> {
    return this.inTransaction(async (connection) => {
      // La primera razón queda, menos una: quien dejó de transmitir y después guardó, guardó.
      const [result] = await connection.query<ResultSetHeader>(
        `UPDATE live SET endReason = ?, endedAt = COALESCE(endedAt, NOW(3)) WHERE id = ? AND (endReason IS NULL OR (endReason = 'stopped' AND ? = 'saved'))`,
        [reason, idLive, reason],
      );
      if (result.affectedRows === 0) return false;
      for (const { idHorse, idWorkout } of workouts) {
        await connection.query('UPDATE livehorse SET idWorkout = ? WHERE idLive = ? AND idHorse = ?', [idWorkout, idLive, idHorse]);
      }
      return true;
    });
  }

  async addFile(idLive: string, file: { key: string; type: string }): Promise<boolean> {
    if (await this.findFile(idLive, file.key)) return true;
    const [result] = await this.db.query<ResultSetHeader>(
      `INSERT IGNORE INTO livefile (\`key\`, idLive, type)
       SELECT ?, l.id, ? FROM live l WHERE l.id = ? AND (SELECT COUNT(*) FROM livefile f WHERE f.idLive = l.id) < ?`,
      [file.key, file.type, idLive, MAX_LIVE_FILES],
    );
    // Sin fila nueva: el tope, o la misma confirmación dos veces a la vez.
    return result.affectedRows > 0 || (await this.findFile(idLive, file.key)) !== null;
  }

  async findFile(idLive: string, key: string): Promise<LiveFile | null> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT `key`, type, UNIX_TIMESTAMP(uploadedAt) AS uploadedAtTs FROM livefile WHERE idLive = ? AND `key` = ?',
      [idLive, key],
    );
    return rows[0] ? toFile(rows[0]) : null;
  }

  async takeFiles(idLive: string): Promise<string[]> {
    return this.inTransaction(async (connection) => {
      const [rows] = await connection.query<RowDataPacket[]>('SELECT `key` FROM livefile WHERE idLive = ? FOR UPDATE', [idLive]);
      if (rows.length > 0) await connection.query('DELETE FROM livefile WHERE idLive = ?', [idLive]);
      return rows.map((row) => String(row.key));
    });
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
