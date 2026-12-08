import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Db } from '../src/core/db.js';
import { testConfig } from './testConfig.js';

// Estas rutas no tocan la base: si alguna la usara, esta prueba fallaría.
const app = createApp({ logger: pino({ level: 'silent' }), db: {} as Db, config: testConfig });

describe('app', () => {
  it('responds to the health check', async () => {
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('mounts routes without the /v2 prefix: nginx strips it', async () => {
    const response = await request(app).get('/v2/health');

    expect(response.status).toBe(404);
  });

  it('returns the standard error shape for unknown routes', async () => {
    const response = await request(app).get('/nothing-here');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });
  });

  it('rejects malformed JSON without leaking parser details', async () => {
    const response = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{bad json');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: { code: 'VALIDATION_FAILED', message: 'Invalid request body' },
    });
  });

  it('does not reveal the framework', async () => {
    const response = await request(app).get('/health');

    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('gives every response a request id', async () => {
    const response = await request(app).get('/health');

    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps a safe request id from the caller and replaces an unsafe one', async () => {
    const kept = await request(app).get('/health').set('X-Request-Id', 'abc12345-from-nginx');
    const replaced = await request(app).get('/health').set('X-Request-Id', 'bad id <script>');

    expect(kept.headers['x-request-id']).toBe('abc12345-from-nginx');
    expect(replaced.headers['x-request-id']).not.toBe('bad id <script>');
    expect(replaced.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
