import { createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';
import express from 'express';
import jwt from 'jsonwebtoken';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { exposesDevCode } from '../src/app.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { authenticate } from '../src/middleware/authenticate.js';
import { hashPassword, md5Hash, verifyPassword } from '../src/shared/passwords.js';
import type { Db } from '../src/core/db.js';
import { RefreshTokens, tombstoneId } from '../src/shared/refreshTokens.js';
import type { Sessions } from '../src/shared/sessions.js';
import { Tokens } from '../src/shared/tokens.js';
import { buildAuth, DEVICE, makeUser, TEST_SECRET } from './authFakes.js';

const PASSWORD = 'secret123';

function login(app: ReturnType<typeof buildAuth>['app'], body: Record<string, unknown>) {
  return request(app).post('/auth/login').send({ email: 'ana@example.invalid', password: PASSWORD, ...DEVICE, ...body });
}

describe('passwords', () => {
  it('verifies md5 and bcrypt by password_type, like the current API', async () => {
    const bcryptHash = await hashPassword(PASSWORD);

    expect(bcryptHash.startsWith('$2b$12$')).toBe(true);
    expect(await verifyPassword(PASSWORD, md5Hash(PASSWORD), 'md5')).toBe(true);
    expect(await verifyPassword(PASSWORD, md5Hash(PASSWORD), null)).toBe(true);
    expect(await verifyPassword(PASSWORD, bcryptHash, 'bcrypt')).toBe(true);
    expect(await verifyPassword('wrong1', bcryptHash, 'bcrypt')).toBe(false);
    // Un md5 marcado como bcrypt no entra, igual que en el API actual.
    expect(await verifyPassword(PASSWORD, md5Hash(PASSWORD), 'bcrypt')).toBe(false);
    expect(await verifyPassword(PASSWORD, '', 'bcrypt')).toBe(false);
  });

  it('reads $2a$ hashes written by other bcrypt libraries', async () => {
    const legacy = bcrypt.hashSync(PASSWORD, 4).replace('$2b$', '$2a$');
    expect(await verifyPassword(PASSWORD, legacy, 'bcrypt')).toBe(true);
  });
});

describe('POST /auth/login', () => {
  it('opens a session with an md5 password and rewrites it in bcrypt', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser());

    const response = await login(auth.app, {});

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ expiresIn: 3600, user: { id: user.id, email: user.email, emailVerified: 1 } });
    expect(response.body.user).not.toHaveProperty('password');
    expect(response.body.user).not.toHaveProperty('passwordType');
    expect(response.body).not.toHaveProperty('deviceId');
    expect(auth.tokens.verify(response.body.token)).toEqual({ idUser: user.id, deviceId: DEVICE.deviceId });

    const stored = auth.repository.users.get(user.id)!;
    expect(stored.passwordType).toBe('bcrypt');
    expect(await bcrypt.compare(PASSWORD, stored.password)).toBe(true);
    expect(auth.accessRecords).toEqual([user.id]);
    expect(auth.repository.lastAccess.has(user.id)).toBe(true);
  });

  it('opens a session with a bcrypt password and leaves it alone', async () => {
    const auth = buildAuth();
    const hash = await hashPassword(PASSWORD);
    const user = auth.repository.add(makeUser({ password: hash, passwordType: 'bcrypt' }));

    expect((await login(auth.app, {})).status).toBe(200);
    expect(auth.repository.users.get(user.id)!.password).toBe(hash);
  });

  it('rejects a wrong password and an unknown email the same way', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser());

    const wrong = await login(auth.app, { password: 'wrong-password' });
    const unknown = await login(auth.app, { email: 'nobody@example.invalid' });

    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.body).toEqual(wrong.body);
  });

  it('says the account is disabled only after a correct password', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser({ status: 0 }));

    expect((await login(auth.app, { password: 'wrong-password' })).body.error.code).toBe('INVALID_CREDENTIALS');
    const response = await login(auth.app, {});
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('blocks an unverified account, sends a code and does not open a session', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser({ emailVerified: 0, language: 'es' }));

    const response = await login(auth.app, {});

    expect(response.status).toBe(403);
    expect(response.body.error).toMatchObject({
      code: 'EMAIL_NOT_VERIFIED',
      details: { email: user.email, resendAfterSeconds: 120 },
    });
    expect(auth.mailer.sent).toEqual([expect.objectContaining({ kind: 'verificationCode', to: user.email, language: 'es' })]);
    expect(auth.sessions.rows.size).toBe(0);
  });

  it('does not send a second code within 2 minutes', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser({ emailVerified: 0 }));

    await login(auth.app, {});
    auth.clock.advance(30);
    const second = await login(auth.app, {});

    expect(second.body.error.details.resendAfterSeconds).toBe(90);
    expect(auth.mailer.sent).toHaveLength(1);
  });

  it('accepts the temporary password once, makes it the real one and marks the email verified', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser({ emailVerified: 0 }));
    await auth.repository.saveTemporaryPassword(user.id, 'temp-0123456789', 24);

    const response = await login(auth.app, { password: 'temp-0123456789' });

    expect(response.status).toBe(200);
    expect(response.body.user.emailVerified).toBe(1);
    const stored = auth.repository.users.get(user.id)!;
    expect(stored.emailVerified).toBe(1);
    expect(stored.passwordType).toBe('bcrypt');
    expect(await bcrypt.compare('temp-0123456789', stored.password)).toBe(true);
    expect(auth.repository.temporary.has(user.id)).toBe(false);
  });

  it('keeps the real password working while a temporary one exists, and expires the temporary after 24 h', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser());
    await auth.repository.saveTemporaryPassword(user.id, 'temp-0123456789', 24);

    expect((await login(auth.app, { deviceId: 'device-a' })).status).toBe(200);
    auth.clock.advance(24 * 3600 + 1);
    expect((await login(auth.app, { password: 'temp-0123456789' })).body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('refuses an old build before looking at the password', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser());

    const response = await login(auth.app, { appVersion: '2.3.1+152', password: 'wrong-password' });

    expect(response.status).toBe(426);
    expect(response.body.error).toMatchObject({ code: 'UPDATE_REQUIRED', details: { minBuild: 250, currentBuild: 152 } });
  });

  it('blocks the IP after 20 failures, and only failures count', async () => {
    const auth = buildAuth();
    // Un bcrypt de costo 4: 50 logins con costo 12 (o con la reescritura de md5) tardarían 10 segundos.
    auth.repository.add(makeUser({ password: bcrypt.hashSync(PASSWORD, 4), passwordType: 'bcrypt' }));

    for (let attempt = 0; attempt < 30; attempt += 1) await login(auth.app, {});
    for (let attempt = 0; attempt < 20; attempt += 1) await login(auth.app, { password: 'wrong-password' });

    const blocked = await login(auth.app, {});
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('TOO_MANY_ATTEMPTS');

    auth.clock.advance(15 * 60 + 1);
    expect((await login(auth.app, {})).status).toBe(200);
  });

  it('enforces one device per account, lets the known device in and honors per-user exceptions', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser());

    expect((await login(auth.app, { deviceId: 'phone-1' })).status).toBe(200);
    expect((await login(auth.app, { deviceId: 'phone-1' })).status).toBe(200);

    const second = await login(auth.app, { deviceId: 'phone-2' });
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({
      code: 'DEVICE_LIMIT',
      details: { maxDevices: 1, activeDevices: 1, devices: [expect.objectContaining({ deviceId: 'phone-1' })] },
    });
    expect(auth.sessions.blocks).toHaveLength(1);

    auth.sessions.limits.set(user.id, 3);
    expect((await login(auth.app, { deviceId: 'phone-2' })).status).toBe(200);
    expect((await login(auth.app, { deviceId: 'phone-3' })).status).toBe(200);
  });

  it('only records the block in report mode', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser());
    auth.sessions.mode = 'report';

    await login(auth.app, { deviceId: 'phone-1' });
    expect((await login(auth.app, { deviceId: 'phone-2' })).status).toBe(200);
    expect(auth.sessions.blocks).toHaveLength(1);
  });

  it('rejects unknown fields', async () => {
    const auth = buildAuth();
    const response = await login(auth.app, { isAdmin: true });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('POST /auth/register', () => {
  const body = { firstName: 'Nuevo', lastName: 'Usuario', email: 'new@example.invalid', password: PASSWORD, ...DEVICE, language: 'es' };

  it('creates an unverified bcrypt account, sends the code and opens no session', async () => {
    const auth = buildAuth();

    const response = await request(auth.app).post('/auth/register').send(body);

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ verificationRequired: true, email: 'new@example.invalid', resendAfterSeconds: 120 });
    const stored = await auth.repository.findUserByEmail('new@example.invalid');
    expect(stored).toMatchObject({ emailVerified: 0, passwordType: 'bcrypt', language: 'es' });
    expect(auth.mailer.sent).toEqual([expect.objectContaining({ kind: 'verificationCode', to: 'new@example.invalid' })]);
    expect(auth.sessions.rows.size).toBe(0);
    expect(auth.refreshTokens.rows.size).toBe(0);
  });

  it('stores the email in lower case', async () => {
    const auth = buildAuth();
    await request(auth.app).post('/auth/register').send({ ...body, email: 'New@Example.Invalid' });
    expect(await auth.repository.findUserByEmail('new@example.invalid')).not.toBeNull();
  });

  it('refuses a repeated email', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser({ email: 'new@example.invalid' }));

    const response = await request(auth.app).post('/auth/register').send(body);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('EMAIL_ALREADY_USED');
  });

  it('keeps the account when the code mail fails', async () => {
    const auth = buildAuth();
    auth.mailer.fail = true;

    expect((await request(auth.app).post('/auth/register').send(body)).status).toBe(201);
    expect(await auth.repository.findUserByEmail('new@example.invalid')).not.toBeNull();
  });

  it('refuses an old build and counts every attempt from the IP', async () => {
    const auth = buildAuth();

    expect((await request(auth.app).post('/auth/register').send({ ...body, appVersion: '2.3.1+152' })).status).toBe(426);
    for (let attempt = 0; attempt < 9; attempt += 1) {
      await request(auth.app).post('/auth/register').send({ ...body, email: `n${attempt}@example.invalid` });
    }
    const blocked = await request(auth.app).post('/auth/register').send({ ...body, email: 'late@example.invalid' });
    expect(blocked.status).toBe(429);
  });
});

describe('POST /auth/email/verify', () => {
  async function registered() {
    const auth = buildAuth();
    await request(auth.app)
      .post('/auth/register')
      .send({ firstName: 'Nuevo', lastName: 'Usuario', email: 'new@example.invalid', password: PASSWORD, ...DEVICE });
    const user = (await auth.repository.findUserByEmail('new@example.invalid'))!;
    return { auth, user, code: auth.codes.codeOf(user.id)! };
  }

  function verify(auth: ReturnType<typeof buildAuth>, code: string, extra: Record<string, unknown> = {}) {
    return request(auth.app).post('/auth/email/verify').send({ email: 'new@example.invalid', code, ...DEVICE, ...extra });
  }

  it('verifies and opens the session in one step, and welcomes a new account', async () => {
    const { auth, user, code } = await registered();

    const response = await verify(auth, code);

    expect(response.status).toBe(200);
    expect(response.body.user).toMatchObject({ id: user.id, emailVerified: 1 });
    expect(response.body).not.toHaveProperty('welcome');
    expect(auth.sessions.rows.size).toBe(1);
    expect(auth.mailer.sent.map((mail) => mail.kind)).toEqual(['verificationCode', 'welcome']);
  });

  it('does not welcome an account created by the 2.3.1', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser({ email: 'new@example.invalid', emailVerified: 0, createdByV2: 0 }));
    const issued = await auth.codes.issue(user.id);

    expect((await verify(auth, issued.issued ? issued.code : '')).status).toBe(200);
    expect(auth.mailer.sent.map((mail) => mail.kind)).toEqual([]);
  });

  it('counts wrong codes and kills the code on the fifth', async () => {
    const { auth } = await registered();

    const first = await verify(auth, '000000');
    expect(first.status).toBe(400);
    expect(first.body.error).toMatchObject({ code: 'INVALID_CODE', details: { attemptsLeft: 4 } });

    for (let attempt = 0; attempt < 3; attempt += 1) await verify(auth, '000000');
    const fifth = await verify(auth, '000000');
    expect(fifth.status).toBe(429);
    expect(fifth.body.error.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('expires the code after 15 minutes', async () => {
    const { auth, code } = await registered();
    auth.clock.advance(15 * 60);

    const response = await verify(auth, code);
    expect(response.status).toBe(410);
    expect(response.body.error.code).toBe('CODE_EXPIRED');
  });

  it('refuses an already verified email and an old build', async () => {
    const { auth, code } = await registered();
    expect((await verify(auth, code, { appVersion: '2.4.0+200' })).status).toBe(426);
    expect((await verify(auth, code)).status).toBe(200);
    const again = await verify(auth, code, { deviceId: 'device-a' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('EMAIL_ALREADY_VERIFIED');
  });

  it('applies the device limit after verifying', async () => {
    const { auth, user, code } = await registered();
    await auth.sessions.register({ ...DEVICE, idUser: user.id, deviceId: 'other', osVersion: null, userAgent: null, ip: '1.1.1.1' });

    const response = await verify(auth, code);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('DEVICE_LIMIT');
  });
});

describe('POST /auth/email/code', () => {
  it('resends at most once every 2 minutes and 5 times a day', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser({ emailVerified: 0 }));
    const send = () => request(auth.app).post('/auth/email/code').send({ email: 'ana@example.invalid' });

    expect((await send()).body).toEqual({ sent: true, resendAfterSeconds: 120 });
    auth.clock.advance(60);
    const soon = await send();
    expect(soon.status).toBe(429);
    expect(soon.body.error).toMatchObject({ code: 'RESEND_TOO_SOON', details: { retryAfterSeconds: 60 } });

    for (let sent = 1; sent < 5; sent += 1) {
      auth.clock.advance(120);
      expect((await send()).status).toBe(200);
    }
    auth.clock.advance(120);
    const daily = await send();
    expect(daily.status).toBe(429);
    expect(daily.body.error.code).toBe('RESEND_DAILY_LIMIT');
  });

  it('a new code cancels the previous one', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser({ emailVerified: 0 }));
    const first = await auth.codes.issue(user.id);
    auth.clock.advance(120);

    await request(auth.app).post('/auth/email/code').send({ email: 'ana@example.invalid' });
    const response = await request(auth.app)
      .post('/auth/email/verify')
      .send({ email: 'ana@example.invalid', code: first.issued ? first.code : '', ...DEVICE });
    expect(response.body.error.code).toBe('INVALID_CODE');
  });

  it('distinguishes unknown, verified and disabled accounts', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser({ email: 'done@example.invalid' }));
    auth.repository.add(makeUser({ email: 'off@example.invalid', emailVerified: 0, status: 0 }));
    const send = (email: string) => request(auth.app).post('/auth/email/code').send({ email });

    expect((await send('nobody@example.invalid')).body.error.code).toBe('EMAIL_NOT_FOUND');
    expect((await send('done@example.invalid')).body.error.code).toBe('EMAIL_ALREADY_VERIFIED');
    expect((await send('off@example.invalid')).body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('answers 503 when the mail does not go out', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser({ emailVerified: 0 }));
    auth.mailer.fail = true;

    const response = await request(auth.app).post('/auth/email/code').send({ email: 'ana@example.invalid' });
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('MAIL_UNAVAILABLE');
  });
});

describe('POST /auth/email/change', () => {
  const change = (auth: ReturnType<typeof buildAuth>, body: Record<string, unknown>) =>
    request(auth.app)
      .post('/auth/email/change')
      .send({ email: 'ana@example.invalid', password: PASSWORD, newEmail: 'ana.ok@example.invalid', ...body });

  it('changes the email of an unverified account and sends the code there, without the 2-minute wait', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser({ emailVerified: 0 }));
    await auth.codes.issue(user.id);

    const response = await change(auth, {});

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ email: 'ana.ok@example.invalid', resendAfterSeconds: 120 });
    expect(auth.repository.users.get(user.id)!.email).toBe('ana.ok@example.invalid');
    expect(auth.mailer.sent.at(-1)).toMatchObject({ kind: 'verificationCode', to: 'ana.ok@example.invalid' });
  });

  it('requires the password, a different and free email, and an unverified account', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser({ emailVerified: 0 }));
    auth.repository.add(makeUser({ email: 'taken@example.invalid' }));
    auth.repository.add(makeUser({ email: 'done@example.invalid' }));

    expect((await change(auth, { password: 'wrong-password' })).body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await change(auth, { newEmail: 'ana@example.invalid' })).body.error.code).toBe('SAME_EMAIL');
    expect((await change(auth, { newEmail: 'taken@example.invalid' })).body.error.code).toBe('EMAIL_ALREADY_USED');
    expect((await change(auth, { email: 'done@example.invalid' })).body.error.code).toBe('EMAIL_ALREADY_VERIFIED');
  });

  it('changes nothing when the daily code limit is spent', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser({ emailVerified: 0 }));
    for (let sent = 0; sent < 5; sent += 1) {
      await auth.codes.issue(user.id);
      auth.clock.advance(120);
    }

    const response = await change(auth, {});
    expect(response.body.error.code).toBe('RESEND_DAILY_LIMIT');
    expect(auth.repository.users.get(user.id)!.email).toBe('ana@example.invalid');
  });
});

describe('POST /auth/password/forgot', () => {
  it('issues a temporary password and keeps the real one', async () => {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser());

    const response = await request(auth.app).post('/auth/password/forgot').send({ email: 'ana@example.invalid', language: 'es' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ sent: true });
    const mail = auth.mailer.sent[0]!;
    expect(mail).toMatchObject({ kind: 'passwordReset', language: 'es' });
    expect(mail.secret).toMatch(/^[0-9a-f]{16}$/);
    expect(auth.repository.users.get(user.id)!.password).toBe(md5Hash(PASSWORD));
    expect((await login(auth.app, {})).status).toBe(200);
  });

  it('distinguishes unknown and disabled accounts, and reports mail failures', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser({ email: 'off@example.invalid', status: 0 }));
    auth.repository.add(makeUser());
    const forgot = (email: string) => request(auth.app).post('/auth/password/forgot').send({ email });

    expect((await forgot('nobody@example.invalid')).body.error.code).toBe('EMAIL_NOT_FOUND');
    expect((await forgot('off@example.invalid')).body.error.code).toBe('ACCOUNT_DISABLED');
    auth.mailer.fail = true;
    expect((await forgot('ana@example.invalid')).status).toBe(503);
  });

  it('allows 3 requests per email per hour', async () => {
    const auth = buildAuth();
    auth.repository.add(makeUser());
    const forgot = () => request(auth.app).post('/auth/password/forgot').send({ email: 'ana@example.invalid' });

    for (let attempt = 0; attempt < 3; attempt += 1) expect((await forgot()).status).toBe(200);
    expect((await forgot()).status).toBe(429);
  });
});

describe('POST /auth/refresh, /auth/logout and /auth/devices/release', () => {
  async function signedIn(deviceId = 'phone-1') {
    const auth = buildAuth();
    const user = auth.repository.add(makeUser());
    const response = await login(auth.app, { deviceId });
    return { auth, user, refreshToken: response.body.refreshToken as string };
  }

  const refresh = (auth: ReturnType<typeof buildAuth>, refreshToken: string, appVersion = '2.5.0+250') =>
    request(auth.app).post('/auth/refresh').send({ refreshToken, platform: 'android', appVersion });

  it('rotates the refresh token', async () => {
    const { auth, refreshToken } = await signedIn();

    const response = await refresh(auth, refreshToken);
    expect(response.status).toBe(200);
    expect(response.body.refreshToken).not.toBe(refreshToken);
    expect((await refresh(auth, refreshToken)).body.error.code).toBe('INVALID_REFRESH_TOKEN');
  });

  it('refuses an old build on refresh', async () => {
    const { auth, refreshToken } = await signedIn();
    expect((await refresh(auth, refreshToken, '2.3.1+152')).status).toBe(426);
  });

  it('closes the session of a disabled account', async () => {
    const { auth, user, refreshToken } = await signedIn();
    auth.repository.users.get(user.id)!.status = 0;
    expect((await refresh(auth, refreshToken)).body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('releases a device with credentials, and the released device gets SESSION_KICKED', async () => {
    const { auth, refreshToken } = await signedIn('phone-1');
    expect((await login(auth.app, { deviceId: 'phone-2' })).status).toBe(409);

    const released = await request(auth.app)
      .post('/auth/devices/release')
      .send({ email: 'ana@example.invalid', password: PASSWORD, releaseDeviceId: 'phone-1' });
    expect(released.body).toEqual({ released: true });
    expect(auth.pushCleared).toEqual([expect.objectContaining({ deviceId: 'phone-1' })]);

    expect((await login(auth.app, { deviceId: 'phone-2' })).status).toBe(200);
    // El token del liberado quedó revocado; aunque no lo estuviera, su ranura ya no existe.
    expect((await refresh(auth, refreshToken)).status).toBe(401);
  });

  it('answers SESSION_KICKED when only the slot is gone', async () => {
    const { auth, user, refreshToken } = await signedIn('phone-1');
    await auth.sessions.release(user.id, 'phone-1');
    expect((await refresh(auth, refreshToken)).body.error.code).toBe('SESSION_KICKED');
  });

  it('refuses to release with a wrong password', async () => {
    const { auth } = await signedIn('phone-1');
    const response = await request(auth.app)
      .post('/auth/devices/release')
      .send({ email: 'ana@example.invalid', password: 'wrong-password', releaseDeviceId: 'phone-1' });
    expect(response.status).toBe(401);
    expect(auth.sessions.rows.size).toBe(1);
  });

  it('logs out, always answers, and frees the slot', async () => {
    const { auth, refreshToken } = await signedIn('phone-1');

    expect((await request(auth.app).post('/auth/logout').send({ refreshToken })).body).toEqual({ released: true });
    expect((await request(auth.app).post('/auth/logout').send({ refreshToken })).body).toEqual({ released: false });
    expect((await request(auth.app).post('/auth/logout').send({ refreshToken: 'x'.repeat(40) })).status).toBe(200);
    expect(auth.sessions.rows.size).toBe(0);
    expect((await refresh(auth, refreshToken)).status).toBe(401);
  });
});

describe('authenticate', () => {
  const tokens = new Tokens(TEST_SECRET, 3600);

  function guarded(sessions: Pick<Sessions, 'exists'> & Partial<Pick<Sessions, 'accountDeleted'>>) {
    const app = express();
    app.get('/private', authenticate(tokens, sessions as Sessions, pino({ level: 'silent' })), (_req, res) => {
      res.json(res.locals.auth);
    });
    app.use(errorHandler(pino({ level: 'silent' })));
    return app;
  }

  const alive = { exists: async () => true };

  it('lets a valid token in', async () => {
    const response = await request(guarded(alive))
      .get('/private')
      .set('Authorization', `Bearer ${tokens.sign({ idUser: 'u1', deviceId: 'd1' })}`);
    expect(response.body).toEqual({ idUser: 'u1', deviceId: 'd1' });
  });

  it('tells an expired token from a bad one', async () => {
    const expired = jwt.sign({ deviceId: 'd1' }, TEST_SECRET, {
      algorithm: 'HS256',
      issuer: 'echronometer-api-v2',
      subject: 'u1',
      expiresIn: -10,
    });
    const foreign = jwt.sign({ deviceId: 'd1' }, TEST_SECRET, { algorithm: 'HS256', issuer: 'eauction-api-v2', subject: 'u1' });

    expect((await request(guarded(alive)).get('/private').set('Authorization', `Bearer ${expired}`)).body.error.code).toBe(
      'TOKEN_EXPIRED',
    );
    expect((await request(guarded(alive)).get('/private').set('Authorization', `Bearer ${foreign}`)).body.error.code).toBe(
      'UNAUTHORIZED',
    );
    expect((await request(guarded(alive)).get('/private')).body.error.code).toBe('UNAUTHORIZED');
  });

  it('answers SESSION_KICKED without a slot, and lets the request through when the database fails', async () => {
    const token = tokens.sign({ idUser: 'u1', deviceId: 'd1' });

    const kicked = await request(guarded({ exists: async () => false, accountDeleted: async () => false }))
      .get('/private')
      .set('Authorization', `Bearer ${token}`);
    expect(kicked.body.error.code).toBe('SESSION_KICKED');

    const down = await request(
      guarded({
        exists: async () => {
          throw new Error('database down');
        },
      }),
    )
      .get('/private')
      .set('Authorization', `Bearer ${token}`);
    expect(down.status).toBe(200);
  });
});

describe('la cuenta borrada', () => {
  const tokens = new Tokens(TEST_SECRET, 3600);
  const token = tokens.sign({ idUser: 'u1', deviceId: 'd1' });
  const gone = (accountDeleted: () => Promise<boolean>) => {
    const app = express();
    const sessions = { exists: async () => false, accountDeleted } as unknown as Sessions;
    app.get('/private', authenticate(tokens, sessions, pino({ level: 'silent' })), (_req, res) => res.json({}));
    app.use(errorHandler(pino({ level: 'silent' })));
    return request(app).get('/private').set('Authorization', `Bearer ${token}`);
  };

  it('answers ACCOUNT_DELETED with its proof, and SESSION_KICKED when it cannot tell', async () => {
    const deleted = await gone(async () => true);
    expect([deleted.status, deleted.body.error.code]).toEqual([401, 'ACCOUNT_DELETED']);
    const unknown = await gone(async () => {
      throw new Error('database down');
    });
    expect(unknown.body.error.code).toBe('SESSION_KICKED');
  });

  // Una base de mentira que responde por consulta: la sesión ya no está.
  function tokensWith(tombstones: string[]) {
    const asked: unknown[][] = [];
    const connection = {
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
      query: async (sql: string, values: unknown[]) => {
        if (!sql.includes('sync_tombstone')) return [[]];
        asked.push(values);
        return [tombstones.includes(String(values[1])) ? [{ id: 1 }] : []];
      },
    };
    return { refresh: new RefreshTokens({ getConnection: async () => connection } as unknown as Db, 90), asked };
  }

  it('refresh: only the session that was open gets ACCOUNT_DELETED', async () => {
    const mine = 'a'.repeat(43);
    const id = tombstoneId(createHash('sha256').update(mine).digest('hex'));
    const { refresh, asked } = tokensWith([id]);
    await expect(refresh.rotate(mine)).rejects.toMatchObject({ code: 'ACCOUNT_DELETED', status: 401 });
    expect(asked[0]).toEqual(['account', id]);
    expect(id).toHaveLength(36);
    await expect(refresh.rotate('b'.repeat(43))).rejects.toMatchObject({ code: 'INVALID_REFRESH_TOKEN' });
  });
});

describe('devCode (solo fuera de producción)', () => {
  const registerBody = { firstName: 'N', lastName: 'U', email: 'new@example.invalid', password: PASSWORD, ...DEVICE };

  async function everyCodeResponse(auth: ReturnType<typeof buildAuth>) {
    auth.repository.add(makeUser({ emailVerified: 0 }));
    const loginResponse = await login(auth.app, {});
    const register = await request(auth.app).post('/auth/register').send(registerBody);
    auth.clock.advance(120);
    const resend = await request(auth.app).post('/auth/email/code').send({ email: 'new@example.invalid' });
    const change = await request(auth.app)
      .post('/auth/email/change')
      .send({ email: 'new@example.invalid', password: PASSWORD, newEmail: 'new2@example.invalid' });
    return { login: loginResponse.body.error.details, register: register.body, resend: resend.body, change: change.body };
  }

  it('travels in register, email/code, email/change and the EMAIL_NOT_VERIFIED 403 outside production', async () => {
    const auth = buildAuth({ exposeDevCode: true });
    const bodies = await everyCodeResponse(auth);

    for (const [name, body] of Object.entries(bodies)) {
      expect(body.devCode, name).toMatch(/^\d{6}$/);
    }
    const user = (await auth.repository.findUserByEmail('new2@example.invalid'))!;
    expect(bodies.change.devCode).toBe(auth.codes.codeOf(user.id));
  });

  it('never exists in production', async () => {
    expect(exposesDevCode('production')).toBe(false);
    expect(exposesDevCode('development')).toBe(true);
    expect(exposesDevCode('test')).toBe(true);

    const bodies = await everyCodeResponse(buildAuth({ exposeDevCode: exposesDevCode('production') }));
    for (const [name, body] of Object.entries(bodies)) {
      expect(body, name).not.toHaveProperty('devCode');
      expect(JSON.stringify(body), name).not.toMatch(/devCode/);
    }
  });
});
