import bcrypt from 'bcryptjs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { readTicket, signTicket } from '../src/modules/files/files.tickets.js';
import { CHRONOMETER_DEFAULTS, readChronometer } from '../src/modules/me/me.preferences.js';
import { md5Hash } from '../src/shared/passwords.js';
import { TEST_SECRET } from './authFakes.js';
import { buildMe, DEVICE_A, DEVICE_B } from './meFakes.js';

const PASSWORD = 'secret123';

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const CHRONOMETER = {
  ...CHRONOMETER_DEFAULTS,
  workoutSurface: 'Turf',
  unassignedHorseColor: 'Chestnut',
  workoutColor: 4294198070,
  isSaveOnStop: true,
  useVolumeButtons: false,
};

describe('session guard on /me and /files', () => {
  it('rejects requests without a token and from a released slot', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();

    expect((await request(me.app).get('/me')).body.error.code).toBe('UNAUTHORIZED');
    expect((await request(me.app).post('/files/uploads').send({})).status).toBe(401);
    expect((await request(me.app).delete('/me').send({ currentPassword: PASSWORD })).status).toBe(401);

    await me.sessions.release(user.id, DEVICE_A);
    const kicked = await request(me.app).get('/me').set(bearer(token));
    expect(kicked.status).toBe(401);
    expect(kicked.body.error.code).toBe('SESSION_KICKED');
  });

  it('answers 401 when the account no longer exists and 403 when it is disabled', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();

    me.users.users.get(user.id)!.status = 0;
    const disabled = await request(me.app).get('/me').set(bearer(token));
    expect(disabled.status).toBe(403);
    expect(disabled.body.error.code).toBe('ACCOUNT_DISABLED');

    me.users.users.delete(user.id);
    const gone = await request(me.app).get('/me/preferences').set(bearer(token));
    expect(gone.status).toBe(401);
    expect(gone.body.error.code).toBe('UNAUTHORIZED');
  });
});

describe('GET and PATCH /me', () => {
  it('returns the profile without the password or its type', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();

    const response = await request(me.app).get('/me').set(bearer(token));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: user.id, email: user.email, firstName: 'Ana', emailVerified: 1, status: 1 });
    for (const hidden of ['password', 'passwordType', 'language', 'createdByV2']) expect(response.body).not.toHaveProperty(hidden);
  });

  it('updates only the fields sent and removes the photo with profileMedia null', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn({ profileMedia: [{ filename: 'x.jpg' }], phoneNumber: '555' });

    const response = await request(me.app)
      .patch('/me')
      .set(bearer(token))
      .send({ firstName: '  Luisa ', phoneNumber: '', profileMedia: null });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ firstName: 'Luisa', lastName: 'Test', phoneNumber: '', profileMedia: null });
    expect(me.users.users.get(user.id)!.email).toBe(user.email);
  });

  it('refuses the email (read only), unknown fields, a photo value and an empty body', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();

    for (const body of [
      { email: 'new@example.invalid' },
      { password: 'other123' },
      { profileMedia: [{ filename: 'someone-else.jpg' }] },
      { firstName: '' },
      {},
    ]) {
      const response = await request(me.app).patch('/me').set(bearer(token)).send(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    }
  });
});

describe('POST /me/password', () => {
  it('checks the md5 password, saves bcrypt, drops the temporary one and revokes only the other phones', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();
    const here = await me.refreshTokens.issue({ idUser: user.id, deviceId: DEVICE_A });
    const other = await me.openSession(user.id, DEVICE_B);
    me.users.temporary.set(user.id, { hash: 'x', expiresAt: me.clock.now + 1000 });

    const response = await request(me.app)
      .post('/me/password')
      .set(bearer(token))
      .send({ currentPassword: PASSWORD, newPassword: 'newsecret1' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ changed: true });
    const stored = me.users.users.get(user.id)!;
    expect(stored.passwordType).toBe('bcrypt');
    expect(await bcrypt.compare('newsecret1', stored.password)).toBe(true);
    expect(me.users.temporary.has(user.id)).toBe(false);
    expect(me.refreshTokens.rows.get(here)!.revoked).toBe(false);
    expect(me.refreshTokens.rows.get(other)!.revoked).toBe(true);
  });

  it('accepts a bcrypt current password', async () => {
    const me = buildMe();
    const { token } = await me.signedIn({ password: bcrypt.hashSync(PASSWORD, 4), passwordType: 'bcrypt' });

    const response = await request(me.app).post('/me/password').set(bearer(token)).send({ currentPassword: PASSWORD, newPassword: 'newsecret1' });
    expect(response.status).toBe(200);
  });

  it('answers 401 to a wrong password and 429 after 5 failures, even with the right one', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await request(me.app).post('/me/password').set(bearer(token)).send({ currentPassword: 'wrong1', newPassword: 'newsecret1' });
      expect(wrong.status).toBe(401);
      expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    }
    const blocked = await request(me.app).post('/me/password').set(bearer(token)).send({ currentPassword: PASSWORD, newPassword: 'newsecret1' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(me.users.users.get(user.id)!.password).toBe(md5Hash(PASSWORD));

    me.clock.advance(15 * 60 + 1);
    const later = await request(me.app).post('/me/password').set(bearer(token)).send({ currentPassword: PASSWORD, newPassword: 'newsecret1' });
    expect(later.status).toBe(200);
  });

  it('validates the new password length', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();
    const response = await request(me.app).post('/me/password').set(bearer(token)).send({ currentPassword: PASSWORD, newPassword: '12345' });
    expect(response.status).toBe(400);
  });
});

describe('GET /me/devices and /me/logins', () => {
  it('lists the slots with the current one marked, and the recent logins', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();
    await me.openSession(user.id, DEVICE_B);
    me.logins.push({ registerDate: '2026-12-08 10:00:00', deviceId: DEVICE_A, city: 'San José', regionName: 'SJ', country: 'Costa Rica', isp: 'ISP' });

    const devices = await request(me.app).get('/me/devices').set(bearer(token));
    expect(devices.status).toBe(200);
    expect(devices.body.devices).toHaveLength(2);
    expect(devices.body.devices.find((device: { deviceId: string }) => device.deviceId === DEVICE_A).current).toBe(true);
    expect(devices.body.devices.find((device: { deviceId: string }) => device.deviceId === DEVICE_B).current).toBe(false);

    const logins = await request(me.app).get('/me/logins').set(bearer(token));
    expect(logins.status).toBe(200);
    expect(logins.body.logins).toEqual(me.logins);
  });
});

describe('GET and PUT /me/preferences', () => {
  it('returns the 2.3.1 defaults when nothing is stored', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();

    const response = await request(me.app).get('/me/preferences').set(bearer(token));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ chronometer: CHRONOMETER_DEFAULTS, updatedAt: null });
    expect(Object.keys(CHRONOMETER_DEFAULTS)).toHaveLength(12);
    expect(CHRONOMETER_DEFAULTS).toMatchObject({ workoutSurface: 'Dirt', workoutColor: 4278190080, useVolumeButtons: true, isPaddock: false });
  });

  it('saves the 12 values and lets the newest phone timestamp win', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();
    const at = (minutes: number) => new Date(me.clock.now + minutes * 60_000).toISOString();

    const first = await request(me.app).put('/me/preferences').set(bearer(token)).send({ chronometer: CHRONOMETER, updatedAt: at(0) });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ chronometer: CHRONOMETER, updatedAt: at(0), applied: true });

    // Un teléfono con un cambio más viejo no pisa el nuevo: recibe lo guardado.
    const older = await request(me.app)
      .put('/me/preferences')
      .set(bearer(token))
      .send({ chronometer: CHRONOMETER_DEFAULTS, updatedAt: at(-5) });
    expect(older.body).toEqual({ chronometer: CHRONOMETER, updatedAt: at(0), applied: false });

    // El mismo envío repetido se aplica igual.
    const retry = await request(me.app).put('/me/preferences').set(bearer(token)).send({ chronometer: CHRONOMETER, updatedAt: at(0) });
    expect(retry.body.applied).toBe(true);

    const newer = await request(me.app)
      .put('/me/preferences')
      .set(bearer(token))
      .send({ chronometer: CHRONOMETER_DEFAULTS, updatedAt: at(5) });
    expect(newer.body.applied).toBe(true);
    expect((await request(me.app).get('/me/preferences').set(bearer(token))).body).toEqual({ chronometer: CHRONOMETER_DEFAULTS, updatedAt: at(5) });
  });

  it('normalizes a timestamp with an offset to UTC', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();
    const response = await request(me.app)
      .put('/me/preferences')
      .set(bearer(token))
      .send({ chronometer: CHRONOMETER, updatedAt: '2026-12-07T09:00:00-06:00' });
    expect(response.body.updatedAt).toBe('2026-12-07T15:00:00.000Z');
  });

  it('refuses incomplete, unknown or out-of-range values and a timestamp more than a day ahead', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();
    const now = new Date(me.clock.now).toISOString();
    const { useVolumeButtons: _missing, ...incomplete } = CHRONOMETER;

    for (const body of [
      { chronometer: incomplete, updatedAt: now },
      { chronometer: { ...CHRONOMETER, extra: 1 }, updatedAt: now },
      { chronometer: { ...CHRONOMETER, workoutSurface: 'Sand' }, updatedAt: now },
      { chronometer: { ...CHRONOMETER, unassignedHorseColor: 'Purple' }, updatedAt: now },
      { chronometer: { ...CHRONOMETER, lapFontColor: 4294967296 }, updatedAt: now },
      { chronometer: { ...CHRONOMETER, workoutColor: '4278190080' }, updatedAt: now },
      { chronometer: { ...CHRONOMETER, isPaddock: 'true' }, updatedAt: now },
      { chronometer: CHRONOMETER, updatedAt: 'yesterday' },
      { chronometer: CHRONOMETER },
      { chronometer: CHRONOMETER, updatedAt: new Date(me.clock.now + 25 * 3600 * 1000).toISOString() },
    ]) {
      const response = await request(me.app).put('/me/preferences').set(bearer(token)).send(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('reads stored values key by key, falling back to the default for invalid ones', () => {
    expect(readChronometer(null)).toEqual(CHRONOMETER_DEFAULTS);
    expect(readChronometer({ workoutSurface: 'Turf', workoutColor: 'red', isPaddock: true, other: 1 })).toEqual({
      ...CHRONOMETER_DEFAULTS,
      workoutSurface: 'Turf',
      isPaddock: true,
    });
  });
});

describe('POST /me/support', () => {
  it('mails the user in their language and answers with the request number', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn({ language: 'es' });

    const response = await request(me.app).post('/me/support').set(bearer(token)).send({ message: '  The stopwatch froze today.  ' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ sent: true, requestNumber: Math.round(me.clock.now / 1000) });
    expect(me.mailer.sent).toEqual([{ kind: 'support', to: user.email, message: 'The stopwatch froze today.', language: 'es' }]);
  });

  it('validates the length, ignores any idUser in the body and answers 503 when the mail fails', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();

    expect((await request(me.app).post('/me/support').set(bearer(token)).send({ message: 'short' })).status).toBe(400);
    expect((await request(me.app).post('/me/support').set(bearer(token)).send({ message: 'x'.repeat(1001) })).status).toBe(400);
    expect((await request(me.app).post('/me/support').set(bearer(token)).send({ message: 'Long enough message', idUser: 'other' })).status).toBe(400);

    me.mailer.fail = true;
    const failed = await request(me.app).post('/me/support').set(bearer(token)).send({ message: 'Long enough message' });
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('MAIL_UNAVAILABLE');
  });

  it('allows 5 messages per hour', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();
    const send = () => request(me.app).post('/me/support').set(bearer(token)).send({ message: 'Long enough message' });

    for (let count = 0; count < 5; count += 1) expect((await send()).status).toBe(200);
    const blocked = await send();
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('TOO_MANY_ATTEMPTS');

    me.clock.advance(3600 + 1);
    expect((await send()).status).toBe(200);
  });
});

describe('DELETE /me', () => {
  it('deletes the account with the right password', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();

    const response = await request(me.app).delete('/me').set(bearer(token)).send({ currentPassword: PASSWORD });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ deleted: true });
    expect(me.repository.deletedAccounts).toEqual([user.id]);
    expect((await request(me.app).get('/me').set(bearer(token))).status).toBe(401);
  });

  it('keeps the account with a wrong or missing password and shares the limiter with the password change', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();

    expect((await request(me.app).delete('/me').set(bearer(token)).send({})).status).toBe(400);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await request(me.app).delete('/me').set(bearer(token)).send({ currentPassword: 'wrong1' })).status).toBe(401);
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await request(me.app).post('/me/password').set(bearer(token)).send({ currentPassword: 'wrong1', newPassword: 'newsecret1' })).status).toBe(401);
    }
    const blocked = await request(me.app).delete('/me').set(bearer(token)).send({ currentPassword: PASSWORD });
    expect(blocked.status).toBe(429);
    expect(me.repository.deletedAccounts).toEqual([]);
  });
});

describe('profile photo upload', () => {
  async function permit(me: ReturnType<typeof buildMe>, token: string, body: Record<string, unknown> = {}) {
    return request(me.app).post('/files/uploads').set(bearer(token)).send({ purpose: 'avatar', contentType: 'image/jpeg', size: 1000, ...body });
  }

  it('signs an upload, verifies the file and writes profileMedia in the 2.3.1 format', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();

    const upload = await permit(me, token);
    expect(upload.status).toBe(201);
    expect(upload.body.key).toMatch(/^app\/[0-9a-f]{24}\/avatar\/[0-9a-f-]{36}\.jpg$/);
    expect(upload.body.key).not.toContain(user.id);
    expect(upload.body.upload).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'image/jpeg' } });

    me.store.put(upload.body.key, 1000, 'image/jpeg');
    const complete = await request(me.app).post('/files/uploads/complete').set(bearer(token)).send({ ticket: upload.body.ticket });

    expect(complete.status).toBe(200);
    const expected = [
      {
        type: 'image/jpeg',
        filename: upload.body.key,
        uploadedAt: new Date(me.clock.now).toISOString(),
        uploadedBy: user.id,
        visibility: 'public',
        description: 'Profile picture',
        syncStatus: 1,
      },
    ];
    expect(complete.body).toEqual({ profileMedia: expected });
    expect(me.users.users.get(user.id)!.profileMedia).toEqual(expected);
    expect(me.store.objects.get(upload.body.key)!.public).toBe(true);
  });

  it('refuses other types, oversized files and other purposes', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();

    expect((await permit(me, token, { contentType: 'image/heic' })).status).toBe(400);
    expect((await permit(me, token, { size: 10 * 1024 * 1024 + 1 })).status).toBe(400);
    expect((await permit(me, token, { purpose: 'gallery' })).status).toBe(400);
    expect((await permit(me, token, { idWorkout: 'w1' })).status).toBe(400);
  });

  it('answers 503 STORAGE_UNAVAILABLE without storage', async () => {
    const me = buildMe();
    const { token } = await me.signedIn();
    me.store.uploadsEnabled = false;

    const response = await permit(me, token);
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('STORAGE_UNAVAILABLE');
  });

  it('refuses a foreign, tampered or expired ticket, a missing file and a file that does not match', async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();
    const other = await me.signedIn({ email: 'otro@example.invalid' }, DEVICE_B);
    const complete = (ticket: string, as = token) => request(me.app).post('/files/uploads/complete').set(bearer(as)).send({ ticket });

    const upload = await permit(me, token);
    const { ticket, key } = upload.body as { ticket: string; key: string };

    expect((await complete(ticket, other.token)).status).toBe(400);
    expect((await complete(`${ticket}x`)).status).toBe(400);
    const forged = signTicket('another-secret-that-is-at-least-32-chars', readTicket(TEST_SECRET, ticket, me.clock.now)!);
    expect((await complete(forged)).status).toBe(400);
    expect((await complete(ticket)).body.error.message).toBe('The file was not uploaded');

    me.store.put(key, 999, 'image/jpeg');
    const mismatch = await complete(ticket);
    expect(mismatch.status).toBe(400);
    expect(me.store.deleted).toEqual([key]);
    expect(me.users.users.get(user.id)!.profileMedia).toBeNull();

    me.store.put(key, 1000, 'image/jpeg');
    me.clock.advance(2 * 3600 + 1);
    expect((await complete(ticket)).status).toBe(400);
  });
});
