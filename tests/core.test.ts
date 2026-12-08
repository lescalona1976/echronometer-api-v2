import express from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../src/core/config.js';
import { AppError } from '../src/core/errors.js';
import { createLogger } from '../src/core/logger.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { validate } from '../src/middleware/validate.js';

describe('loadConfig', () => {
  const valid = {
    DB_USER: 'user',
    DB_PASSWORD: 'password',
    DB_NAME: 'echronometer_test',
    JWT_SECRET: 'j'.repeat(32),
    EMAIL_CODE_SECRET: 'e'.repeat(32),
  };

  it('applies safe defaults', () => {
    const config = loadConfig(valid);

    expect(config.env).toBe('development');
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(4400);
  });

  it('takes the port from the environment', () => {
    expect(loadConfig({ ...valid, PORT: '4401' }).port).toBe(4401);
  });

  it('fails when a value is invalid', () => {
    expect(() => loadConfig({ ...valid, PORT: 'abc' })).toThrow('Invalid environment variables: PORT');
  });

  it('fails when a required value is missing', () => {
    expect(() => loadConfig({ ...valid, DB_PASSWORD: undefined })).toThrow('DB_PASSWORD');
  });

  it('refuses the production database outside production', () => {
    expect(() => loadConfig({ ...valid, DB_NAME: 'echronometer' })).toThrow('production database');
    expect(() => loadConfig({ ...valid, DB_NAME: 'echronometer', NODE_ENV: 'test' })).toThrow();
    expect(loadConfig({ ...valid, DB_NAME: 'echronometer', NODE_ENV: 'production' }).db.name).toBe('echronometer');
  });

  it('requires both secrets with at least 32 characters', () => {
    expect(() => loadConfig({ ...valid, JWT_SECRET: 'short' })).toThrow('JWT_SECRET');
    expect(() => loadConfig({ ...valid, EMAIL_CODE_SECRET: undefined })).toThrow('EMAIL_CODE_SECRET');
  });

  it('never sends real mail outside production, and logs codes only outside production', () => {
    expect(() => loadConfig({ ...valid, MAIL_ENABLED: 'true' })).toThrow('real mail outside production');
    expect(loadConfig(valid).mail).toMatchObject({ enabled: false, logCodes: true });

    const smtp = { SMTP_HOST: 'smtp.example.invalid', SMTP_USER: 'u', SMTP_PASSWORD: 'p', MAIL_FROM: 'App <a@example.invalid>' };
    const production = loadConfig({ ...valid, ...smtp, NODE_ENV: 'production', MAIL_ENABLED: 'true' });
    expect(production.mail).toMatchObject({ enabled: true, logCodes: false });
    expect(() => loadConfig({ ...valid, NODE_ENV: 'production', MAIL_ENABLED: 'true' })).toThrow('SMTP_HOST');
  });

  it('takes the signup copy list from the environment', () => {
    expect(loadConfig(valid).mail.signupBcc).toBe('');
    expect(loadConfig({ ...valid, ADMIN_SIGNUP_BCC: 'a@example.invalid' }).mail.signupBcc).toBe('a@example.invalid');
  });
});

describe('createLogger', () => {
  it('builds a logger with the requested level', () => {
    expect(createLogger('warn').level).toBe('warn');
  });
});

describe('errorHandler', () => {
  function appThatThrows(error: unknown) {
    const app = express();
    app.get('/', () => {
      throw error;
    });
    app.use(errorHandler(pino({ level: 'silent' })));
    return app;
  }

  it('maps a known error to its status and code', async () => {
    const response = await request(appThatThrows(new AppError('FORBIDDEN', 'Not allowed'))).get('/');

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: { code: 'FORBIDDEN', message: 'Not allowed' } });
  });

  it('sends the details when there are any', async () => {
    const details = [{ path: 'name', message: 'Required' }];
    const response = await request(appThatThrows(new AppError('VALIDATION_FAILED', 'Invalid request', details))).get('/');

    expect(response.status).toBe(400);
    expect(response.body.error.details).toEqual(details);
  });

  it('hides the details of an unexpected error', async () => {
    const response = await request(appThatThrows(new Error('secret table name'))).get('/');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
    expect(JSON.stringify(response.body)).not.toContain('secret');
  });
});

describe('validate', () => {
  const app = express();
  app.use(express.json());
  app.post('/', validate(z.object({ name: z.string() }).strict()), (_req, res) => {
    res.json(res.locals.body);
  });
  app.use(errorHandler(pino({ level: 'silent' })));

  it('passes valid data', async () => {
    const response = await request(app).post('/').send({ name: 'ok' });

    expect(response.body).toEqual({ name: 'ok' });
  });

  it('rejects unknown keys instead of dropping them', async () => {
    const response = await request(app).post('/').send({ name: 'ok', idUser: 'x' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });
});
