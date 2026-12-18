// SEC6: anything that reaches every branch needs a fresh code from the admin's authenticator app.
import './env';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { codeAt, currentStep, encryptSecret, newSecret } from '../src/auth/totp';
import { CONFIRM_CODE_HEADER } from '../src/auth/step-up.service';
import { assign, call, createPlaces, createPlaylist, createUser, login, resetDb, startApp, type TestApp } from './helpers';

let t: TestApp;
let admin: string;
let adminId: string;
let plain: string; // an admin without two-step sign-in
let secret: string;
let places: Awaited<ReturnType<typeof createPlaces>>;

before(async () => {
  process.env.CONFIRM_ALL_BRANCHES = 'code';
  t = await startApp();
  await resetDb(t.prisma);
  places = await createPlaces(t.prisma);
  const u = await createUser(t.prisma, 'HO_ADMIN');
  admin = await login(t.base, u);
  adminId = u.id;
  secret = newSecret();
  await t.prisma.user.update({ where: { id: u.id }, data: { totpEnabled: true, totpSecret: encryptSecret(secret) } });
  plain = await login(t.base, await createUser(t.prisma, 'HO_ADMIN'));
});
after(async () => {
  process.env.CONFIRM_ALL_BRANCHES = 'off';
  await t.close();
});

async function fresh(): Promise<Record<string, string>> {
  await t.prisma.user.update({ where: { id: adminId }, data: { totpLastStep: null } });
  return { [CONFIRM_CODE_HEADER]: codeAt(secret, currentStep()) };
}
const wrong = () => ({ [CONFIRM_CODE_HEADER]: String((Number(codeAt(secret, currentStep())) + 500_000) % 1_000_000).padStart(6, '0') });

describe('changes that reach every branch (SEC6)', () => {
  it('assigning a playlist to All asks for a code, refuses a wrong one, and goes ahead with a fresh one', async () => {
    const p = await createPlaylist(t.prisma, 'For all', []);
    const body = { level: 'ALL', playlistId: p.id };
    const ask = await call(t.base, 'PUT', '/places/playlist', { cookie: admin, body });
    assert.equal(ask.status, 428);
    assert.equal(ask.body.code, 'STEP_UP');
    assert.equal(await t.prisma.assignment.count({ where: { playlistId: p.id } }), 0, 'nothing changed');

    assert.equal((await call(t.base, 'PUT', '/places/playlist', { cookie: admin, body, headers: wrong() })).status, 428);
    assert.equal((await call(t.base, 'PUT', '/places/playlist', { cookie: admin, body, headers: await fresh() })).status, 200);
    assert.equal(await t.prisma.assignment.count({ where: { playlistId: p.id, targetType: 'ALL' } }), 1);

    const log = await t.prisma.auditLog.findFirst({ where: { action: 'confirm.allBranches', userId: adminId }, orderBy: { createdAt: 'desc' } });
    assert.deepEqual(log?.details, { what: 'the playlist for All', with: 'app' });
  });

  it('a code works once', async () => {
    const p = await createPlaylist(t.prisma, 'Once', []);
    const headers = await fresh();
    assert.equal((await call(t.base, 'PUT', '/places/playlist', { cookie: admin, body: { level: 'ALL', playlistId: p.id }, headers })).status, 200);
    assert.equal((await call(t.base, 'PUT', '/places/playlist', { cookie: admin, body: { level: 'ALL', playlistId: null }, headers })).status, 428);
  });

  it('editing or deleting a playlist assigned to All needs a code; one for a single branch does not', async () => {
    const all = await createPlaylist(t.prisma, 'All one', []);
    await assign(t.prisma, all.id, 'ALL');
    const one = await createPlaylist(t.prisma, 'Branch one', []);
    await assign(t.prisma, one.id, 'BRANCH', places.matarBranch.id);

    assert.equal((await call(t.base, 'PATCH', `/playlists/${all.id}`, { cookie: admin, body: { name: 'Renamed' } })).status, 428);
    assert.equal((await call(t.base, 'PATCH', `/playlists/${all.id}`, { cookie: admin, body: { name: 'Renamed' }, headers: await fresh() })).status, 200);
    assert.equal((await call(t.base, 'PATCH', `/playlists/${one.id}`, { cookie: admin, body: { name: 'Fine' } })).status, 200);
    assert.equal((await call(t.base, 'DELETE', `/playlists/${all.id}`, { cookie: admin })).status, 428);
  });

  it('a broadcast to All and display hours for All need a code; a broadcast to one branch does not', async () => {
    const msg = (level: string, targetId?: string) => ({ kind: 'MESSAGE', level, targetId, message: 'Test' });
    assert.equal((await call(t.base, 'POST', '/broadcasts', { cookie: admin, body: msg('ALL') })).status, 428);
    assert.equal(await t.prisma.broadcast.count(), 0);
    assert.equal((await call(t.base, 'POST', '/broadcasts', { cookie: admin, body: msg('BRANCH', places.matarBranch.id) })).status, 201);
    assert.equal((await call(t.base, 'POST', '/broadcasts', { cookie: admin, body: msg('ALL'), headers: await fresh() })).status, 201);

    const hours = { level: 'ALL', hours: { days: [1, 2, 3, 4, 5, 6], on: '10:00', off: '18:00', closedSaturdays: [], brightness: null } };
    assert.equal((await call(t.base, 'PUT', '/display-hours', { cookie: admin, body: hours })).status, 428);
  });

  it('an admin without two-step sign-in is told to turn it on', async () => {
    const res = await call(t.base, 'POST', '/broadcasts', { cookie: plain, body: { kind: 'MESSAGE', level: 'ALL', message: 'Hi' } });
    assert.equal(res.status, 403);
    assert.match(res.body.message, /two-step sign-in/);
  });
});
