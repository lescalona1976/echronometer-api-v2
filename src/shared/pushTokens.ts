import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { Db } from "../core/db.js";
import { isFid } from "./push.js";
import type { TokenClaims } from "./tokens.js";

type DeviceOwner = Pick<TokenClaims, "idUser" | "deviceId">;

export class PushTokens {
  constructor(private readonly db: Db) {}

  // El panel envía las notificaciones desde `usertoken`; la sesión guarda a qué aparato pertenece.
  async save(
    { idUser, deviceId }: DeviceOwner,
    fcmToken: string,
  ): Promise<void> {
    const [sessions] = await this.db.query<RowDataPacket[]>(
      "SELECT fcmToken FROM user_session WHERE idUser = ? AND deviceId = ?",
      [idUser, deviceId],
    );
    const previous = sessions[0]?.fcmToken as string | null | undefined;

    // `tokenType` va explícito: la columna vale 'device' por omisión, y el API 1 y su envío solo leen los de 'fcm' (los 672 de hoy).
    const [updated] = await this.db.query<ResultSetHeader>(
      "UPDATE usertoken SET lastAccessDate = NOW() WHERE idUser = ? AND token = ? AND tokenType = 'fcm'",
      [idUser, fcmToken],
    );
    if (updated.affectedRows === 0) {
      await this.db.query(
        "INSERT INTO usertoken (idUser, token, tokenType) VALUES (?, ?, 'fcm')",
        [idUser, fcmToken],
      );
    }

    await this.db.query(
      "UPDATE user_session SET fcmToken = ?, lastSeenAt = NOW() WHERE idUser = ? AND deviceId = ?",
      [fcmToken, idUser, deviceId],
    );

    // El aparato cambió de token (Firebase lo renovó, o pasó de la 2.3.1 a la 2.5): el anterior
    // deja de recibir, para que el panel no mande el mismo aviso dos veces al mismo teléfono (precedente: decisión 46 de eAuction 2.0).
    if (previous && previous !== fcmToken) {
      await this.db.query(
        "DELETE FROM usertoken WHERE idUser = ? AND token = ?",
        [idUser, previous],
      );
    }

    // Un token es de una sola instalación: si cambió de cuenta, la anterior deja de recibir avisos ahí.
    await this.db.query(
      "DELETE FROM usertoken WHERE token = ? AND idUser <> ?",
      [fcmToken, idUser],
    );
    await this.db.query(
      "UPDATE user_session SET fcmToken = NULL WHERE fcmToken = ? AND idUser <> ?",
      [fcmToken, idUser],
    );

    // De la 2.3.1 a la 2.5 en el mismo teléfono (360_PUSH_20261211, hallazgo 3; Luis, 11-Dic): el token clásico de la 2.3.1 es
    // el FID de la instalación, «:» y el resto, y la actualización conserva la instalación. Sigue vivo y recibiría cada aviso otra
    // vez. Se borra ese y solo ese, de cualquier cuenta (el teléfono es uno). En el teléfono no se puede: con el registro por FID,
    // Android desactiva `deleteToken` («API disabled», A34, 11-Dic). Comparación binaria: la columna no distingue mayúsculas y el
    // FID sí; sin LIKE, porque «_» es comodín.
    if (isFid(fcmToken)) {
      const prefix = `${fcmToken}:`;
      await this.db.query(
        "DELETE FROM usertoken WHERE LEFT(token, ?) = BINARY ?",
        [prefix.length, prefix],
      );
      await this.db.query(
        "UPDATE user_session SET fcmToken = NULL WHERE LEFT(fcmToken, ?) = BINARY ?",
        [prefix.length, prefix],
      );
    }
  }

  // Lee el token en la sesión: debe llamarse antes de liberarla.
  async clearDevice({ idUser, deviceId }: DeviceOwner): Promise<void> {
    await this.db.query(
      `DELETE t FROM usertoken t
         JOIN user_session s ON s.idUser = t.idUser AND s.fcmToken = t.token
        WHERE s.idUser = ? AND s.deviceId = ?`,
      [idUser, deviceId],
    );
  }
}
