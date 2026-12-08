import express from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Db } from '../src/core/db.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { requireSupportedVersion, type VersionChecker } from '../src/middleware/requireSupportedVersion.js';
import { validate } from '../src/middleware/validate.js';
import { MESSAGES } from '../src/shared/messages.js';
import { buildFrom, evaluatePolicy, VersionPolicy } from '../src/shared/versionPolicy.js';

const silent = pino({ level: 'silent' });
const force = { mode: 'force' as const, minIos: 250, minAndroid: 252, blockUnknown: true };

describe('evaluatePolicy', () => {
  it('reads the build after the last plus sign', () => {
    expect(buildFrom('2.5.0+250')).toBe(250);
    expect(buildFrom('2.5.0')).toBeNull();
    expect(buildFrom('2.5.0+abc')).toBeNull();
  });

  it('lets the 2.5 build through its own minimum', () => {
    expect(evaluatePolicy(force, '2.5.0+250', 'iOS').blocked).toBe(false);
  });

  it('blocks the 2.3.1 once the minimum is the 2.5', () => {
    expect(evaluatePolicy(force, '2.3.1+152', 'iOS')).toEqual({ blocked: true, build: 152, minBuild: 250 });
  });

  it('applies the minimum of each platform', () => {
    expect(evaluatePolicy(force, '2.5.0+251', 'iOS').blocked).toBe(false);
    expect(evaluatePolicy(force, '2.5.0+251', 'Android').blocked).toBe(true);
  });

  it('uses the most permissive minimum for an unknown platform', () => {
    expect(evaluatePolicy(force, '2.5.0+250', 'web').minBuild).toBe(250);
  });

  it('blocks an unknown version only when the switch says so', () => {
    expect(evaluatePolicy(force, '2.5.0', 'iOS').blocked).toBe(true);
    expect(evaluatePolicy({ ...force, blockUnknown: false }, '2.5.0', 'iOS').blocked).toBe(false);
  });

  it('never blocks when the policy is off', () => {
    expect(evaluatePolicy({ ...force, mode: 'off' }, '1.0.0+1', 'iOS').blocked).toBe(false);
  });
});

describe('VersionPolicy', () => {
  it('lets everyone through when the table cannot be read', async () => {
    const failingDb = {
      query: async () => {
        throw new Error('Table does not exist');
      },
    } as unknown as Db;

    const verdict = await new VersionPolicy(failingDb, silent).evaluate('1.0.0+1', 'iOS');

    expect(verdict.blocked).toBe(false);
  });

  it('reads the minimums from the table', async () => {
    const rows = [
      { configKey: 'mode', configValue: 'force' },
      { configKey: 'min_build_ios', configValue: '250' },
      { configKey: 'min_build_android', configValue: '250' },
      { configKey: 'block_unknown_version', configValue: '1' },
    ];
    const db = { query: async () => [rows, []] } as unknown as Db;

    const verdict = await new VersionPolicy(db, silent).evaluate('2.3.1+152', 'Android');

    expect(verdict).toEqual({ blocked: true, build: 152, minBuild: 250 });
  });
});

describe('requireSupportedVersion', () => {
  function appWith(checker: VersionChecker) {
    const app = express();
    app.use(express.json());
    app.post(
      '/',
      validate(z.object({ appVersion: z.string().optional(), platform: z.string().optional() }).strict()),
      requireSupportedVersion(checker),
      (_req, res) => {
        res.json({ passed: true });
      },
    );
    app.use(errorHandler(silent));
    return app;
  }

  const checker: VersionChecker = { evaluate: async (appVersion, platform) => evaluatePolicy(force, appVersion, platform) };

  it('answers 426 UPDATE_REQUIRED to an old build', async () => {
    const response = await request(appWith(checker)).post('/').send({ appVersion: '2.3.1+152', platform: 'iOS' });

    expect(response.status).toBe(426);
    expect(response.body).toEqual({
      error: { code: 'UPDATE_REQUIRED', message: MESSAGES.UPDATE_REQUIRED, details: { minBuild: 250, currentBuild: 152 } },
    });
  });

  it('lets a current build through', async () => {
    const response = await request(appWith(checker)).post('/').send({ appVersion: '2.5.0+252', platform: 'Android' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ passed: true });
  });

  it('treats a missing version as unknown', async () => {
    const response = await request(appWith(checker)).post('/').send({ platform: 'iOS' });

    expect(response.status).toBe(426);
    expect(response.body.error.details).toEqual({ minBuild: null, currentBuild: null });
  });

  it('sends an unexpected failure to the error handler', async () => {
    const broken: VersionChecker = {
      evaluate: async () => {
        throw new Error('boom');
      },
    };
    const response = await request(appWith(broken)).post('/').send({ appVersion: '2.5.0+250', platform: 'iOS' });

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
  });
});
