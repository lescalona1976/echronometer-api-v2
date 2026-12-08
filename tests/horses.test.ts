import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, shareTokenHash } from '../src/modules/horses/horses.service.js';
import { buildHorses, PUBLIC_BASE_URL } from './horsesFakes.js';

// 03-CABALLOS, sección 10: permisos por nivel, crear, reintento, 409, favorito, quitar, LAST_OWNER, borrar, usuarios, enlaces
// nuevos y viejos, aceptar y el cursor.

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const NEW_HORSE = { baseVersion: 0, name: 'Bella Luna', gender: 'filly', color: 'Bay', dob: '2023-03-14', weight: 480.126, height: 15.2 };

async function withHorse() {
  const h = buildHorses();
  const owner = await h.signedIn({ firstName: 'Olga' });
  const id = randomUUID();
  const created = await request(h.app).put(`/horses/${id}`).set(bearer(owner.token)).send(NEW_HORSE);
  expect(created.status).toBe(201);
  return { ...h, owner, id };
}

// Otro usuario con un nivel en el caballo, como lo dejaría el API actual o un enlace.
async function member(h: Awaited<ReturnType<typeof withHorse>>, accessType: string, firstName = accessType) {
  const someone = await h.signedIn({ firstName });
  h.store.addAccess(someone.user.id, h.id, accessType);
  return someone;
}

describe('session guard', () => {
  it('rejects requests without a token on every router', async () => {
    const h = buildHorses();
    expect((await request(h.app).put(`/horses/${randomUUID()}`).send(NEW_HORSE)).body.error.code).toBe('UNAUTHORIZED');
    expect((await request(h.app).get('/sync/changes')).status).toBe(401);
    expect((await request(h.app).get('/share-links/AAAAAAAAAAAAAAAAAAAAAA')).status).toBe(401);
  });

  it('answers 403 ACCOUNT_DISABLED when the account was disabled', async () => {
    const h = await withHorse();
    h.users.users.get(h.owner.user.id)!.status = 0;
    const response = await request(h.app).get('/sync/changes').set(bearer(h.owner.token));
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('ACCOUNT_DISABLED');
  });
});

describe('PUT /horses/:id', () => {
  it('creates the horse and its Owner access, rounding decimals like the database', async () => {
    const h = buildHorses();
    const { user, token } = await h.signedIn();
    const id = randomUUID();
    const idAccess = randomUUID();
    const response = await request(h.app).put(`/horses/${id}`).set(bearer(token)).send({ ...NEW_HORSE, idAccess });

    expect(response.status).toBe(201);
    expect(response.body.horse).toMatchObject({ id, name: 'Bella Luna', gender: 'filly', weight: 480.13, height: 15.2, version: 1 });
    expect(response.body.horse.createdBy).toBe(user.id);
    expect(response.body.access).toMatchObject({ id: idAccess, accessType: 'Owner', isNew: false, isFavorite: false, version: 1 });
    expect(response.body.access.firstAccessAt).toBeTruthy();
  });

  it('a repeated create with the same data answers 200 without writing', async () => {
    const h = await withHorse();
    const again = await request(h.app).put(`/horses/${h.id}`).set(bearer(h.owner.token)).send(NEW_HORSE);
    expect(again.status).toBe(200);
    expect(again.body.horse.version).toBe(1);
    expect(h.store.horses.size).toBe(1);
    expect(h.store.access.size).toBe(1);
  });

  it('validates the body: name and gender to create, closed keys, limits', async () => {
    const h = buildHorses();
    const { token } = await h.signedIn();
    const put = (body: object) => request(h.app).put(`/horses/${randomUUID()}`).set(bearer(token)).send(body);

    const noGender = await put({ baseVersion: 0, name: 'Solo Nombre' });
    expect(noGender.status).toBe(400);
    expect(noGender.body.error.details[0].path).toBe('gender');
    expect((await put({ ...NEW_HORSE, media: [] })).body.error.code).toBe('VALIDATION_FAILED');
    expect((await put({ ...NEW_HORSE, createdBy: randomUUID() })).status).toBe(400);
    expect((await put({ ...NEW_HORSE, name: 'X' })).status).toBe(400);
    expect((await put({ ...NEW_HORSE, gender: 'unicorn' })).status).toBe(400);
    expect((await put({ ...NEW_HORSE, weight: 10000 })).status).toBe(400);
    expect((await put({ ...NEW_HORSE, height: 100 })).status).toBe(400);
    expect((await put({ ...NEW_HORSE, dob: '14/03/2023' })).status).toBe(400);
    expect((await request(h.app).put('/horses/not-a-uuid').set(bearer(token)).send(NEW_HORSE)).status).toBe(400);
  });

  it('edits only the fields sent, bumps the version and answers 409 with the server copy on a stale version', async () => {
    const h = await withHorse();
    const trainer = await member(h, 'Trainer');

    const edited = await request(h.app).put(`/horses/${h.id}`).set(bearer(trainer.token)).send({ baseVersion: 1, color: 'Chestnut' });
    expect(edited.status).toBe(200);
    expect(edited.body.horse).toMatchObject({ name: 'Bella Luna', color: 'Chestnut', version: 2, updatedBy: trainer.user.id });

    const stale = await request(h.app).put(`/horses/${h.id}`).set(bearer(h.owner.token)).send({ baseVersion: 1, color: 'Grey' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expect(stale.body.error.details.horse).toMatchObject({ color: 'Chestnut', version: 2 });
    expect(stale.body.error.details.access.accessType).toBe('Owner');

    // Un alta repetida con datos distintos tampoco pisa: 409.
    const otherCreate = await request(h.app).put(`/horses/${h.id}`).set(bearer(h.owner.token)).send({ ...NEW_HORSE, name: 'Otra' });
    expect(otherCreate.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('enforces levels: Guest 403 FORBIDDEN, blocked 403 ACCESS_BLOCKED, stranger 404, deleted horse 404', async () => {
    const h = await withHorse();
    const guest = await member(h, 'Guest');
    const blocked = await member(h, 'Suspended');
    const stranger = await h.signedIn();
    const edit = (token: string, id = h.id) => request(h.app).put(`/horses/${id}`).set(bearer(token)).send({ baseVersion: 1, color: 'Grey' });

    expect((await edit(guest.token)).body.error.code).toBe('FORBIDDEN');
    expect((await edit(blocked.token)).body.error.code).toBe('ACCESS_BLOCKED');
    expect((await edit(stranger.token)).body.error.code).toBe('HORSE_NOT_FOUND');
    expect((await edit(h.owner.token, randomUUID())).body.error.code).toBe('HORSE_NOT_FOUND');
  });
});

describe('PUT and DELETE /horses/:id/me', () => {
  it('sets favorite and new, and the same marks twice do not write', async () => {
    const h = await withHorse();
    const guest = await member(h, 'Guest');

    const first = await request(h.app).put(`/horses/${h.id}/me`).set(bearer(guest.token)).send({ isFavorite: true, isNew: false });
    expect(first.status).toBe(200);
    expect(first.body.access).toMatchObject({ isFavorite: true, isNew: false, version: 2 });
    const second = await request(h.app).put(`/horses/${h.id}/me`).set(bearer(guest.token)).send({ isFavorite: true });
    expect(second.body.access.version).toBe(2);

    expect((await request(h.app).put(`/horses/${h.id}/me`).set(bearer(guest.token)).send({})).status).toBe(400);
  });

  it('a blocked user cannot mark but can remove the horse from the list', async () => {
    const h = await withHorse();
    const blocked = await member(h, 'Blocked');
    expect((await request(h.app).put(`/horses/${h.id}/me`).set(bearer(blocked.token)).send({ isFavorite: true })).body.error.code).toBe(
      'ACCESS_BLOCKED',
    );
    const removed = await request(h.app).delete(`/horses/${h.id}/me`).set(bearer(blocked.token));
    expect(removed.body).toEqual({ removed: true });
    expect((await request(h.app).delete(`/horses/${h.id}/me`).set(bearer(blocked.token))).body).toEqual({ removed: false });
    expect(h.store.tombstones.filter((row) => row.idUser === blocked.user.id)).toHaveLength(1);
  });

  it('the last Owner cannot leave; with a second Owner it can', async () => {
    const h = await withHorse();
    const last = await request(h.app).delete(`/horses/${h.id}/me`).set(bearer(h.owner.token));
    expect(last.status).toBe(409);
    expect(last.body.error.code).toBe('LAST_OWNER');

    await member(h, 'Owner');
    expect((await request(h.app).delete(`/horses/${h.id}/me`).set(bearer(h.owner.token))).body).toEqual({ removed: true });
  });
});

describe('impact and DELETE /horses/:id', () => {
  it('only the Owner sees the impact and deletes; every holder gets a tombstone; a retry answers deleted false', async () => {
    const h = await withHorse();
    const trainer = await member(h, 'Trainer');
    const guest = await member(h, 'Guest');
    h.store.workouts.push({ id: randomUUID(), idHorse: h.id, status: 1 }, { id: randomUUID(), idHorse: h.id, status: 0 });

    expect((await request(h.app).get(`/horses/${h.id}/impact`).set(bearer(trainer.token))).body.error.code).toBe('FORBIDDEN');
    expect((await request(h.app).get(`/horses/${h.id}/impact`).set(bearer(h.owner.token))).body).toEqual({ users: 3, workouts: 1 });

    expect((await request(h.app).delete(`/horses/${h.id}`).set(bearer(trainer.token))).body.error.code).toBe('FORBIDDEN');
    expect((await request(h.app).delete(`/horses/${h.id}`).set(bearer(guest.token))).body.error.code).toBe('FORBIDDEN');
    const deleted = await request(h.app).delete(`/horses/${h.id}`).set(bearer(h.owner.token));
    expect(deleted.body.deleted).toBe(true);
    expect(deleted.body.rows.workout).toBe(2);
    expect(h.store.horses.size).toBe(0);
    expect(h.store.tombstones.filter((row) => row.idUser !== null).map((row) => row.idUser).sort()).toEqual(
      [h.owner.user.id, trainer.user.id, guest.user.id].sort(),
    );
    expect((await request(h.app).delete(`/horses/${h.id}`).set(bearer(h.owner.token))).body).toEqual({ deleted: false });
  });
});

describe('users of a horse', () => {
  it('lists without emails, ordered by level, with isYou; only for the Owner', async () => {
    const h = await withHorse();
    const guest = await member(h, 'Guest', 'Gina');
    await member(h, 'Blocked', 'Beto');
    await member(h, 'Trainer', 'Tito');
    const inactive = await member(h, 'Trainer', 'Inactivo');
    h.users.users.get(inactive.user.id)!.status = 0;

    expect((await request(h.app).get(`/horses/${h.id}/users`).set(bearer(guest.token))).body.error.code).toBe('FORBIDDEN');
    const list = await request(h.app).get(`/horses/${h.id}/users`).set(bearer(h.owner.token));
    expect(list.body.users.map((user: { firstName: string }) => user.firstName)).toEqual(['Olga', 'Tito', 'Gina', 'Beto']);
    expect(list.body.users[0].isYou).toBe(true);
    expect(JSON.stringify(list.body)).not.toContain('@');
  });

  it('changes a level in one call, never leaves the horse without an Owner, and removes users', async () => {
    const h = await withHorse();
    const trainer = await member(h, 'Trainer');
    const path = (idUser: string) => `/horses/${h.id}/users/${idUser}`;

    const demoteSelf = await request(h.app).put(path(h.owner.user.id)).set(bearer(h.owner.token)).send({ accessType: 'Trainer' });
    expect(demoteSelf.body.error.code).toBe('LAST_OWNER');
    const promoted = await request(h.app).put(path(trainer.user.id)).set(bearer(h.owner.token)).send({ accessType: 'Owner' });
    expect(promoted.body).toMatchObject({ idUser: trainer.user.id, accessType: 'Owner', isYou: false });
    const demoted = await request(h.app).put(path(h.owner.user.id)).set(bearer(h.owner.token)).send({ accessType: 'Trainer' });
    expect(demoted.body).toMatchObject({ accessType: 'Trainer', isYou: true });

    // Ya no es Owner: no gestiona usuarios.
    expect((await request(h.app).get(`/horses/${h.id}/users`).set(bearer(h.owner.token))).body.error.code).toBe('FORBIDDEN');

    const stranger = randomUUID();
    expect((await request(h.app).put(path(stranger)).set(bearer(trainer.token)).send({ accessType: 'Guest' })).body.error.code).toBe(
      'ACCESS_NOT_FOUND',
    );
    expect((await request(h.app).put(path(h.owner.user.id)).set(bearer(trainer.token)).send({ accessType: 'Suspended' })).status).toBe(400);
    expect((await request(h.app).delete(path(trainer.user.id)).set(bearer(trainer.token))).body.error.code).toBe('LAST_OWNER');
    expect((await request(h.app).delete(path(h.owner.user.id)).set(bearer(trainer.token))).body).toEqual({ removed: true });
    expect((await request(h.app).delete(path(h.owner.user.id)).set(bearer(trainer.token))).body).toEqual({ removed: false });
  });
});

describe('share links', () => {
  async function linkOf(h: Awaited<ReturnType<typeof withHorse>>, accessType: string, token = h.owner.token) {
    return request(h.app).post(`/horses/${h.id}/share-links`).set(bearer(token)).send({ accessType });
  }
  const codeOf = (url: string) => url.split('/h/')[1]!;

  it('only the Owner creates a link; only the hash is stored; it lasts 72 hours', async () => {
    const h = await withHorse();
    const trainer = await member(h, 'Trainer');
    expect((await linkOf(h, 'Guest', trainer.token)).body.error.code).toBe('FORBIDDEN');
    expect((await linkOf(h, 'Blocked')).status).toBe(400);

    const created = await linkOf(h, 'Guest');
    expect(created.status).toBe(201);
    expect(created.body.url.startsWith(`${PUBLIC_BASE_URL}/h/`)).toBe(true);
    const code = codeOf(created.body.url);
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(created.body).toMatchObject({ accessType: 'Guest', horse: { id: h.id, name: 'Bella Luna' } });
    expect(Date.parse(created.body.expiresAt) - h.clock.now).toBe(72 * 3600 * 1000);
    expect(h.store.shares[0]!.tokenHash).toBe(shareTokenHash(code));
    expect(JSON.stringify(h.store.shares)).not.toContain(code);
  });

  it('preview and accept: new, same twice, upgrade, never downgrade, never unblock', async () => {
    const h = await withHorse();
    const guestCode = codeOf((await linkOf(h, 'Guest')).body.url);
    const trainerCode = codeOf((await linkOf(h, 'Trainer')).body.url);
    const friend = await h.signedIn();

    const preview = await request(h.app).get(`/share-links/${guestCode}`).set(bearer(friend.token));
    expect(preview.body).toMatchObject({ accessType: 'Guest', myAccess: null, outcome: 'new', expired: false });
    expect(preview.body.sharedBy).toEqual({ firstName: 'Olga', lastName: 'Test' });
    expect(h.store.access.size).toBe(1);

    const accepted = await request(h.app).post(`/share-links/${guestCode}/accept`).set(bearer(friend.token));
    expect(accepted.body).toMatchObject({ outcome: 'new', access: { accessType: 'Guest', isNew: true } });
    await expect(h.store.findAccess(friend.user.id, h.id)).resolves.toMatchObject({ createdBy: h.owner.user.id });
    expect((await request(h.app).post(`/share-links/${guestCode}/accept`).set(bearer(friend.token))).body.outcome).toBe('same');
    expect(h.store.shares[0]!.idUserShared).toBe(friend.user.id);

    const firstAccess = accepted.body.access.firstAccessAt;
    h.clock.advance(60);
    const upgraded = await request(h.app).post(`/share-links/${trainerCode}/accept`).set(bearer(friend.token));
    expect(upgraded.body).toMatchObject({ outcome: 'upgrade', access: { accessType: 'Trainer', firstAccessAt: firstAccess } });
    expect((await request(h.app).post(`/share-links/${guestCode}/accept`).set(bearer(friend.token))).body.access.accessType).toBe('Trainer');

    const blocked = await member(h, 'Blocked');
    expect((await request(h.app).get(`/share-links/${trainerCode}`).set(bearer(blocked.token))).body.outcome).toBe('blocked');
    const refused = await request(h.app).post(`/share-links/${trainerCode}/accept`).set(bearer(blocked.token));
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('ACCESS_BLOCKED');

    // Quien acepta su propio enlace no cambia nada.
    expect((await request(h.app).post(`/share-links/${guestCode}/accept`).set(bearer(h.owner.token))).body).toMatchObject({
      outcome: 'same',
      access: { accessType: 'Owner' },
    });
  });

  it('expires after 72 hours, and stops working when the creator is no longer Owner', async () => {
    const h = await withHorse();
    const code = codeOf((await linkOf(h, 'Guest')).body.url);
    const friend = await h.signedIn();

    h.clock.advance(72 * 3600);
    expect((await request(h.app).get(`/share-links/${code}`).set(bearer(friend.token))).body).toMatchObject({ expired: true, outcome: 'expired' });
    const late = await request(h.app).post(`/share-links/${code}/accept`).set(bearer(friend.token));
    expect(late.status).toBe(410);
    expect(late.body.error.code).toBe('SHARE_LINK_EXPIRED');

    const fresh = codeOf((await linkOf(h, 'Guest')).body.url);
    const owner2 = await member(h, 'Owner');
    await request(h.app).put(`/horses/${h.id}/users/${h.owner.user.id}`).set(bearer(owner2.token)).send({ accessType: 'Trainer' });
    expect((await request(h.app).get(`/share-links/${fresh}`).set(bearer(friend.token))).body.error.code).toBe('SHARE_LINK_NOT_FOUND');
    expect((await request(h.app).get(`/share-links/${'A'.repeat(22)}`).set(bearer(friend.token))).status).toBe(404);
    expect((await request(h.app).get('/share-links/short').set(bearer(friend.token))).status).toBe(400);
  });

  it('legacy links never give more than the creator has today and never expire', async () => {
    const h = await withHorse();
    const trainer = await member(h, 'Trainer');
    const friend = await h.signedIn();
    const fromTrainer = h.store.addLegacyLink(trainer.user.id, h.id, 'Owner');
    h.clock.advance(400 * 24 * 3600);

    const preview = await request(h.app).get(`/share-links/legacy/${fromTrainer.id}`).set(bearer(friend.token));
    expect(preview.body).toMatchObject({ accessType: 'Trainer', outcome: 'new', expired: false, expiresAt: null });
    expect((await request(h.app).post(`/share-links/legacy/${fromTrainer.id}/accept`).set(bearer(friend.token))).body.access.accessType).toBe(
      'Trainer',
    );

    const guest = await member(h, 'Guest');
    const fromGuest = h.store.addLegacyLink(guest.user.id, h.id, 'Guest');
    expect((await request(h.app).get(`/share-links/legacy/${fromGuest.id}`).set(bearer(friend.token))).body.error.code).toBe('SHARE_LINK_NOT_FOUND');

    // Un enlace nuevo no se abre por la ruta vieja.
    await linkOf(h, 'Guest');
    const modern = h.store.shares.find((row) => row.tokenHash !== null)!;
    expect((await request(h.app).get(`/share-links/legacy/${modern.id}`).set(bearer(friend.token))).status).toBe(404);
  });
});

describe('GET /sync/changes', () => {
  it('delivers horse and access together, pages with the cursor and holds back the last 2 seconds', async () => {
    const h = await withHorse();
    const second = randomUUID();
    await request(h.app).put(`/horses/${second}`).set(bearer(h.owner.token)).send({ ...NEW_HORSE, name: 'Segundo' });

    // Recién escritos: dentro del margen, todavía no salen.
    const early = await request(h.app).get('/sync/changes').set(bearer(h.owner.token));
    expect(early.body).toMatchObject({ changes: [], nextCursor: null, hasMore: false });

    h.clock.advance(3);
    const page1 = await request(h.app).get('/sync/changes?limit=1').set(bearer(h.owner.token));
    expect(page1.body.changes).toHaveLength(1);
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.changes[0]).toMatchObject({ kind: 'horse', horse: { version: 1 }, access: { accessType: 'Owner' } });
    const page2 = await request(h.app).get(`/sync/changes?limit=1&cursor=${page1.body.nextCursor}`).set(bearer(h.owner.token));
    expect(page2.body.changes).toHaveLength(1);
    expect(page2.body.hasMore).toBe(false);
    expect(page2.body.changes[0].id).not.toBe(page1.body.changes[0].id);
    const page3 = await request(h.app).get(`/sync/changes?cursor=${page2.body.nextCursor}`).set(bearer(h.owner.token));
    expect(page3.body).toMatchObject({ changes: [], nextCursor: page2.body.nextCursor, hasMore: false });

    // Un cambio posterior vuelve a salir desde el último cursor.
    await request(h.app).put(`/horses/${h.id}`).set(bearer(h.owner.token)).send({ baseVersion: 1, color: 'Grey' });
    h.clock.advance(3);
    const later = await request(h.app).get(`/sync/changes?cursor=${page2.body.nextCursor}`).set(bearer(h.owner.token));
    expect(later.body.changes.map((change: { id: string }) => change.id)).toEqual([h.id]);
    expect(later.body.changes[0].horse.color).toBe('Grey');
  });

  it('a blocked user gets only id, name and media; removals arrive as removed', async () => {
    const h = await withHorse();
    const blocked = await member(h, 'Blocked');
    const guest = await member(h, 'Guest');
    h.clock.advance(3);

    const seen = await request(h.app).get('/sync/changes').set(bearer(blocked.token));
    expect(Object.keys(seen.body.changes[0].horse).sort()).toEqual(['id', 'media', 'name']);
    expect(seen.body.changes[0].access.accessType).toBe('Blocked');

    const cursor = (await request(h.app).get('/sync/changes').set(bearer(guest.token))).body.nextCursor;
    await request(h.app).delete(`/horses/${h.id}/users/${guest.user.id}`).set(bearer(h.owner.token));
    h.clock.advance(3);
    const gone = await request(h.app).get(`/sync/changes?cursor=${cursor}`).set(bearer(guest.token));
    expect(gone.body.changes).toEqual([expect.objectContaining({ kind: 'removed', idHorse: h.id, reason: 'access' })]);

    await request(h.app).delete(`/horses/${h.id}`).set(bearer(h.owner.token));
    h.clock.advance(3);
    const deleted = await request(h.app).get('/sync/changes').set(bearer(blocked.token));
    expect(deleted.body.changes).toEqual([expect.objectContaining({ kind: 'removed', idHorse: h.id, reason: 'horse' })]);
  });

  it('rejects a malformed cursor and an out-of-range limit', async () => {
    const h = await withHorse();
    const bad = await request(h.app).get('/sync/changes?cursor=not-a-cursor').set(bearer(h.owner.token));
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    expect((await request(h.app).get('/sync/changes?limit=501').set(bearer(h.owner.token))).status).toBe(400);
    expect((await request(h.app).get('/sync/changes?other=1').set(bearer(h.owner.token))).status).toBe(400);
  });

  it('round-trips the cursor', () => {
    const cursor = { at: '2026-12-08 10:00:00.123000', kind: 'horse', id: randomUUID() };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    expect(() => decodeCursor(encodeCursor({ ...cursor, at: '2026-12-08' }))).toThrow();
  });
});
