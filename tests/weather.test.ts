import express from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { authenticate } from '../src/middleware/authenticate.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import type { AuthRepository } from '../src/modules/auth/auth.repository.js';
import { weatherRoutes } from '../src/modules/weather/weather.routes.js';
import { weatherQuerySchema } from '../src/modules/weather/weather.schema.js';
import { WeatherService } from '../src/modules/weather/weather.service.js';
import type { Sessions } from '../src/shared/sessions.js';
import { Tokens } from '../src/shared/tokens.js';
import {
  OpenWeatherProvider,
  roundCoordinate,
  toWeatherData,
  weatherCondition,
  windDirection,
  WeatherUnavailable,
  type WeatherData,
  type WeatherProvider,
} from '../src/shared/weather.js';
import { Clock, FakeRepository, FakeSessions, makeUser, TEST_SECRET } from './authFakes.js';

const logger = pino({ level: 'silent' });

// El clima del cronómetro (07-CLIMA): las pruebas de eAuction 2.0 (`tests/weather.test.ts`), más las de la ruta.
// Una respuesta de OpenWeatherMap como la que vio eAuction 1.0 el 10-Feb-2026: guardó windSpeed 35.172 (9,77 m/s) y 10 km.
const answer = {
  weather: [{ id: 803 }],
  main: { temp: 22.01, humidity: 70, pressure: 1018 },
  wind: { speed: 9.77, deg: 95 },
  visibility: 10000,
  timezone: -18000,
};

const okFetch = (calls: string[]) =>
  (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as typeof fetch;

describe('weather mapping of the 1.0', () => {
  it('maps OpenWeatherMap codes to the 16 conditions of the 1.0', () => {
    expect([200, 301, 500, 504, 511, 520, 531, 600, 701, 711, 762, 771, 781, 800, 801, 802, 803, 804, 505].map(weatherCondition)).toEqual([
      'thunderstorm',
      'drizzle',
      'lightRain',
      'lightRain',
      'sleet',
      'rain',
      'rain',
      'snow',
      'mist',
      'fog',
      'fog',
      'windy',
      'unknown',
      'clear',
      'partlyCloudy',
      'cloudy',
      'cloudy',
      'overcast',
      'unknown',
    ]);
  });

  it('maps degrees to the 8 directions with the borders of the 1.0', () => {
    expect([0, 22.4, 22.5, 67.5, 112.5, 157.5, 202.5, 247.5, 292.5, 337.4, 337.5, 360, -45].map(windDirection)).toEqual([
      'N',
      'N',
      'NE',
      'E',
      'SE',
      'S',
      'SW',
      'W',
      'NW',
      'NW',
      'N',
      'N',
      'NW',
    ]);
  });

  it('stores the same keys and units as the 1.0: km/h, km, hPa and the local time of the track', () => {
    const now = Date.UTC(2026, 1, 10, 16, 1, 12, 525);
    expect(toWeatherData(answer, now)).toEqual({
      temperature: 22.01,
      humidity: 70,
      windSpeed: 35.172,
      windDirection: 'E',
      condition: 'cloudy',
      visibility: 10,
      pressure: 1018,
      recordedAt: '2026-02-10T11:01:12.525',
    });
    // Sin visibilidad, la 1.0 asume 10 km.
    expect(toWeatherData({ ...answer, visibility: undefined }, now).visibility).toBe(10);
    expect(() => toWeatherData({ main: {} }, now)).toThrow(WeatherUnavailable);
  });
});

describe('OpenWeatherProvider', () => {
  it('sends only a rounded location and caches it for 10 minutes', async () => {
    const calls: string[] = [];
    let now = 1_000_000;
    const provider = new OpenWeatherProvider('key', logger, okFetch(calls), () => now);
    await provider.current(38.04567, -84.60123);
    expect(calls[0]).toContain('lat=38.05&lon=-84.6&units=metric');
    await provider.current(38.0461, -84.6009);
    expect(calls).toHaveLength(1);
    now += 10 * 60_000;
    await provider.current(38.0461, -84.6009);
    expect(calls).toHaveLength(2);
    expect(roundCoordinate(-84.605)).toBe(-84.6);
  });

  it('turns a rejection or a network failure into WeatherUnavailable', async () => {
    const rejected = new OpenWeatherProvider('key', logger, (async () => new Response('{}', { status: 401 })) as typeof fetch);
    await expect(rejected.current(1, 1)).rejects.toBeInstanceOf(WeatherUnavailable);
    const down = new OpenWeatherProvider('key', logger, (async () => {
      throw new Error('offline');
    }) as typeof fetch);
    await expect(down.current(1, 1)).rejects.toBeInstanceOf(WeatherUnavailable);
    expect(new OpenWeatherProvider('', logger).enabled).toBe(false);
  });
});

describe('weather query', () => {
  it('takes a valid location and nothing else', () => {
    expect(weatherQuerySchema.safeParse({ lat: '38.04', lon: '-84.6' }).success).toBe(true);
    expect(weatherQuerySchema.safeParse({ lat: '91', lon: '0' }).success).toBe(false);
    expect(weatherQuerySchema.safeParse({ lat: '0', lon: '-181' }).success).toBe(false);
    expect(weatherQuerySchema.safeParse({ lat: '0' }).success).toBe(false);
    expect(weatherQuerySchema.safeParse({ lat: '0', lon: '0', appid: 'x' }).success).toBe(false);
  });
});

// La ruta con sesión, con un proveedor falso: nunca sale a internet.
const SAMPLE: WeatherData = {
  temperature: 24.2,
  humidity: 70,
  windSpeed: 9.36,
  windDirection: 'NE',
  condition: 'partlyCloudy',
  visibility: 10,
  pressure: 1013,
  recordedAt: '2026-12-09T06:42:10.000',
};

class FakeWeather implements WeatherProvider {
  constructor(
    public enabled = true,
    public fails = false,
  ) {}
  readonly calls: [number, number][] = [];
  async current(lat: number, lon: number): Promise<WeatherData> {
    this.calls.push([lat, lon]);
    if (this.fails) throw new WeatherUnavailable('down');
    return SAMPLE;
  }
}

function buildWeather(provider: WeatherProvider) {
  const users = new FakeRepository(new Clock());
  const sessions = new FakeSessions();
  const tokens = new Tokens(TEST_SECRET, 3600);
  const logger = pino({ level: 'silent' });
  const app = express();
  app.use('/weather', weatherRoutes(authenticate(tokens, sessions as unknown as Sessions, logger), new WeatherService(provider, users as unknown as AuthRepository)));
  app.use(errorHandler(logger));
  async function signedIn() {
    const user = users.add(makeUser());
    await sessions.register({
      idUser: user.id,
      deviceId: 'device-a',
      platform: 'ios',
      deviceBrand: 'Apple',
      deviceModel: 'iPhone',
      appVersion: '2.5.0+250',
      osVersion: '18',
      userAgent: null,
      ip: '127.0.0.1',
    });
    return { user, auth: { Authorization: `Bearer ${tokens.sign({ idUser: user.id, deviceId: 'device-a' })}` } };
  }
  return { app, users, signedIn };
}

describe('GET /weather', () => {
  it('answers the weather to any active account with a session', async () => {
    const provider = new FakeWeather();
    const weather = buildWeather(provider);
    const { auth } = await weather.signedIn();
    const response = await request(weather.app).get('/weather?lat=9.93&lon=-84.08').set(auth);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(SAMPLE);
    expect(provider.calls).toEqual([[9.93, -84.08]]);
  });

  it('asks for a session and an active account', async () => {
    const weather = buildWeather(new FakeWeather());
    const none = await request(weather.app).get('/weather?lat=1&lon=1');
    expect(none.status).toBe(401);
    expect(none.body.error.code).toBe('UNAUTHORIZED');
    const { user, auth } = await weather.signedIn();
    weather.users.users.get(user.id)!.status = 0;
    const disabled = await request(weather.app).get('/weather?lat=1&lon=1').set(auth);
    expect(disabled.status).toBe(403);
    expect(disabled.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('rejects a bad location with 400', async () => {
    const weather = buildWeather(new FakeWeather());
    const { auth } = await weather.signedIn();
    for (const query of ['lat=91&lon=0', 'lat=0', 'lat=x&lon=1', 'lat=1&lon=1&appid=x']) {
      const response = await request(weather.app).get(`/weather?${query}`).set(auth);
      expect(response.status, query).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('answers 503 WEATHER_UNAVAILABLE without a key or with the service down', async () => {
    for (const provider of [new FakeWeather(false), new FakeWeather(true, true)]) {
      const weather = buildWeather(provider);
      const { auth } = await weather.signedIn();
      const response = await request(weather.app).get('/weather?lat=1&lon=1').set(auth);
      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe('WEATHER_UNAVAILABLE');
      expect(response.body.error.message).toBe('The weather is not available right now.');
    }
  });
});
