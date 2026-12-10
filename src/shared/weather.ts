import type { Logger } from 'pino';

// El clima del cronómetro (fase 2, 07-CLIMA; doc 01, 9-Dic): copia de eAuction 2.0 (`shared/weather.ts`, 12-Nov).
// OpenWeatherMap desde el servidor, con la llave en el `.env` (la misma de eAuction 2.0, Luis 9-Dic) y nunca en la app: la
// 2.3.1 la lleva escrita en `app_constants.dart`. Las claves y las unidades son las que guardan los 649 trabajos de la 2.3.1
// en `workout.weatherData`: °C, %, km/h, rumbo de 8 puntos, km y hPa. La app las muestra en °F y mph (doc 01, 9-Dic).
const ENDPOINT = 'https://api.openweathermap.org/data/2.5/weather';
// El de la 2.3.1: si el servicio se cuelga, el cronómetro no espera más.
const TIMEOUT_MS = 10_000;
// Varios cronómetros en el mismo barn piden lo mismo: una sola consulta cada 10 minutos por punto redondeado.
const CACHE_MS = 10 * 60_000;
const CACHE_MAX = 500;

export type WeatherData = {
  temperature: number;
  humidity: number;
  windSpeed: number;
  windDirection: string;
  condition: string;
  visibility: number;
  pressure: number;
  recordedAt: string;
};

export class WeatherUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WeatherUnavailable';
  }
}

export interface WeatherProvider {
  readonly enabled: boolean;
  // Lanza `WeatherUnavailable` si el servicio no responde o falla.
  current(lat: number, lon: number): Promise<WeatherData>;
}

// Unos 1,1 km: basta para el clima y no saca del servidor la ubicación exacta del usuario.
export const roundCoordinate = (value: number): number => Math.round(value * 100) / 100;

// La tabla de la 2.3.1 y de la 1.0 de eAuction (`_mapWeatherCondition`), con los nombres de su enum. Lo que no conocen
// queda en `unknown`.
export function weatherCondition(code: number): string {
  if (code >= 200 && code < 300) return 'thunderstorm';
  if (code >= 300 && code < 400) return 'drizzle';
  if (code >= 500 && code < 505) return 'lightRain';
  if (code === 511) return 'sleet';
  if (code >= 520 && code < 532) return 'rain';
  if (code >= 600 && code < 700) return 'snow';
  if (code === 701) return 'mist';
  if (code >= 711 && code <= 762) return 'fog';
  if (code === 771) return 'windy';
  if (code === 800) return 'clear';
  if (code === 801) return 'partlyCloudy';
  if (code === 802 || code === 803) return 'cloudy';
  if (code === 804) return 'overcast';
  return 'unknown';
}

// Los 8 rumbos de la 2.3.1 (`_mapWindDirection`), en mayúsculas como los guarda.
const DIRECTIONS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
export function windDirection(degrees: number): string {
  const normalized = ((degrees % 360) + 360) % 360;
  return DIRECTIONS[Math.floor((normalized + 22.5) / 45) % 8]!;
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

// La hora local del hipódromo, sin zona, como `DateTime.now().toIso8601String()` del teléfono en la 2.3.1.
function localTime(nowMs: number, offsetSeconds: number): string {
  return new Date(nowMs + offsetSeconds * 1000).toISOString().replace('Z', '');
}

type OpenWeatherResponse = {
  weather?: { id?: number }[];
  main?: { temp?: number; humidity?: number; pressure?: number };
  wind?: { speed?: number; deg?: number };
  visibility?: number;
  timezone?: number;
};

export function toWeatherData(data: OpenWeatherResponse, nowMs: number): WeatherData {
  const temperature = data.main?.temp;
  const code = data.weather?.[0]?.id;
  if (typeof temperature !== 'number' || typeof code !== 'number') throw new WeatherUnavailable('Incomplete weather answer');
  return {
    temperature: round3(temperature),
    humidity: Math.round(data.main?.humidity ?? 0),
    // De m/s a km/h, como la 2.3.1.
    windSpeed: round3((data.wind?.speed ?? 0) * 3.6),
    windDirection: windDirection(data.wind?.deg ?? 0),
    condition: weatherCondition(code),
    // OpenWeatherMap la omite a veces; la 2.3.1 asume 10 km.
    visibility: round3((data.visibility ?? 10_000) / 1000),
    pressure: round3(data.main?.pressure ?? 0),
    recordedAt: localTime(nowMs, data.timezone ?? 0),
  };
}

export class OpenWeatherProvider implements WeatherProvider {
  private readonly cache = new Map<string, { at: number; data: WeatherData }>();

  constructor(
    private readonly apiKey: string,
    private readonly logger: Logger,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.apiKey !== '';
  }

  async current(lat: number, lon: number): Promise<WeatherData> {
    const point = `${roundCoordinate(lat)},${roundCoordinate(lon)}`;
    const cached = this.cache.get(point);
    if (cached && this.now() - cached.at < CACHE_MS) return cached.data;

    let answer: OpenWeatherResponse;
    try {
      // No se registra la URL: lleva la clave y la ubicación.
      const url = `${ENDPOINT}?lat=${roundCoordinate(lat)}&lon=${roundCoordinate(lon)}&units=metric&appid=${encodeURIComponent(this.apiKey)}`;
      const response = await this.fetcher(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) {
        this.logger.warn({ status: response.status }, 'Weather service answered with an error');
        throw new WeatherUnavailable(`OpenWeatherMap answered ${response.status}`);
      }
      answer = (await response.json()) as OpenWeatherResponse;
    } catch (error) {
      if (error instanceof WeatherUnavailable) throw error;
      this.logger.warn('Weather service could not be reached');
      throw new WeatherUnavailable('OpenWeatherMap could not be reached');
    }

    const data = toWeatherData(answer, this.now());
    if (this.cache.size >= CACHE_MAX) this.cache.clear();
    this.cache.set(point, { at: this.now(), data });
    return data;
  }
}
