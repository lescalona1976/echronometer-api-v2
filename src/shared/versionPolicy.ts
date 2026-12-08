import type { RowDataPacket } from 'mysql2/promise';
import type { Logger } from 'pino';
import type { Db } from '../core/db.js';

const POLICY_TTL_MS = 60 * 1000;

type Policy = { mode: 'off' | 'force'; minIos: number; minAndroid: number; blockUnknown: boolean };

export type VersionVerdict = { blocked: boolean; build: number | null; minBuild: number | null };

const POLICY_OFF: Policy = { mode: 'off', minIos: 0, minAndroid: 0, blockUnknown: false };

// "2.5.0+250" -> 250. Sin `+` no hay forma de saber el build.
export function buildFrom(appVersion: string): number | null {
  const separator = appVersion.lastIndexOf('+');
  if (separator < 0) return null;
  const build = Number.parseInt(appVersion.slice(separator + 1), 10);
  return Number.isFinite(build) && build > 0 ? build : null;
}

export function evaluatePolicy(policy: Policy, appVersion: string, platform: string): VersionVerdict {
  if (policy.mode !== 'force') return { blocked: false, build: null, minBuild: null };

  const build = buildFrom(appVersion);
  if (build === null) return { blocked: policy.blockUnknown, build: null, minBuild: null };

  const lowered = platform.toLowerCase();
  let minBuild = Math.min(policy.minIos, policy.minAndroid);
  if (lowered.includes('ios')) minBuild = policy.minIos;
  else if (lowered.includes('android')) minBuild = policy.minAndroid;

  return { blocked: build < minBuild, build, minBuild };
}

// Principio heredado: si algo falla, se deja pasar. Un tropiezo de la base no deja a nadie fuera.
// La tabla `app_version_policy` viene de eAuction 2.0 y la crea la migración 001 (tramo de acceso). Si no existe o
// no responde, la política queda apagada: se deja pasar.
export class VersionPolicy {
  private cached: Policy | null = null;
  private cachedAt = 0;

  constructor(
    private readonly db: Db,
    private readonly logger: Logger,
  ) {}

  async evaluate(appVersion: string, platform: string): Promise<VersionVerdict> {
    return evaluatePolicy(await this.load(), appVersion, platform);
  }

  private async load(): Promise<Policy> {
    const now = Date.now();
    if (this.cached && now - this.cachedAt < POLICY_TTL_MS) return this.cached;

    try {
      const [rows] = await this.db.query<RowDataPacket[]>(
        'SELECT configKey, configValue FROM app_version_policy',
      );
      const raw = new Map(rows.map((row) => [String(row.configKey), String(row.configValue)]));
      this.cached = {
        mode: raw.get('mode') === 'force' ? 'force' : 'off',
        minIos: Number.parseInt(raw.get('min_build_ios') ?? '', 10) || 0,
        minAndroid: Number.parseInt(raw.get('min_build_android') ?? '', 10) || 0,
        blockUnknown: raw.get('block_unknown_version') === '1',
      };
    } catch (error) {
      this.logger.warn({ err: error }, 'Version policy unavailable, allowing');
      this.cached = POLICY_OFF;
    }

    this.cachedAt = now;
    return this.cached;
  }
}
