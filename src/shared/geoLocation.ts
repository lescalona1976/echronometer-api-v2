import type { Logger } from 'pino';

const LOOKUP_TIMEOUT_MS = 5000;
const ENDPOINT = 'https://api.ipgeolocation.io/v3/ipgeo';

// Los nombres son los de las columnas de `accesslog`, para que el dato se llame igual en todas partes.
export type GeoResult = {
  country: string;
  countryCode: string;
  regionName: string;
  city: string;
  zip: string;
  lat: number;
  lon: number;
  timezone: string;
  isp: string;
  org: string;
  alias: string;
};

type Response = {
  location?: {
    country_name?: string;
    country_code2?: string;
    state_prov?: string;
    city?: string;
    zipcode?: string;
    latitude?: string;
    longitude?: string;
  };
  asn?: { as_number?: string; organization?: string };
  time_zone?: { name?: string };
};

export class GeoLocation {
  constructor(
    private readonly apiKey: string | null,
    private readonly logger: Logger,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  // Nunca lanza: sin ubicación el login sigue igual. No se registra la URL porque lleva la clave.
  async lookup(ip: string): Promise<GeoResult | null> {
    if (!this.apiKey) return null;

    try {
      const url = `${ENDPOINT}?apiKey=${encodeURIComponent(this.apiKey)}&ip=${encodeURIComponent(ip)}`;
      const response = await this.fetcher(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
      if (!response.ok) {
        this.logger.warn({ status: response.status }, 'Geolocation lookup rejected');
        return null;
      }

      const data = (await response.json()) as Response;
      return {
        country: data.location?.country_name ?? '',
        countryCode: data.location?.country_code2 ?? '',
        regionName: data.location?.state_prov ?? '',
        city: data.location?.city ?? '',
        zip: data.location?.zipcode ?? '',
        lat: Number(data.location?.latitude ?? 0),
        lon: Number(data.location?.longitude ?? 0),
        timezone: data.time_zone?.name ?? '',
        isp: data.asn?.organization ?? '',
        org: data.asn?.organization ?? '',
        alias: data.asn?.as_number ?? '',
      };
    } catch {
      this.logger.warn('Geolocation lookup failed');
      return null;
    }
  }
}
