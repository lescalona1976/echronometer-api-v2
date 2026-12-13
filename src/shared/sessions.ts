import { randomUUID } from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Logger } from 'pino';
import type { Db } from '../core/db.js';
import { ACCOUNT_TOMBSTONE } from './refreshTokens.js';

const CONFIG_TTL_MS = 60 * 1000;

type SlotMode = 'off' | 'report' | 'enforce';
type SlotConfig = { mode: SlotMode; defaultMax: number };

export type SlotVerdict = { allow: boolean; mode: SlotMode; activeSlots: number; maxAllowed: number };

export type SessionDevice = {
  deviceId: string;
  platform: string | null;
  deviceBrand: string | null;
  deviceModel: string | null;
  osVersion: string | null;
  userAgent: string | null;
  city: string | null;
  country: string | null;
  lastSeenAt: string;
};

export type SessionInput = {
  idUser: string;
  deviceId: string;
  platform: string;
  deviceBrand: string;
  deviceModel: string;
  appVersion: string;
  osVersion: string | null;
  userAgent: string | null;
  ip: string;
};

// Reglas decididas por Luis: el aparato conocido siempre entra, y una ranura no caduca: dura hasta
// que alguien la libere. Si algo falla, se deja pasar.
export class Sessions {
  private cached: SlotConfig | null = null;
  private cachedAt = 0;

  constructor(
    private readonly db: Db,
    private readonly logger: Logger,
  ) {}

  async evaluateSlots(idUser: string, deviceId: string): Promise<SlotVerdict> {
    const config = await this.loadConfig();
    if (config.mode === 'off') {
      return { allow: true, mode: 'off', activeSlots: 0, maxAllowed: config.defaultMax };
    }

    try {
      const [limit] = await this.db.query<RowDataPacket[]>(
        'SELECT maxDevices FROM user_device_limit WHERE idUser = ? LIMIT 1',
        [idUser],
      );
      const maxAllowed = limit[0] ? Number(limit[0].maxDevices) : config.defaultMax;

      const [known] = await this.db.query<RowDataPacket[]>(
        'SELECT id FROM user_session WHERE idUser = ? AND deviceId = ? LIMIT 1',
        [idUser, deviceId],
      );
      if (known.length > 0) return { allow: true, mode: config.mode, activeSlots: 0, maxAllowed };

      const [busy] = await this.db.query<RowDataPacket[]>(
        'SELECT COUNT(*) AS total FROM user_session WHERE idUser = ? AND deviceId <> ?',
        [idUser, deviceId],
      );
      const activeSlots = Number(busy[0]?.total ?? 0);
      return { allow: activeSlots < maxAllowed, mode: config.mode, activeSlots, maxAllowed };
    } catch (error) {
      this.logger.warn({ err: error }, 'Device slot evaluation failed, allowing');
      return { allow: true, mode: config.mode, activeSlots: 0, maxAllowed: config.defaultMax };
    }
  }

  async listDevices(idUser: string): Promise<SessionDevice[]> {
    const [rows] = await this.db.query<RowDataPacket[]>({
      sql: `SELECT deviceId, platform, deviceBrand, deviceModel, osVersion, userAgent, city, country, lastSeenAt
              FROM user_session WHERE idUser = ? ORDER BY lastSeenAt DESC`,
      values: [idUser],
      dateStrings: true,
    });
    return rows as unknown as SessionDevice[];
  }

  async exists(idUser: string, deviceId: string): Promise<boolean> {
    const [rows] = await this.db.query<RowDataPacket[]>(
      'SELECT id FROM user_session WHERE idUser = ? AND deviceId = ? LIMIT 1',
      [idUser, deviceId],
    );
    return rows.length > 0;
  }

  // Sin ranura: ¿la liberaron, o la cuenta se borró? El token de acceso ya probó de quién es.
  async accountDeleted(idUser: string): Promise<boolean> {
    const [rows] = await this.db.query<RowDataPacket[]>('SELECT id FROM sync_tombstone WHERE idUser = ? AND entity = ? LIMIT 1', [
      idUser,
      ACCOUNT_TOMBSTONE,
    ]);
    return rows.length > 0;
  }

  async touch(idUser: string, deviceId: string, appVersion: string, ip: string): Promise<void> {
    await this.db.query(
      'UPDATE user_session SET appVersion = ?, ipAddress = ?, lastSeenAt = NOW() WHERE idUser = ? AND deviceId = ?',
      [appVersion, ip, idUser, deviceId],
    );
  }

  async release(idUser: string, deviceId: string): Promise<boolean> {
    const [result] = await this.db.query<ResultSetHeader>(
      'DELETE FROM user_session WHERE idUser = ? AND deviceId = ?',
      [idUser, deviceId],
    );
    return result.affectedRows > 0;
  }

  async logBlock(input: SessionInput, verdict: SlotVerdict): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO user_device_block_log
           (idUser, deviceId, platform, osVersion, ipAddress, activeSlots, maxAllowed, mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.idUser,
          input.deviceId,
          input.platform,
          input.osVersion,
          input.ip,
          verdict.activeSlots,
          verdict.maxAllowed,
          verdict.mode,
        ],
      );
    } catch (error) {
      this.logger.warn({ err: error }, 'Could not record the device block');
    }
  }

  async register(input: SessionInput): Promise<void> {
    await this.db.query(
      `INSERT INTO user_session
         (id, idUser, deviceId, platform, deviceBrand, deviceModel, appVersion, osVersion, userAgent, ipAddress,
          createdAt, lastSeenAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         platform = VALUES(platform),
         deviceBrand = VALUES(deviceBrand),
         deviceModel = VALUES(deviceModel),
         appVersion = VALUES(appVersion),
         osVersion = VALUES(osVersion),
         userAgent = VALUES(userAgent),
         ipAddress = VALUES(ipAddress),
         lastSeenAt = NOW()`,
      [
        randomUUID(),
        input.idUser,
        input.deviceId,
        input.platform,
        input.deviceBrand,
        input.deviceModel,
        input.appVersion,
        input.osVersion,
        input.userAgent,
        input.ip,
      ],
    );
  }

  private async loadConfig(): Promise<SlotConfig> {
    const now = Date.now();
    if (this.cached && now - this.cachedAt < CONFIG_TTL_MS) return this.cached;

    try {
      const [rows] = await this.db.query<RowDataPacket[]>(
        'SELECT configKey, configValue FROM device_limit_config',
      );
      const raw = new Map(rows.map((row) => [String(row.configKey), String(row.configValue)]));
      const mode = raw.get('enforcement_mode');
      this.cached = {
        mode: mode === 'report' || mode === 'enforce' ? mode : 'off',
        defaultMax: Math.max(1, Number.parseInt(raw.get('default_max_devices') ?? '', 10) || 1),
      };
    } catch (error) {
      this.logger.warn({ err: error }, 'Device limit config unavailable, allowing');
      this.cached = { mode: 'off', defaultMax: 1 };
    }

    this.cachedAt = now;
    return this.cached;
  }
}
