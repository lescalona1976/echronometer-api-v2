import { randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import type { Logger } from 'pino';
import type { Db } from '../core/db.js';
import type { GeoLocation } from './geoLocation.js';

const RECENT_LIMIT = 20;
// «Tus accesos» muestra los últimos 30 días (02-MAS, 3.4).
const RECENT_DAYS = 30;

export type AccessRecord = {
  registerDate: string;
  deviceId: string | null;
  city: string;
  regionName: string;
  country: string;
  isp: string;
};

export function isPrivateIp(ip: string): boolean {
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|::ffff:127\.)/.test(ip);
}

// Registra de dónde entró el usuario, sin interrumpir nunca el login. Alimenta las métricas de adopción.
export class AccessLog {
  constructor(
    private readonly db: Db,
    private readonly geo: GeoLocation,
    private readonly logger: Logger,
    private readonly enabled: boolean,
    // Solo en desarrollo: una IP local no tiene ubicación.
    private readonly testIp: string | null = null,
  ) {}

  async record(idUser: string, deviceId: string, ip: string): Promise<void> {
    if (!this.enabled) return;

    const lookupIp = isPrivateIp(ip) ? this.testIp : ip;
    if (!lookupIp) return;

    try {
      const geo = await this.geo.lookup(lookupIp);
      if (!geo) return;

      await this.db.query(
        `INSERT INTO accesslog
           (id, idUser, deviceId, status, country, countryCode, regionName, city, zip, lat, lon, timezone,
            isp, org, alias, query)
         VALUES (?, ?, ?, 'success', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          randomUUID(),
          idUser,
          deviceId,
          geo.country,
          geo.countryCode,
          geo.regionName,
          geo.city,
          geo.zip,
          geo.lat,
          geo.lon,
          geo.timezone,
          geo.isp,
          geo.org,
          geo.alias,
          lookupIp,
        ],
      );

      // La ranura guarda de dónde entró por última vez: la lista de aparatos del 409 lo muestra.
      await this.db.query('UPDATE user_session SET city = ?, country = ? WHERE idUser = ? AND deviceId = ?', [
        geo.city.slice(0, 50),
        geo.country.slice(0, 50),
        idUser,
        deviceId,
      ]);
    } catch (error) {
      this.logger.warn({ err: error }, 'Access log failed');
    }
  }

  async recent(idUser: string): Promise<AccessRecord[]> {
    const [rows] = await this.db.query<RowDataPacket[]>({
      sql: `SELECT registerDate, deviceId, city, regionName, country, isp
              FROM accesslog
             WHERE idUser = ? AND registerDate >= NOW() - INTERVAL ? DAY
             ORDER BY registerDate DESC LIMIT ?`,
      values: [idUser, RECENT_DAYS, RECENT_LIMIT],
      dateStrings: true,
    });
    return rows as unknown as AccessRecord[];
  }
}
