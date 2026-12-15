import type {
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";
import type { Db } from "../../core/db.js";
import { ACCOUNT_TOMBSTONE } from "../../shared/refreshTokens.js";
import {
  doomedKeys,
  ownCopies,
  planFiles,
  remainingNames,
  type AccountFiles,
} from "./accountFiles.js";
import {
  readChronometer,
  type ChronometerPreferences,
} from "./me.preferences.js";

const PROFILE_COLUMNS = [
  "firstName",
  "lastName",
  "phoneNumber",
  "profileMedia",
] as const;

export type ProfileFields = Partial<
  Record<(typeof PROFILE_COLUMNS)[number], string | null | undefined>
>;

export type StoredPreferences = {
  chronometer: ChronometerPreferences;
  updatedAt: string | null;
};

export type SavedPreferences = StoredPreferences & { applied: boolean };

// Filas borradas por tabla, para el registro y la certificación (02-MAS, 3.8).
export type DeletedRows = Record<string, number>;

// Las tablas de la cuenta que cuelgan solo de `idUser` (02-MAS, 3.8, pasos 11 y 12). Las de la migración 001 tienen llave
// en cascada, pero se borran a la vista, como eAuction (`ROWS_WITHOUT_USER_KEY`): así cada borrado queda contado.
const ACCOUNT_TABLES = [
  "accesslog",
  "usertoken",
  "galleryrating",
  "notification",
  "user_session",
  "user_device_limit",
  "user_device_block_log",
  "user_password_reset",
  "user_refresh_token",
  "email_verification_code",
] as const;

// Un trabajo es solo suyo si ningún otro usuario lo tiene en su lista (02-MAS, 3.8, paso 1).
const OWN_WORKOUTS = `SELECT w.id FROM workout w
  WHERE w.createdBy = ?
    AND NOT EXISTS (SELECT 1 FROM userhorseworkout x WHERE x.idWorkout = w.id AND x.idUser <> ?)`;

// Un caballo es solo suyo si nadie más lo usa (paso 2): ni lo tiene, ni lo comparte, ni le queda un trabajo que se queda.
const OWN_HORSES = `SELECT h.id FROM horse h
  WHERE h.createdBy = ?
    AND NOT EXISTS (SELECT 1 FROM userhorse u WHERE u.idHorse = h.id AND u.idUser <> ?)
    AND NOT EXISTS (SELECT 1 FROM userhorseworkout x WHERE x.idHorse = h.id AND x.idUser <> ?)
    AND NOT EXISTS (SELECT 1 FROM sharehorse s WHERE s.idHorse = h.id AND s.idUser <> ?)
    AND NOT EXISTS (
      SELECT 1 FROM workout w
       WHERE w.idHorse = h.id
         AND (w.createdBy <> ?
              OR EXISTS (SELECT 1 FROM userhorseworkout y WHERE y.idWorkout = w.id AND y.idUser <> ?)))
    AND NOT EXISTS (SELECT 1 FROM workoutstream ws WHERE ws.idHorse = h.id AND (ws.createdBy IS NULL OR ws.createdBy <> ?))`;

// El primer otro usuario que usa el caballo, por fecha, y que todavía existe (paso 9). `horse.createdBy` tiene llave.
const HORSE_HEIR = `SELECT t.idUser FROM (
    SELECT idUser, registerDate AS since FROM userhorse WHERE idHorse = ? AND idUser <> ?
    UNION ALL SELECT idUser, registerDate FROM userhorseworkout WHERE idHorse = ? AND idUser <> ?
    UNION ALL SELECT idUser, registerDate FROM sharehorse WHERE idHorse = ? AND idUser <> ?
    UNION ALL SELECT createdBy, registerDate FROM workout WHERE idHorse = ? AND createdBy <> ?
    UNION ALL SELECT createdBy, registerDate FROM workoutstream WHERE idHorse = ? AND createdBy <> ?
  ) t
  WHERE EXISTS (SELECT 1 FROM user u WHERE u.id = t.idUser)
  ORDER BY t.since IS NULL, t.since
  LIMIT 1`;

// mysql2 entrega la columna JSON ya leída; un valor de texto se interpreta por si acaso.
function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export class MeRepository {
  constructor(private readonly db: Db) {}

  // Lista cerrada de columnas: los nombres nunca salen de la petición.
  async updateProfile(idUser: string, fields: ProfileFields): Promise<void> {
    const entries = PROFILE_COLUMNS.filter(
      (column) => fields[column] !== undefined,
    );
    if (entries.length === 0) return;

    await this.db.query(
      `UPDATE user SET ${entries.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`,
      [...entries.map((column) => fields[column]), idUser],
    );
  }

  // En bcrypt, como el login (01-ACCESO, 4.1). La temporal pendiente deja de servir.
  async updatePassword(idUser: string, passwordHash: string): Promise<void> {
    await this.inTransaction(async (connection) => {
      await connection.query(
        "UPDATE user SET password = ?, password_type = 'bcrypt' WHERE id = ?",
        [passwordHash, idUser],
      );
      await connection.query(
        "DELETE FROM user_password_reset WHERE idUser = ?",
        [idUser],
      );
    });
  }

  // La foto, en el formato que ya lee la 2.3.1: una lista JSON con un elemento (02-MAS, 3.7).
  async setProfileMedia(idUser: string, media: unknown): Promise<void> {
    await this.db.query(
      "UPDATE user SET profileMedia = CAST(? AS JSON) WHERE id = ?",
      [JSON.stringify(media), idUser],
    );
  }

  async readPreferences(idUser: string): Promise<StoredPreferences> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      "SELECT preferences FROM user WHERE id = ? LIMIT 1",
      [idUser],
    );
    return this.toPreferences(rows[0]?.preferences);
  }

  // Gana la marca más reciente del teléfono (02-MAS, 3.5). La lectura bloquea la fila: dos teléfonos a la vez no se
  // pisan. Con la misma marca se escribe, para que reintentar el mismo envío sea seguro.
  async savePreferences(
    idUser: string,
    chronometer: ChronometerPreferences,
    updatedAt: string,
  ): Promise<SavedPreferences> {
    return this.inTransaction(async (connection) => {
      const [rows] = await connection.query<RowDataPacket[]>(
        "SELECT preferences FROM user WHERE id = ? FOR UPDATE",
        [idUser],
      );
      const stored = this.toPreferences(rows[0]?.preferences);
      if (
        stored.updatedAt &&
        Date.parse(stored.updatedAt) > Date.parse(updatedAt)
      )
        return { ...stored, applied: false };

      // Las demás claves que tenga la columna se conservan.
      await connection.query(
        `UPDATE user
            SET preferences = JSON_SET(IF(JSON_TYPE(preferences) = 'OBJECT', preferences, JSON_OBJECT()),
                                       '$.chronometer', CAST(? AS JSON), '$.chronometerUpdatedAt', ?)
          WHERE id = ?`,
        [JSON.stringify(chronometer), updatedAt, idUser],
      );
      return { chronometer, updatedAt, applied: true };
    });
  }

  // Su id fuera de una lista `idUserShared` (ids separados por comas, sin espacios: así están todas en la base, 8-Dic; el API 1
  // recorta espacios al leerla, y aquí también). Lo demás de la lista queda igual. Vacía: null, que el API 1 lee como lista vacía
  // (`idUserShared ? … : []` en workout y horse.controller). Decisión 3 de 02-MAS, Luis 8-Dic.
  static withoutUser(list: string, idUser: string): string | null {
    const rest = list.split(",").filter((part) => part.trim() !== idUser);
    return rest.length === 0 || rest.every((part) => part === "") ? null : rest.join(",");
  }

  // Borra la cuenta y todo lo suyo sin tocar lo que otros usan (02-MAS, 3.8). Una sola transacción: si algo falla, no se
  // borra nada.
  // `dropFiles` recibe sus archivos con las filas ya borradas y sin confirmar: si falla, la cuenta sigue viva.
  async deleteAccount(
    idUser: string,
    email: string,
    mediaOrigin: string,
    dropFiles: (files: AccountFiles) => Promise<void>,
  ): Promise<DeletedRows> {
    return this.inTransaction(async (connection) => {
      const deleted: DeletedRows = {};
      const run = async (label: string, sql: string, values: unknown[]) => {
        const [result] = await connection.query<ResultSetHeader>(sql, values);
        deleted[label] = (deleted[label] ?? 0) + result.affectedRows;
      };
      const ids = async (sql: string, values: unknown[]) => {
        const [rows] = await connection.query<RowDataPacket[]>(sql, values);
        return rows.map((row) => String(row.id));
      };

      // Pasos 1 y 2: qué trabajos y qué caballos son solo suyos.
      const workouts = await ids(OWN_WORKOUTS, [idUser, idUser]);
      const horses = await ids(OWN_HORSES, [
        idUser,
        idUser,
        idUser,
        idUser,
        idUser,
        idUser,
        idUser,
      ]);

      // Paso 9, antes de borrar nada: el heredero de cada caballo suyo que se queda. Sin heredero vivo, nadie lo usa de
      // verdad y se borra con los demás.
      const kept =
        horses.length > 0
          ? await ids(
              "SELECT id FROM horse WHERE createdBy = ? AND id NOT IN (?)",
              [idUser, horses],
            )
          : await ids("SELECT id FROM horse WHERE createdBy = ?", [idUser]);
      const heirs = new Map<string, string>();
      for (const idHorse of kept) {
        const [rows] = await connection.query<RowDataPacket[]>(HORSE_HEIR, [
          idHorse,
          idUser,
          idHorse,
          idUser,
          idHorse,
          idUser,
          idHorse,
          idUser,
          idHorse,
          idUser,
        ]);
        if (rows[0]) heirs.set(idHorse, String(rows[0].idUser));
        else horses.push(idHorse);
      }

      // Sus archivos, antes de que se vayan las filas que los nombran (13-Dic).
      const candidates = await doomedKeys(connection, mediaOrigin, {
        idUser,
        workouts,
        horses,
        copies: await ownCopies(connection, idUser),
      });

      // Pasos 3 a 6: los trabajos.
      // Con la lista vacía, la parte `IN (...)` no se ejecuta: un relleno como `''` coincidiría con filas ajenas (en esta base
      // `''` es «sin caballo»; revisión de Claude, 8-Dic).
      // Lo que recibí y lo que otros recibieron por mis enlaces (04, 4.7b), antes que los enlaces.
      await run(
        "workout_received",
        "DELETE FROM workout_received WHERE idUser = ? OR idShare IN (SELECT id FROM shareworkout WHERE idUser = ?)",
        [idUser, idUser],
      );
      await run("shareworkout", "DELETE FROM shareworkout WHERE idUser = ?", [
        idUser,
      ]);
      await run(
        "userhorseworkout",
        "DELETE FROM userhorseworkout WHERE idUser = ?",
        [idUser],
      );
      if (workouts.length > 0) {
        await run(
          "workout_received",
          "DELETE FROM workout_received WHERE idWorkout IN (?)",
          [workouts],
        );
        await run(
          "shareworkout",
          "DELETE FROM shareworkout WHERE idWorkout IN (?)",
          [workouts],
        );
        await run(
          "userhorseworkout",
          "DELETE FROM userhorseworkout WHERE idWorkout IN (?)",
          [workouts],
        );
        await run(
          "workouttime",
          "DELETE FROM workouttime WHERE idWorkout IN (?)",
          [workouts],
        );
        await run("workout", "DELETE FROM workout WHERE id IN (?)", [workouts]);
      }
      await run(
        "workouttimestream",
        "DELETE FROM workouttimestream WHERE idWorkout IN (SELECT id FROM workoutstream WHERE createdBy = ?)",
        [idUser],
      );
      await run(
        "workoutstream",
        "DELETE FROM workoutstream WHERE createdBy = ?",
        [idUser],
      );

      // Pasos 7 a 10: los caballos.
      await run("sharehorse", "DELETE FROM sharehorse WHERE idUser = ?", [
        idUser,
      ]);
      await run("userhorse", "DELETE FROM userhorse WHERE idUser = ?", [
        idUser,
      ]);
      if (horses.length > 0) {
        await run("sharehorse", "DELETE FROM sharehorse WHERE idHorse IN (?)", [
          horses,
        ]);
        await run("userhorse", "DELETE FROM userhorse WHERE idHorse IN (?)", [
          horses,
        ]);
      }
      for (const [idHorse, heir] of heirs) {
        await run(
          "horse (reassigned)",
          "UPDATE horse SET createdBy = ? WHERE id = ?",
          [heir, idHorse],
        );
      }
      if (horses.length > 0)
        await run("horse", "DELETE FROM horse WHERE id IN (?)", [horses]);
      await run(
        "horse (updatedBy)",
        "UPDATE horse SET updatedBy = createdBy WHERE updatedBy = ?",
        [idUser],
      );

      // Paso 10 b (decisión 3, Luis 8-Dic): su id sale de las listas `idUserShared` de las filas de los demás. Antes quedaba
      // apuntando a una cuenta que ya no existe. `FIND_IN_SET` busca el id completo, nunca un pedazo de otro.
      for (const table of ["shareworkout", "sharehorse"] as const) {
        const [rows] = await connection.query<RowDataPacket[]>(
          `SELECT id, idUserShared FROM ${table} WHERE FIND_IN_SET(?, idUserShared) > 0`,
          [idUser],
        );
        for (const row of rows) {
          await run(
            `${table} (idUserShared)`,
            `UPDATE ${table} SET idUserShared = ? WHERE id = ?`,
            [MeRepository.withoutUser(String(row.idUserShared), idUser), row.id],
          );
        }
      }

      // Paso 10 c (13-Dic): la marca para los teléfonos de la cuenta, antes de borrar sus sesiones. Solo las que siguen abiertas.
      await run(
        "sync_tombstone (account)",
        `INSERT INTO sync_tombstone (entity, entityId, idUser)
         SELECT ?, LEFT(tokenHash, 36), idUser FROM user_refresh_token
          WHERE idUser = ? AND revokedAt IS NULL AND expiresAt > NOW()
            AND (usedAt IS NULL OR usedAt > NOW() - INTERVAL 1 MINUTE)`,
        [ACCOUNT_TOMBSTONE, idUser],
      );

      // Pasos 11 a 14: la cuenta.
      for (const table of ACCOUNT_TABLES) {
        await run(table, `DELETE FROM ${table} WHERE idUser = ?`, [idUser]);
      }
      await run(
        "password_resets",
        "DELETE FROM password_resets WHERE email = ?",
        [email],
      );
      await run("user", "DELETE FROM user WHERE id = ?", [idUser]);

      // Paso 15 (13-Dic): las copias de lo que borró, también las que acaban de dejar los triggers. La baja se queda: los demás
      // teléfonos la necesitan para quitarlo.
      const copies = await ownCopies(connection, idUser);
      if (copies.length > 0)
        await run(
          "sync_tombstone (payload)",
          "UPDATE sync_tombstone SET payload = NULL WHERE id IN (?)",
          [copies],
        );

      // Paso 16, el último: los archivos que ya nadie nombra.
      await dropFiles(planFiles(candidates, await remainingNames(connection)));
      return deleted;
    });
  }

  private toPreferences(value: unknown): StoredPreferences {
    const preferences = parseJson(value);
    const source =
      preferences && typeof preferences === "object"
        ? (preferences as Record<string, unknown>)
        : {};
    const updatedAt =
      typeof source.chronometerUpdatedAt === "string"
        ? source.chronometerUpdatedAt
        : null;
    return { chronometer: readChronometer(source.chronometer), updatedAt };
  }

  private async inTransaction<T>(
    work: (connection: PoolConnection) => Promise<T>,
  ): Promise<T> {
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
