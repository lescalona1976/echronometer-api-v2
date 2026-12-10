// Certificación del clima (07-CLIMA, 9-Dic-2026): `GET /weather` del API 2.0 con la llave real, contra lo que hace la 2.3.1
// (el teléfono llama directo a OpenWeatherMap y convierte), y contra el formato de los trabajos con clima que ya hay en
// `echronometer_test`. No escribe nada: ni en la base ni en el servidor. La llave no se imprime nunca.
// Uso: npm run build && node scripts/certify-weather.mjs
import express from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { loadConfig } from '../dist/core/config.js';
import { createDb } from '../dist/core/db.js';
import { errorHandler } from '../dist/middleware/errorHandler.js';
import { weatherRoutes } from '../dist/modules/weather/weather.routes.js';
import { WeatherService } from '../dist/modules/weather/weather.service.js';
import { OpenWeatherProvider } from '../dist/shared/weather.js';

const TEST_DB = 'echronometer_test';
const KEYS = ['temperature', 'humidity', 'windSpeed', 'windDirection', 'condition', 'visibility', 'pressure', 'recordedAt'];
// Tres hipódromos de referencia (puntos públicos).
const POINTS = [
  ['Keeneland', 38.0453, -84.6077],
  ['Gulfstream Park', 25.9817, -80.1395],
  ['Santa Anita', 34.1397, -118.0442],
];

process.loadEnvFile('.env');
const config = loadConfig();
const logger = pino({ level: 'silent' });

let ok = 0;
let bad = 0;
const check = (label, pass) => {
  if (pass) ok += 1;
  else bad += 1;
  console.log(`${pass ? 'OK ' : 'MAL'} ${label}`);
};

// La ruta y el servicio reales con el proveedor real. La sesión y la cuenta se dan por buenas (las prueban
// `tests/weather.test.ts` y la certificación del acceso): así no hace falta escribir una sesión en la base.
let fetches = 0;
const countingFetch = (...args) => {
  fetches += 1;
  return fetch(...args);
};
function appWith(apiKey) {
  const provider = new OpenWeatherProvider(apiKey, logger, countingFetch);
  const users = { findUserById: async (idUser) => ({ id: idUser, status: 1 }) };
  const requireAuth = (_req, res, next) => {
    res.locals.auth = { idUser: 'certify', deviceId: 'certify' };
    next();
  };
  const app = express();
  app.use('/weather', weatherRoutes(requireAuth, new WeatherService(provider, users)));
  app.use(errorHandler(logger));
  return app;
}

// Lo que hace la 2.3.1 en el teléfono (`weather_service.dart:89-374`), sin la app: la misma consulta y la misma conversión.
const DIRECTIONS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
async function like231(lat, lon) {
  const url = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&units=metric&appid=${encodeURIComponent(config.weather.apiKey)}`;
  const data = await (await fetch(url)).json();
  const degrees = (((data.wind?.deg ?? 0) % 360) + 360) % 360;
  return {
    temperature: data.main.temp,
    humidity: data.main.humidity,
    windSpeed: Math.round((data.wind?.speed ?? 0) * 3.6 * 1000) / 1000,
    windDirection: DIRECTIONS[Math.floor((degrees + 22.5) / 45) % 8],
    visibility: (data.visibility ?? 10000) / 1000,
    pressure: data.main.pressure,
    code: data.weather?.[0]?.id,
  };
}

try {
  check('la llave está en el .env (no se muestra)', config.weather.apiKey.length > 0);
  const app = appWith(config.weather.apiKey);

  for (const [name, lat, lon] of POINTS) {
    const rounded = `lat=${Math.round(lat * 100) / 100}&lon=${Math.round(lon * 100) / 100}`;
    const before = fetches;
    let started = performance.now();
    const first = await request(app).get(`/weather?${rounded}`);
    const firstMs = performance.now() - started;
    started = performance.now();
    const second = await request(app).get(`/weather?${rounded}`);
    const secondMs = performance.now() - started;
    const body = first.body;
    check(`${name}: 200 en ${firstMs.toFixed(0)} ms; ${body.temperature} °C, ${body.condition}, viento ${body.windSpeed} km/h ${body.windDirection}, humedad ${body.humidity} %`, first.status === 200);
    check(`${name}: las 8 claves de la 2.3.1, en su orden`, JSON.stringify(Object.keys(body)) === JSON.stringify(KEYS));
    check(`${name}: números y textos donde van`, KEYS.every((key) => typeof body[key] === (['windDirection', 'condition', 'recordedAt'].includes(key) ? 'string' : 'number')));
    check(`${name}: la hora local del hipódromo, sin zona (${body.recordedAt})`, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}$/.test(body.recordedAt));
    check(`${name}: la segunda vez sale de la caché (${secondMs.toFixed(1)} ms, ${fetches - before} consulta a OpenWeatherMap)`, second.status === 200 && fetches - before === 1 && JSON.stringify(second.body) === JSON.stringify(body));

    // La 2.3.1, en el mismo momento: los mismos valores con la misma conversión.
    const old = await like231(Math.round(lat * 100) / 100, Math.round(lon * 100) / 100);
    const same = ['temperature', 'humidity', 'windSpeed', 'windDirection', 'visibility', 'pressure'].every((key) => old[key] === body[key]);
    check(`${name}: igual a la 2.3.1 (temperatura, humedad, viento, rumbo, visibilidad y presión; código ${old.code} → ${body.condition})`, same);
  }

  // Sin llave y con datos malos: el mismo contrato de errores.
  const keyless = await request(appWith('')).get('/weather?lat=1&lon=1');
  check(`sin llave: ${keyless.status} ${keyless.body.error?.code}`, keyless.status === 503 && keyless.body.error?.code === 'WEATHER_UNAVAILABLE');
  const wrongKey = await request(appWith('not-a-key')).get('/weather?lat=1.23&lon=4.56');
  check(`con una llave mala, OpenWeatherMap rechaza: ${wrongKey.status} ${wrongKey.body.error?.code}`, wrongKey.status === 503 && wrongKey.body.error?.code === 'WEATHER_UNAVAILABLE');
  const badQuery = await request(app).get('/weather?lat=91&lon=0');
  check(`fuera de rango: ${badQuery.status} ${badQuery.body.error?.code}`, badQuery.status === 400 && badQuery.body.error?.code === 'VALIDATION_FAILED');

  // El formato que ya tienen los trabajos con clima (base de prueba, copia de producción; solo lectura).
  if (config.db.name !== TEST_DB) throw new Error(`Refusing to read from ${config.db.name}`);
  const db = createDb(config.db);
  try {
    const [[{ current }]] = await db.query('SELECT DATABASE() AS current');
    if (current !== TEST_DB) throw new Error(`Connected to ${current}, not ${TEST_DB}`);
    const [[{ total }]] = await db.query("SELECT COUNT(*) AS total FROM workout WHERE weatherData IS NOT NULL AND weatherData <> 'null'");
    const [rows] = await db.query("SELECT weatherData FROM workout WHERE weatherData IS NOT NULL AND weatherData <> 'null' ORDER BY date DESC LIMIT 50");
    const parsed = rows.map((row) => (typeof row.weatherData === 'string' ? JSON.parse(row.weatherData) : row.weatherData));
    const keySets = new Set(parsed.map((item) => Object.keys(item).sort().join(',')));
    check(`la base de prueba: ${total} trabajos con clima; los 50 más nuevos con las mismas 8 claves (${keySets.size} forma)`, keySets.size === 1 && [...keySets][0] === [...KEYS].sort().join(','));
    const conditions = new Set(parsed.map((item) => item.condition));
    check(`sus condiciones (${[...conditions].join(', ')}) están en la tabla que traduce la app`, [...conditions].every((value) => ['thunderstorm', 'drizzle', 'lightRain', 'sleet', 'rain', 'snow', 'mist', 'fog', 'windy', 'clear', 'partlyCloudy', 'cloudy', 'overcast', 'unknown'].includes(value)));
  } finally {
    await db.end();
  }
} catch (error) {
  bad += 1;
  console.log(`MAL ${error.message}`);
}

console.log(`\n${ok}/${ok + bad} OK`);
process.exit(bad === 0 ? 0 : 1);
