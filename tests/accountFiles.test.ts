import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/core/config.js';
import { userFolder } from '../src/modules/files/files.tickets.js';
import { isUserFile, keysOfMedia, namesIn, planFiles } from '../src/modules/me/accountFiles.js';
import { SpacesFileStore } from '../src/shared/fileStorage.js';
import { TEST_SECRET } from './authFakes.js';
import { buildMe } from './meFakes.js';
import { testConfig } from './testConfig.js';

const ORIGIN = 'https://eworkoutspace.sfo3.digitaloceanspaces.com';
const A = '191c4f96-bfb7-4039-a244-a75e62bd396e_1677683625197.jpg';
const B = '27fa82e2-f0fc-4090-8df3-195f2b06ca08_1677682366994.mp4';

describe('account files', () => {
  it('reads every shape a file name has in the base', () => {
    const items = [
      { filename: A },
      { filename: `${ORIGIN}:443/${A}` },
      { filename: `eworkoutspace.sfo3.digitaloceanspaces.com/${A}` },
      { filename: `${A}, ${B}` },
      { filename: `${ORIGIN}/app/k/workout/x.jpg`, key: 'app/k/workout/x.jpg' },
      { filename: '/data/user/0/x/photo_123456.jpg' },
      { filename: 'https://other.example/photo_123456.jpg' },
    ];
    for (const value of [items, JSON.stringify(items), JSON.stringify(JSON.stringify(items)), { media: items }]) {
      expect([...new Set(keysOfMedia(value, ORIGIN))]).toEqual([A, B, 'app/k/workout/x.jpg']);
    }
    expect(keysOfMedia(null, ORIGIN)).toEqual([]);
    expect(keysOfMedia('not json', ORIGIN)).toEqual([]);
  });

  it('only takes what an app uploaded', () => {
    expect([A, '1000002800.mp4', 'app/k/workout/x.jpg', 'app/qa-v2/k/live/x.m4a'].every(isUserFile)).toBe(true);
    expect(['46.jpg', 'backups/dump_20260810.sql', 'app/x.jpg', 'app/k/../../x.jpg', 'no-extension-here'].some(isUserFile)).toBe(false);
  });

  it('keeps what a remaining row names, however it writes it', () => {
    for (const text of [`[{"filename": "${A}"}]`, `"[{\\"filename\\":\\"${A}\\"}]"`, `${ORIGIN}:443/${A}`, `x.jpg,${A},y.jpg`]) {
      const files = planFiles([A, A, B, '46.jpg'], new Set(namesIn(text)));
      expect(files.shared, text).toEqual([A]);
      expect(files.keys).toEqual([B]);
      expect(files.unknown).toEqual(['46.jpg']);
    }
  });
});

describe('DELETE /me and its files', () => {
  const setup = async () => {
    const me = buildMe();
    const { user, token } = await me.signedIn();
    const folder = `app/${userFolder(TEST_SECRET, user.id)}`;
    const replaced = `${folder}/avatar/old.jpg`;
    const shared = `${folder}/workout/shared.jpg`;
    const other = 'app/another/avatar/x.jpg';
    for (const key of [A, replaced, shared, other]) me.store.put(key, 1, 'image/jpeg');
    me.repository.accountFiles = planFiles([A, shared], new Set(['shared.jpg']));
    const send = () => request(me.app).delete('/me').set({ authorization: `Bearer ${token}` }).send({ currentPassword: 'secret123' });
    return { me, send, replaced, shared, other };
  };

  it('deletes its files and what is left in its folder, never what others name', async () => {
    const t = await setup();
    t.me.store.accountDeleteEnabled = true;
    expect((await t.send()).status).toBe(200);
    expect(t.me.store.deleted.sort()).toEqual([A, t.replaced].sort());
    expect([...t.me.store.objects.keys()].sort()).toEqual([t.other, t.shared].sort());
  });

  it('switched off, the account goes and the files stay', async () => {
    const t = await setup();
    expect((await t.send()).status).toBe(200);
    expect(t.me.store.deleted).toEqual([]);
  });

  it('keeps the account when the bucket fails', async () => {
    const t = await setup();
    t.me.store.failing = true;
    expect((await t.send()).status).toBe(503);
    expect(t.me.repository.deletedAccounts).toEqual([]);
  });
});

describe('batch deletion', () => {
  const build = (overrides: object, Errors: { Code: string }[] = []) => {
    const batches: number[] = [];
    const client = {
      send: async (command: { input: { Delete: { Objects: unknown[] } } }) => {
        batches.push(command.input.Delete.Objects.length);
        return { Errors };
      },
    };
    const store = new SpacesFileStore({ ...testConfig.spaces, ...overrides }, pino({ level: 'silent' }), client as never);
    return { store, batches };
  };
  const keys = Array.from({ length: 1227 }, (_, i) => `app/qa-v2/k/workout/${i}.jpg`);

  it('goes in batches of 100, and does nothing when switched off', async () => {
    const on = build({ accountDeleteEnabled: true });
    await on.store.deleteAccountKeys(keys);
    expect(on.batches).toEqual([...Array(12).fill(100), 27]);
    const off = build({});
    await off.store.deleteAccountKeys(keys);
    expect(off.batches).toEqual([]);
  });

  it('fails if one file fails, except one that was already gone', async () => {
    await expect(build({ accountDeleteEnabled: true }, [{ Code: 'AccessDenied' }]).store.deleteAccountKeys(keys)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    await build({ accountDeleteEnabled: true }, [{ Code: 'NoSuchKey' }]).store.deleteAccountKeys(keys);
  });

  it('never touches a real file outside production', async () => {
    const { store, batches } = build({ accountDeleteEnabled: true, deleteEnabled: true });
    await expect(store.deleteAccountKeys([...keys, A])).rejects.toThrow('Refusing');
    await expect(store.deleteKeys([A])).rejects.toThrow('Refusing');
    expect(batches).toEqual([]);
    const base = { DB_USER: 'x', DB_PASSWORD: 'x', DB_NAME: 'echronometer_test', JWT_SECRET: 's'.repeat(40), EMAIL_CODE_SECRET: 'e'.repeat(40) };
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).spaces).toMatchObject({ deletablePrefix: 'app/qa-v2/', accountDeleteEnabled: false });
    expect(loadConfig({ ...base, DB_NAME: 'echronometer', NODE_ENV: 'production' }).spaces).toMatchObject({ deletablePrefix: '', accountDeleteEnabled: false });
  });
});
