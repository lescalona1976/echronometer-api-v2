import { createHash } from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Db } from '../../core/db.js';
import type { PasswordType } from '../../shared/passwords.js';

// Lo que la app ve del usuario (01-ACCESO, sección 3). Nunca la clave, su tipo ni los datos de verificación.
export type PublicUser = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  profileMedia: unknown;
  emailVerified: number;
  status: number;
  registerDate: string | null;
  lastAccessDate: string | null;
};

export type UserRecord = PublicUser & {
  password: string;
  passwordType: PasswordType | null;
  language: string | null;
  // Alta hecha por el API 2.0: es la única que deja `emailGraceUntil` igual a `registerDate` (sin gracia). Las altas de
  // la 2.3.1 llevan 7 días de gracia y ya recibieron su bienvenida al registrarse.
  createdByV2: number;
};

export type NewUser = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  passwordHash: string;
  phoneNumber: string;
  language: string;
};

const USER_COLUMNS = `id, firstName, lastName, email, phoneNumber, profileMedia, emailVerified, status,
  registerDate, lastAccessDate, password, password_type AS passwordType, language,
  (emailGraceUntil IS NOT NULL AND emailGraceUntil <= registerDate) AS createdByV2`;

// La clave temporal se guarda como huella. Es aleatoria de 64 bits, así que basta sha256 y se busca por igualdad.
export function temporaryHash(password: string): string {
  return createHash('sha256').update(password, 'utf8').digest('hex');
}

function isDuplicate(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ER_DUP_ENTRY';
}

export class AuthRepository {
  constructor(private readonly db: Db) {}

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    return this.findOne('email = ?', email);
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    return this.findOne('id = ?', id);
  }

  // El alta del API actual (user.controller.js:518), con dos cambios aprobados: el id lo pone el servidor y no hay
  // gracia (`emailGraceUntil = NOW()`). Si esa cuenta abre la 2.3.1, su bloqueo sale de inmediato.
  // `email_UNIQUE` evita el duplicado aunque lleguen dos altas a la vez. NOW() vale lo mismo en toda la sentencia.
  async createUser(user: NewUser): Promise<boolean> {
    try {
      await this.db.query(
        `INSERT INTO user (id, firstName, lastName, email, password, password_type, phoneNumber, language,
                           emailVerified, status, registerDate, lastAccessDate, emailGraceUntil)
         VALUES (?, ?, ?, ?, ?, 'bcrypt', ?, ?, 0, 1, NOW(), NOW(), NOW())`,
        [user.id, user.firstName, user.lastName, user.email, user.passwordHash, user.phoneNumber, user.language],
      );
      return true;
    } catch (error) {
      if (isDuplicate(error)) return false;
      throw error;
    }
  }

  // md5 → bcrypt al entrar bien. El API actual lee `password_type`, así que la 2.3.1 sigue entrando.
  async upgradePassword(idUser: string, passwordHash: string): Promise<void> {
    await this.db.query("UPDATE user SET password = ?, password_type = 'bcrypt' WHERE id = ?", [passwordHash, idUser]);
  }

  // La clave real no se toca: quien no pidió el reseteo no se entera. Un reseteo nuevo sustituye al anterior.
  async saveTemporaryPassword(idUser: string, password: string, ttlHours: number): Promise<void> {
    await this.db.query(
      `INSERT INTO user_password_reset (idUser, tempHash, expiresAt)
       VALUES (?, ?, NOW() + INTERVAL ? HOUR)
       ON DUPLICATE KEY UPDATE tempHash = VALUES(tempHash), expiresAt = VALUES(expiresAt), createdAt = NOW()`,
      [idUser, temporaryHash(password), ttlHours],
    );
  }

  async hasValidTemporaryPassword(idUser: string, password: string): Promise<boolean> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT idUser FROM user_password_reset WHERE idUser = ? AND tempHash = ? AND expiresAt > NOW() LIMIT 1',
      [idUser, temporaryHash(password)],
    );
    return rows.length > 0;
  }

  // La temporal vale una sola vez: pasa a ser la clave definitiva, en bcrypt, y su fila se borra. Como prueba que el
  // buzón es suyo, también deja el correo verificado (01-ACCESO, 3.1 paso 6).
  async promoteTemporaryPassword(idUser: string, passwordHash: string): Promise<void> {
    await this.inTransaction(async (query) => {
      await query(
        `UPDATE user SET password = ?, password_type = 'bcrypt', emailVerified = 1,
                         emailVerificationToken = NULL, emailVerificationExpires = NULL
          WHERE id = ?`,
        [passwordHash, idUser],
      );
      await query('DELETE FROM user_password_reset WHERE idUser = ?', [idUser]);
    });
  }

  // Lo mismo que `verifyEmail` del API actual (:2544), más el borrado del código.
  async markEmailVerified(idUser: string): Promise<void> {
    await this.inTransaction(async (query) => {
      await query(
        'UPDATE user SET emailVerified = 1, emailVerificationToken = NULL, emailVerificationExpires = NULL WHERE id = ?',
        [idUser],
      );
      await query('DELETE FROM email_verification_code WHERE idUser = ?', [idUser]);
    });
  }

  // Solo cuentas sin verificar. El enlace viejo de la 2.3.1 se anula: verificaría el correo nuevo sin probarlo.
  async changeEmail(idUser: string, newEmail: string): Promise<boolean> {
    try {
      const [result] = await this.db.query<ResultSetHeader>(
        `UPDATE user SET email = ?, emailVerified = 0, emailVerificationToken = NULL, emailVerificationExpires = NULL
          WHERE id = ? AND emailVerified = 0`,
        [newEmail, idUser],
      );
      return result.affectedRows > 0;
    } catch (error) {
      if (isDuplicate(error)) return false;
      throw error;
    }
  }

  async touchLastAccess(idUser: string): Promise<void> {
    await this.db.query('UPDATE user SET lastAccessDate = NOW() WHERE id = ?', [idUser]);
  }

  private async findOne(where: string, value: string): Promise<UserRecord | null> {
    const [rows] = await this.db.query<RowDataPacket[]>({
      sql: `SELECT ${USER_COLUMNS} FROM user WHERE ${where} LIMIT 1`,
      values: [value],
      dateStrings: true,
    });
    const row = rows[0];
    if (!row) return null;
    return {
      ...(row as unknown as UserRecord),
      emailVerified: Number(row.emailVerified ?? 0),
      status: Number(row.status),
      createdByV2: Number(row.createdByV2 ?? 0),
    };
  }

  private async inTransaction(work: (query: (sql: string, values: unknown[]) => Promise<unknown>) => Promise<void>): Promise<void> {
    const connection = await this.db.getConnection();
    try {
      await connection.beginTransaction();
      await work((sql, values) => connection.query(sql, values));
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}
