import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import type { Db } from '../core/db.js';

// Reglas del código de correo (Luis, 7-Dic-2026; límites de la 2.3.1, E1 y E3).
export const CODE_TTL_MINUTES = 15;
export const CODE_MAX_ATTEMPTS = 5;
export const RESEND_INTERVAL_SECONDS = 120;
export const RESEND_DAILY_MAX = 5;

export type IssueResult =
  | { issued: true; code: string; resendAfterSeconds: number }
  | { issued: false; reason: 'TOO_SOON'; retryAfterSeconds: number }
  | { issued: false; reason: 'DAILY_LIMIT' };

export type CheckResult =
  | { valid: true }
  | { valid: false; reason: 'EXPIRED' }
  | { valid: false; reason: 'WRONG'; attemptsLeft: number }
  | { valid: false; reason: 'EXHAUSTED' };

// Los límites viven en la base y los tiempos los calcula MySQL: un reinicio del API no los borra, y comparar la hora
// de Node con la de MySQL falla si las zonas difieren (lección de refreshTokens en eAuction).
export class EmailCodes {
  constructor(
    private readonly db: Db,
    private readonly secret: string,
    private readonly generate: () => string = () => randomInt(0, 1_000_000).toString().padStart(6, '0'),
  ) {}

  // HMAC con clave del servidor: un hash simple de 6 cifras se adivina en segundos con una copia de la base.
  private hash(idUser: string, code: string): string {
    return createHmac('sha256', this.secret).update(`${idUser}:${code}`).digest('hex');
  }

  // Segundos que faltan para poder reenviar; 0 si ya se puede o si no hay código.
  async secondsUntilResend(idUser: string): Promise<number> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT TIMESTAMPDIFF(SECOND, lastSentAt, NOW()) AS ago FROM email_verification_code WHERE idUser = ? LIMIT 1',
      [idUser],
    );
    const row = rows[0];
    if (!row) return 0;
    return Math.max(0, RESEND_INTERVAL_SECONDS - Number(row.ago));
  }

  // Cuántos códigos salieron hoy: el cambio de correo lo mira antes de cambiar nada.
  async sentToday(idUser: string): Promise<number> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT IF(sentDay = CURDATE(), sentCount, 0) AS total FROM email_verification_code WHERE idUser = ? LIMIT 1',
      [idUser],
    );
    return Number(rows[0]?.total ?? 0);
  }

  // Un código nuevo anula el anterior y reinicia los intentos. El contador del día solo se reinicia al cambiar de día.
  // `ignoreInterval` es para el cambio de correo: el código anterior fue a un buzón equivocado, y esperar 2 minutos no
  // tiene sentido. El tope del día sí aplica siempre.
  async issue(idUser: string, { ignoreInterval = false } = {}): Promise<IssueResult> {
    const connection = await this.db.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT sentCount, sentDay = CURDATE() AS today, TIMESTAMPDIFF(SECOND, lastSentAt, NOW()) AS ago
           FROM email_verification_code WHERE idUser = ? FOR UPDATE`,
        [idUser],
      );
      const row = rows[0];
      const sentToday = row && Number(row.today) === 1 ? Number(row.sentCount) : 0;

      if (row && !ignoreInterval && Number(row.ago) < RESEND_INTERVAL_SECONDS) {
        await connection.rollback();
        return { issued: false, reason: 'TOO_SOON', retryAfterSeconds: RESEND_INTERVAL_SECONDS - Number(row.ago) };
      }
      if (sentToday >= RESEND_DAILY_MAX) {
        await connection.rollback();
        return { issued: false, reason: 'DAILY_LIMIT' };
      }

      const code = this.generate();
      await connection.query(
        `INSERT INTO email_verification_code (idUser, codeHash, expiresAt, attempts, sentCount, sentDay, lastSentAt)
         VALUES (?, ?, NOW() + INTERVAL ? MINUTE, 0, ?, CURDATE(), NOW())
         ON DUPLICATE KEY UPDATE codeHash = VALUES(codeHash), expiresAt = VALUES(expiresAt), attempts = 0,
           sentCount = VALUES(sentCount), sentDay = VALUES(sentDay), lastSentAt = VALUES(lastSentAt)`,
        [idUser, this.hash(idUser, code), CODE_TTL_MINUTES, sentToday + 1],
      );
      await connection.commit();
      return { issued: true, code, resendAfterSeconds: RESEND_INTERVAL_SECONDS };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  // Al quinto fallo el código muere: se marca vencido, pero la fila se queda para que los límites de reenvío sigan.
  async check(idUser: string, code: string): Promise<CheckResult> {
    const connection = await this.db.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT codeHash, attempts, expiresAt <= NOW() AS expired
           FROM email_verification_code WHERE idUser = ? FOR UPDATE`,
        [idUser],
      );
      const row = rows[0];
      if (!row || Number(row.expired) === 1) {
        await connection.rollback();
        return { valid: false, reason: 'EXPIRED' };
      }

      const expected = Buffer.from(String(row.codeHash), 'utf8');
      const actual = Buffer.from(this.hash(idUser, code), 'utf8');
      if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
        await connection.commit();
        return { valid: true };
      }

      const attempts = Number(row.attempts) + 1;
      if (attempts >= CODE_MAX_ATTEMPTS) {
        await connection.query(
          'UPDATE email_verification_code SET attempts = ?, expiresAt = NOW() WHERE idUser = ?',
          [attempts, idUser],
        );
        await connection.commit();
        return { valid: false, reason: 'EXHAUSTED' };
      }

      await connection.query('UPDATE email_verification_code SET attempts = ? WHERE idUser = ?', [attempts, idUser]);
      await connection.commit();
      return { valid: false, reason: 'WRONG', attemptsLeft: CODE_MAX_ATTEMPTS - attempts };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}
