// The TV side: registering, pairing, what the manifest tells each TV to play, and broadcasts.
import './env';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { PlaylistResolver, screenPlaceSelect } from '../src/screens/playlist-resolver.service';
import { downloadBase, ManifestService } from '../src/screens/manifest.service';
import { ScreensService } from '../src/screens/screens.service';
import { assign, call, createMedia, createPlaces, createPlaylist, createUser, login, pairedTv, registerTv, resetDb, startApp, type TestApp, type TestTv } from './helpers';

let t: TestApp;
let admin: string;
let places: Awaited<ReturnType<typeof createPlaces>>;

before(async () => {
  t = await startApp();
  await resetDb(t.prisma);
  places = await createPlaces(t.prisma);
  admin = await login(t.base, await createUser(t.prisma, 'HO_ADMIN'));
});
after(() => t.close());

// These tests change rows directly, without the change events the dashboard's own edits send,
// so the manifest kept from the last fetch is dropped first.
const manifest = (tv: TestTv) => {
  t.app.get(ManifestService).invalidate(null);
  return call(t.base, 'GET', '/devices/manifest', { token: tv.deviceToken });
};
const playlistNames = async (tv: TestTv) => {
  const res = await manifest(tv);
  assert.equal(res.status, 200);
  return (res.body.playlists as { name: string }[]).map((p) => p.name);
};

describe('registering and pairing a TV', () => {
  it('gives a new TV a token and a 6-digit pairing code', async () => {
    const tv = await registerTv(t.base);
    assert.match(tv.pairingCode, /^\d{6}$/);
    const row = await t.prisma.screen.findUniqueOrThrow({ where: { id: tv.deviceId } });
    assert.equal(row.status, 'PENDING');
    assert.notEqual(row.deviceTokenHash, tv.deviceToken); // only the hash is stored
  });

  it('refuses TV requests without a valid token', async () => {
    assert.equal((await call(t.base, 'GET', '/devices/manifest')).status, 401);
    assert.equal((await call(t.base, 'GET', '/devices/manifest', { token: 'made-up' })).status, 401);
  });

  it('gives no manifest until the TV is paired', async () => {
    const tv = await registerTv(t.base);
    assert.equal((await manifest(tv)).status, 403);
  });

  it('refuses a wrong pairing code and logs the attempt', async () => {
    const before = await t.prisma.auditLog.count({ where: { action: 'screen.claim_failed' } });
    const res = await call(t.base, 'POST', '/screens/claim', { cookie: admin, body: { pairingCode: '000000', name: 'X', branchId: places.matarBranch.id } });
    assert.equal(res.status, 400);
    assert.equal(await t.prisma.auditLog.count({ where: { action: 'screen.claim_failed' } }), before + 1);
  });

  it('refuses an expired pairing code', async () => {
    const tv = await registerTv(t.base);
    await t.prisma.screen.update({ where: { id: tv.deviceId }, data: { pairingExpires: new Date(Date.now() - 1000) } });
    const res = await call(t.base, 'POST', '/screens/claim', { cookie: admin, body: { pairingCode: tv.pairingCode, name: 'X', branchId: places.matarBranch.id } });
    assert.equal(res.status, 400);
  });

  it('pairs with the right code, and the TV can then fetch its manifest', async () => {
    const tv = await pairedTv(t.base, admin, places.matarBranch.id, 'Paired TV');
    const row = await t.prisma.screen.findUniqueOrThrow({ where: { id: tv.deviceId } });
    assert.equal(row.name, 'Paired TV');
    assert.equal(row.pairingCode, null);
    assert.equal((await manifest(tv)).status, 200);
    assert.equal(await t.prisma.auditLog.count({ where: { action: 'screen.claim', entityId: tv.deviceId } }), 1);
  });

  it('cancels the old token when a reset TV registers again', async () => {
    const hardwareId = `hw-${randomUUID()}`;
    const body = { hardwareId, model: 'Test TV', osVersion: '11', resolution: '1920x1080' };
    const first = await call(t.base, 'POST', '/devices/register', { body });
    const second = await call(t.base, 'POST', '/devices/register', { body });
    assert.equal(first.body.deviceId, second.body.deviceId);
    assert.equal((await call(t.base, 'GET', '/devices/status', { token: first.body.deviceToken })).status, 401);
    assert.equal((await call(t.base, 'GET', '/devices/status', { token: second.body.deviceToken })).status, 200);
  });

  it('does not let another device take over a paired screen by sending its hardware id', async () => {
    const tv = await pairedTv(t.base, admin, places.matarBranch.id, 'Takeover target');
    const row = await t.prisma.screen.findUniqueOrThrow({ where: { id: tv.deviceId } });
    const copycat = await call(t.base, 'POST', '/devices/register', {
      body: { hardwareId: row.hardwareId, model: 'Someone else', osVersion: '11', resolution: '1920x1080' },
    });
    assert.equal(copycat.status, 201);
    assert.match(copycat.body.pairingCode, /^\d{6}$/);

    // The real TV is untouched: same token, still paired, still gets its ads.
    assert.equal((await call(t.base, 'GET', '/devices/manifest', { token: tv.deviceToken })).status, 200);
    const after = await t.prisma.screen.findUniqueOrThrow({ where: { id: tv.deviceId } });
    assert.equal(after.status, row.status);
    assert.equal(after.deviceTokenHash, row.deviceTokenHash);
    assert.equal(after.model, row.model, 'the copycat cannot rewrite the screen details');

    // The newcomer can only show its code: no manifest, no media.
    const status = await call(t.base, 'GET', '/devices/status', { token: copycat.body.deviceToken });
    assert.equal(status.status, 200);
    assert.equal(status.body.paired, false);
    assert.equal(status.body.pairingCode, copycat.body.pairingCode);
    assert.equal((await call(t.base, 'GET', '/devices/manifest', { token: copycat.body.deviceToken })).status, 403);
    assert.equal(await t.prisma.auditLog.count({ where: { action: 'screen.replacement_request', entityId: tv.deviceId } }), 1);
  });

  it('moves the screen to the new TV only when head office enters its code', async () => {
    const tv = await pairedTv(t.base, admin, places.matarBranch.id, 'Replaced TV');
    const row = await t.prisma.screen.findUniqueOrThrow({ where: { id: tv.deviceId } });
    const fresh = await call(t.base, 'POST', '/devices/register', {
      body: { hardwareId: row.hardwareId, model: 'Test TV', osVersion: '11', resolution: '1920x1080' },
    });
    const claim = await call(t.base, 'POST', '/screens/claim', {
      cookie: admin,
      body: { pairingCode: fresh.body.pairingCode, name: 'Replaced TV', branchId: places.matarBranch.id },
    });
    assert.equal(claim.status, 201);
    assert.equal(claim.body.id, tv.deviceId, 'the same screen, with its name, branch and playlists');

    assert.equal((await call(t.base, 'GET', '/devices/manifest', { token: fresh.body.deviceToken })).status, 200);
    assert.equal((await call(t.base, 'GET', '/devices/manifest', { token: tv.deviceToken })).status, 401, 'the old token stops working');
    const status = await call(t.base, 'GET', '/devices/status', { token: fresh.body.deviceToken });
    assert.equal(status.body.paired, true);
    assert.equal(await t.prisma.auditLog.count({ where: { action: 'screen.replace', entityId: tv.deviceId } }), 1);
    const done = await t.prisma.screen.findUniqueOrThrow({ where: { id: tv.deviceId } });
    assert.equal(done.replacementTokenHash, null);
    assert.equal(done.pairingCode, null);
  });
});

describe('what a TV plays', () => {
  let mainTv: TestTv;
  let stationTv: TestTv;
  let matarTv: TestTv;

  before(async () => {
    await t.prisma.assignment.deleteMany();
    mainTv = await pairedTv(t.base, admin, places.nadiadMain.id, 'Main');
    stationTv = await pairedTv(t.base, admin, places.nadiadStation.id, 'Station');
    matarTv = await pairedTv(t.base, admin, places.matarBranch.id, 'Matar');
    const poster = await createMedia(t.prisma, 'Poster');
    await assign(t.prisma, (await createPlaylist(t.prisma, 'Everyone', [poster.id])).id, 'ALL');
    await assign(t.prisma, (await createPlaylist(t.prisma, 'North region', [poster.id])).id, 'REGION', places.north.id);
    await assign(t.prisma, (await createPlaylist(t.prisma, 'Nadiad Main branch', [poster.id])).id, 'BRANCH', places.nadiadMain.id);
  });

  it('uses the closest level: branch over region over everyone', async () => {
    assert.deepEqual(await playlistNames(mainTv), ['Nadiad Main branch']);
    assert.deepEqual(await playlistNames(stationTv), ['North region']);
    assert.deepEqual(await playlistNames(matarTv), ['Everyone']);
  });

  it('lets a playlist set on the screen itself win', async () => {
    const own = await createPlaylist(t.prisma, 'Station own', [(await createMedia(t.prisma, 'Own')).id]);
    const res = await call(t.base, 'PUT', `/screens/${stationTv.deviceId}/playlist`, { cookie: admin, body: { playlistId: own.id } });
    assert.equal(res.status, 200);
    assert.deepEqual(await playlistNames(stationTv), ['Station own']);
    assert.equal(await t.prisma.auditLog.count({ where: { action: 'screen.assign_playlist', entityId: stationTv.deviceId } }), 1);
  });

  it('sends a timed playlist ahead of the always-on one, so the TV can switch by itself', async () => {
    const offer = await createPlaylist(t.prisma, 'Morning offer', [(await createMedia(t.prisma, 'Offer')).id]);
    const a = await assign(t.prisma, offer.id, 'BRANCH', places.matarBranch.id, [{ start: '09:00', end: '11:00' }]);
    try {
      assert.deepEqual(await playlistNames(matarTv), ['Morning offer', 'Everyone']);
    } finally {
      await t.prisma.assignment.delete({ where: { id: a.id } });
    }
  });

  it('plays the timed playlist only inside its time (IST)', async () => {
    const offer = await createPlaylist(t.prisma, 'Evening offer', [(await createMedia(t.prisma, 'Evening')).id]);
    const a = await assign(t.prisma, offer.id, 'BRANCH', places.matarBranch.id, [{ days: [4], start: '17:00', end: '20:00' }]);
    try {
      const resolver = t.app.get(PlaylistResolver);
      const place = await t.prisma.screen.findUniqueOrThrow({ where: { id: matarTv.deviceId }, select: screenPlaceSelect });
      const at = (local: string) => new Date(`${local}:00+05:30`);
      assert.equal((await resolver.resolve(place, false, at('2026-11-12T18:00')))?.name, 'Evening offer'); // Thursday
      assert.equal((await resolver.resolve(place, false, at('2026-11-12T16:59')))?.name, 'Everyone');
      assert.equal((await resolver.resolve(place, false, at('2026-11-13T18:00')))?.name, 'Everyone'); // Friday
    } finally {
      await t.prisma.assignment.delete({ where: { id: a.id } });
    }
  });

  it('orders overlapping timed playlists at one level: higher priority, then newer', async () => {
    const make = async (name: string, priority: number, createdAt: string) => {
      const p = await createPlaylist(t.prisma, name, [(await createMedia(t.prisma, name)).id]);
      const a = await assign(t.prisma, p.id, 'BRANCH', places.matarBranch.id, [{ start: '00:00', end: '00:00' }]);
      return t.prisma.assignment.update({ where: { id: a.id }, data: { priority, createdAt: new Date(createdAt) } });
    };
    const rows = [
      await make('Older offer', 0, '2026-11-01T00:00:00Z'),
      await make('Newer offer', 0, '2026-11-10T00:00:00Z'),
      await make('Urgent offer', 5, '2026-10-01T00:00:00Z'),
    ];
    try {
      assert.deepEqual(await playlistNames(matarTv), ['Urgent offer', 'Newer offer', 'Older offer', 'Everyone']);
    } finally {
      await t.prisma.assignment.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
    }
  });

  it('drops a schedule whose last day has passed', async () => {
    const old = await createPlaylist(t.prisma, 'Old campaign', [(await createMedia(t.prisma, 'Old')).id]);
    const a = await assign(t.prisma, old.id, 'BRANCH', places.matarBranch.id, [{ from: '2020-01-01', to: '2020-01-31' }]);
    try {
      assert.deepEqual(await playlistNames(matarTv), ['Everyone']);
    } finally {
      await t.prisma.assignment.delete({ where: { id: a.id } });
    }
  });
});

describe('the files in a manifest', () => {
  let tv: TestTv;
  let ready: Awaited<ReturnType<typeof createMedia>>;
  let playlistId: string;

  before(async () => {
    const branch = await t.prisma.branch.create({ data: { name: `Files ${randomUUID().slice(0, 6)}`, talukaId: places.matar.id } });
    tv = await pairedTv(t.base, admin, branch.id, 'Files TV');
    ready = await createMedia(t.prisma, 'Ready');
    const processing = await createMedia(t.prisma, 'Processing', { status: 'PROCESSING' });
    const expired = await createMedia(t.prisma, 'Expired', { endDate: new Date(Date.now() - 86_400_000) });
    const video = await createMedia(t.prisma, 'Video', { type: 'VIDEO', durationSec: 42 });
    const p = await createPlaylist(t.prisma, 'Mixed', [ready.id, processing.id, expired.id, video.id], 8);
    playlistId = p.id;
    await assign(t.prisma, p.id, 'BRANCH', branch.id);
  });

  it('lists only ready, unexpired files, with their checksum and download address', async () => {
    const m = (await manifest(tv)).body;
    assert.deepEqual(
      m.items.map((i: { mediaId: string }) => i.mediaId).sort(),
      [ready.id, m.items.find((i: { type: string }) => i.type === 'VIDEO').mediaId].sort(),
    );
    const item = m.items.find((i: { mediaId: string }) => i.mediaId === ready.id);
    assert.equal(item.sha256, ready.sha256);
    assert.equal(item.url, `http://tv.test/api/devices/media/${ready.id}`);
  });

  it('without PUBLIC_BASE_URL, outside production, gives the address the TV itself used', async () => {
    const saved = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    try {
      const m = (await manifest(tv)).body;
      const origin = new URL(t.base).origin; // http://127.0.0.1:<port>, what the test "TV" called
      assert.equal(m.items.find((i: { mediaId: string }) => i.mediaId === ready.id).url, `${origin}/api/devices/media/${ready.id}`);
    } finally {
      process.env.PUBLIC_BASE_URL = saved;
    }
  });

  it('picks the download address: fixed setting first, the request only outside production', () => {
    const dev = { NODE_ENV: 'development' };
    assert.equal(downloadBase('10.82.21.154:4000', 'http', dev), 'http://10.82.21.154:4000');
    assert.equal(downloadBase('[fe80::1]:4000', 'http', dev), 'http://[fe80::1]:4000');
    assert.equal(downloadBase('10.0.0.5:4000', 'http', { ...dev, PUBLIC_BASE_URL: 'http://fixed.test:4000/' }), 'http://fixed.test:4000');
    // A made-up Host header is never used in production, and junk is never used at all.
    assert.equal(downloadBase('evil.example', 'https', { NODE_ENV: 'production' }), 'http://localhost:4000');
    assert.equal(downloadBase('a b/c@d', 'http', dev), 'http://localhost:4000');
    assert.equal(downloadBase(undefined, 'http', dev), 'http://localhost:4000');
  });

  it('is signed when the server has a key, over the exact bytes, and names its screen (SEC1)', async () => {
    const saved = process.env.MANIFEST_SIGNING_KEY;
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    process.env.MANIFEST_SIGNING_KEY = Buffer.from(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()).toString('base64');
    try {
      t.app.get(ManifestService).invalidate(null);
      const res = await fetch(`${t.base}/devices/manifest`, { headers: { authorization: `Bearer ${tv.deviceToken}` } });
      const bytes = Buffer.from(await res.arrayBuffer());
      const sig = Buffer.from(res.headers.get('x-darpan-signature') ?? '', 'base64');
      // As the TV holds it: the public key in SPKI DER.
      const pub = createPublicKey({ key: pair.publicKey.export({ type: 'spki', format: 'der' }), format: 'der', type: 'spki' });
      assert.equal(verify('sha256', bytes, pub, sig), true);
      assert.match(res.headers.get('x-darpan-key-id') ?? '', /^[0-9a-f]{16}$/);
      const tampered = Buffer.from(bytes.toString('utf8').replace(ready.sha256!, '0'.repeat(64)), 'utf8');
      assert.equal(verify('sha256', tampered, pub, sig), false, 'a changed hash breaks the signature');
      assert.equal(JSON.parse(bytes.toString('utf8')).screenId, tv.deviceId);
    } finally {
      if (saved === undefined) delete process.env.MANIFEST_SIGNING_KEY;
      else process.env.MANIFEST_SIGNING_KEY = saved;
    }
    const unsigned = await fetch(`${t.base}/devices/manifest`, { headers: { authorization: `Bearer ${tv.deviceToken}` } });
    assert.equal(unsigned.headers.get('x-darpan-signature'), null, 'no key, no signature (development)');
  });

  it('times images by the playlist default and videos by their length', async () => {
    const m = (await manifest(tv)).body;
    const byType = Object.fromEntries(m.items.map((i: { type: string; durationSec: number }) => [i.type, i.durationSec]));
    assert.equal(byType.IMAGE, 8);
    assert.equal(byType.VIDEO, 42);
  });

  it('keeps the same version until something changes', async () => {
    const v1 = (await manifest(tv)).body.version;
    assert.equal((await manifest(tv)).body.version, v1);
    await t.prisma.playlist.update({ where: { id: playlistId }, data: { defaultImageSec: 12 } });
    assert.notEqual((await manifest(tv)).body.version, v1);
  });
});

describe('the Live wall', () => {
  let northTv: TestTv;
  let southTv: TestTv;
  let poster: Awaited<ReturnType<typeof createMedia>>;
  const wall = async (cookie: string) => {
    const res = await call(t.base, 'GET', '/screens/live', { cookie });
    assert.equal(res.status, 200);
    return res.body.items as { id: string; name: string; online: boolean; nowPlaying: { id: string } | null; region: { name: string } | null }[];
  };

  before(async () => {
    northTv = await pairedTv(t.base, admin, places.nadiadStation.id, 'Wall north');
    southTv = await pairedTv(t.base, admin, places.matarBranch.id, 'Wall south');
    poster = await createMedia(t.prisma, 'Wall poster');
  });

  it('shows what each online TV last reported playing', async () => {
    await t.prisma.screen.update({ where: { id: northTv.deviceId }, data: { currentMediaId: poster.id, lastSeenAt: new Date() } });
    const tile = (await wall(admin)).find((s) => s.id === northTv.deviceId)!;
    assert.equal(tile.online, true);
    assert.equal(tile.nowPlaying?.id, poster.id);
    assert.equal(tile.region?.name, 'North');
  });

  it('shows an offline TV as offline, not as still playing', async () => {
    await t.prisma.screen.update({ where: { id: southTv.deviceId }, data: { currentMediaId: poster.id, lastSeenAt: new Date(Date.now() - 3_600_000) } });
    const tile = (await wall(admin)).find((s) => s.id === southTv.deviceId)!;
    assert.equal(tile.online, false);
    assert.equal(tile.nowPlaying, null);
  });

  it('shows a region manager only their region', async () => {
    const cookie = await login(t.base, await createUser(t.prisma, 'REGION_MANAGER', { regionId: places.south.id }));
    const names = (await wall(cookie)).map((s) => s.id);
    assert.ok(names.includes(southTv.deviceId));
    assert.ok(!names.includes(northTv.deviceId));
  });
});

describe('broadcasts', () => {
  let mainTv: TestTv;
  let matarTv: TestTv;

  before(async () => {
    mainTv = await pairedTv(t.base, admin, places.nadiadMain.id, 'Cast main');
    matarTv = await pairedTv(t.base, admin, places.matarBranch.id, 'Cast matar');
  });

  const start = (body: Record<string, unknown>) => call(t.base, 'POST', '/broadcasts', { cookie: admin, body });
  const active = async () => (await call(t.base, 'GET', '/broadcasts', { cookie: admin })).body.active as { id: string }[];
  const stopAll = async () => {
    for (const b of await active()) await call(t.base, 'POST', `/broadcasts/${b.id}/stop`, { cookie: admin });
  };

  it('reaches only the screens it was sent to, and goes away when stopped', async () => {
    const res = await start({ kind: 'MESSAGE', level: 'REGION', targetId: places.north.id, title: 'Notice', message: 'Branch closes at 2 pm today' });
    assert.equal(res.status, 201);
    const cast = (await manifest(mainTv)).body.broadcast;
    assert.equal(cast.message, 'Branch closes at 2 pm today');
    assert.equal(cast.muted, false);
    assert.equal((await manifest(matarTv)).body.broadcast, null);

    const id = (await active())[0].id;
    assert.equal((await call(t.base, 'POST', `/broadcasts/${id}/stop`, { cookie: admin })).status, 200);
    assert.equal((await manifest(mainTv)).body.broadcast, null);
    assert.equal(await t.prisma.auditLog.count({ where: { action: { in: ['broadcast.start', 'broadcast.stop'] }, entityId: id } }), 2);
  });

  it('shows the newest broadcast when two reach the same screen', async () => {
    await start({ kind: 'MESSAGE', level: 'ALL', message: 'First' });
    await new Promise((r) => setTimeout(r, 20));
    await start({ kind: 'MESSAGE', level: 'BRANCH', targetId: places.matarBranch.id, message: 'Second' });
    try {
      assert.equal((await manifest(matarTv)).body.broadcast.message, 'Second');
      assert.equal((await manifest(mainTv)).body.broadcast.message, 'First');
    } finally {
      await stopAll();
    }
  });

  it('ends by itself at its end time', async () => {
    await start({ kind: 'MESSAGE', level: 'ALL', message: 'Short', durationMin: 5 });
    try {
      assert.ok((await manifest(mainTv)).body.broadcast.endsAt);
      await t.prisma.broadcast.updateMany({ data: { endsAt: new Date(Date.now() - 1000) } });
      assert.equal((await manifest(mainTv)).body.broadcast, null);
      assert.equal((await active()).length, 0);
    } finally {
      await stopAll();
    }
  });

  it('always ends by itself: one hour when no length is given', async () => {
    const before = Date.now();
    await start({ kind: 'MESSAGE', level: 'ALL', message: 'No length chosen' });
    try {
      const cast = (await manifest(mainTv)).body.broadcast;
      const ends = new Date(cast.endsAt).getTime();
      assert.ok(ends >= before + 59 * 60_000 && ends <= Date.now() + 61 * 60_000, `ends ${cast.endsAt}`);
      // The TVs get the start time, so recorded videos play the same moment on every screen.
      assert.ok(Math.abs(new Date(cast.startedAt).getTime() - before) < 60_000);
    } finally {
      await stopAll();
    }
  });

  it('plays a YouTube video link in YouTube’s player', async () => {
    const res = await start({ kind: 'LINK', level: 'ALL', url: 'https://youtu.be/dQw4w9WgXcQ?si=x', muted: true });
    assert.equal(res.status, 201);
    try {
      const cast = (await manifest(mainTv)).body.broadcast;
      assert.deepEqual(cast.link, { type: 'youtube', youtubeId: 'dQw4w9WgXcQ' });
      assert.equal(cast.muted, true);
    } finally {
      await stopAll();
    }
  });

  it('shows on the Live wall only while it is running', async () => {
    await start({ kind: 'MESSAGE', level: 'ALL', title: 'Notice', message: 'On the wall' });
    const id = (await active())[0].id;
    await t.prisma.screen.update({ where: { id: mainTv.deviceId }, data: { broadcastId: id, broadcastStatus: 'playing', lastSeenAt: new Date() } });
    const tile = async () =>
      ((await call(t.base, 'GET', '/screens/live', { cookie: admin })).body.items as { id: string; broadcast: { title: string } | null }[]).find(
        (s) => s.id === mainTv.deviceId,
      )!;
    assert.equal((await tile()).broadcast?.title, 'Notice');
    await stopAll();
    // The TV has not reported yet that it stopped; the wall must not claim it is still broadcasting.
    assert.equal((await tile()).broadcast, null);
  });

  it('refuses links and files that cannot play', async () => {
    const channel = await start({ kind: 'LINK', level: 'ALL', url: 'https://www.youtube.com/@SomeChannel/live' });
    assert.equal(channel.status, 400);
    assert.match(channel.body.message, /Share/);
    assert.equal((await start({ kind: 'LINK', level: 'ALL', url: 'ftp://example.com/x' })).status, 400);
    assert.equal((await start({ kind: 'MESSAGE', level: 'ALL', message: '   ' })).status, 400);
    const processing = await createMedia(t.prisma, 'Not yet', { status: 'PROCESSING' });
    assert.equal((await start({ kind: 'MEDIA', level: 'ALL', mediaId: processing.id })).status, 400);
    assert.equal((await active()).length, 0);
  });

  it('plays direct stream links only from hosts a super admin allowed (SEC5)', async () => {
    const su = await login(t.base, await createUser(t.prisma, 'SUPER_ADMIN'));
    const link = (url: string) => start({ kind: 'LINK', level: 'ALL', url });
    const refused = await link('https://live.example.com/feed.m3u8');
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /not on the list of allowed stream hosts/);
    assert.match((await link('http://live.example.com/feed.m3u8')).body.message, /https/);

    const setHosts = (cookie: string, hosts: unknown) => call(t.base, 'PUT', '/broadcasts/stream-hosts', { cookie, body: { hosts } });
    assert.equal((await setHosts(admin, ['example.com'])).status, 403, 'head office admins cannot change the list');
    assert.equal((await setHosts(su, ['example.com', 'not a host'])).status, 400);
    const saved = await setHosts(su, ['https://Example.com/anything', 'example.com.']);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.hosts, ['example.com']);
    assert.deepEqual((await call(t.base, 'GET', '/broadcasts/stream-hosts', { cookie: admin })).body.hosts, ['example.com']);
    assert.ok(await t.prisma.auditLog.findFirst({ where: { action: 'security.streamHosts' } }));

    assert.equal((await link('https://live.example.com/feed.m3u8')).status, 201, 'a subdomain of an allowed host');
    await stopAll();
    assert.equal((await link('https://badexample.com/feed.m3u8')).status, 400);
    assert.equal((await link('https://example.com.evil.net/feed.m3u8')).status, 400);
    assert.equal((await link('https://youtu.be/dQw4w9WgXcQ')).status, 201, 'YouTube needs no entry');
    await stopAll();
    await setHosts(su, []);
  });
});

describe('the default slide', () => {
  it('goes to every TV first, ignores its dates, and there is only ever one', async () => {
    const tv = await pairedTv(t.base, admin, places.matarBranch.id, 'Default slide TV');
    const first = await createMedia(t.prisma, 'Bank poster');
    const second = await createMedia(t.prisma, 'New bank poster');
    const set = (id: string, on: boolean) => call(t.base, 'PATCH', `/media/${id}`, { cookie: admin, body: { defaultSlide: on } });

    assert.equal((await set(first.id, true)).status, 200);
    let m = (await manifest(tv)).body;
    assert.equal(m.fallbackMediaId, first.id);
    assert.equal(m.items[0].mediaId, first.id, 'downloaded before anything else');
    assert.equal(m.items[0].validUntil, null);

    // Choosing another replaces it.
    const res = await set(second.id, true);
    assert.equal(res.body.defaultSlide, true);
    assert.equal((await t.prisma.media.findUniqueOrThrow({ where: { id: first.id } })).defaultSlide, false);
    m = (await manifest(tv)).body;
    assert.equal(m.fallbackMediaId, second.id);
    assert.equal(await t.prisma.auditLog.count({ where: { action: 'media.update', entityId: second.id } }), 1);

    // Turned off: TVs fall back to their built-in slide.
    await set(second.id, false);
    m = (await manifest(tv)).body;
    assert.equal(m.fallbackMediaId, null);
  });

  it('must be a poster that is ready', async () => {
    const video = await createMedia(t.prisma, 'Clip', { type: 'VIDEO', durationSec: 12 });
    const pending = await createMedia(t.prisma, 'Still processing', { status: 'PROCESSING' });
    for (const id of [video.id, pending.id]) {
      const res = await call(t.base, 'PATCH', `/media/${id}`, { cookie: admin, body: { defaultSlide: true } });
      assert.equal(res.status, 400);
    }
  });
});

describe('replacing a TV after a factory reset or a swap', () => {
  it('moves the new TV onto the old screen: same name, branch, playlist and history', async () => {
    const old = await pairedTv(t.base, admin, places.matarBranch.id, 'Nadiad hall');
    const media = await createMedia(t.prisma, 'Hall poster');
    const playlist = await createPlaylist(t.prisma, 'Hall ads', [media.id]);
    await assign(t.prisma, playlist.id, 'SCREEN', old.deviceId);
    await t.prisma.playLog.create({ data: { screenId: old.deviceId, mediaId: media.id, startedAt: new Date(), durationMs: 10_000 } });
    await t.prisma.screen.update({
      where: { id: old.deviceId },
      data: { status: 'OFFLINE', safeMode: true, filesReady: 3, filesTotal: 5, capabilities: { webView: 70 } },
    });

    // Factory reset: a new Android id, so the TV registers as a new one and shows a fresh code.
    const fresh = await call(t.base, 'POST', '/devices/register', {
      body: { hardwareId: `hw-${randomUUID()}`, model: 'New panel', osVersion: '12', resolution: '1920x1080', appVersion: '0.2.0' },
    });
    assert.notEqual(fresh.body.deviceId, old.deviceId);

    const res = await call(t.base, 'POST', `/screens/${old.deviceId}/replace`, { cookie: admin, body: { pairingCode: fresh.body.pairingCode } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.id, old.deviceId);
    assert.equal(res.body.name, 'Nadiad hall');
    assert.equal(res.body.branch.id, places.matarBranch.id);

    // The new TV now is that screen: it plays the screen's playlist, and its own registration is gone.
    assert.deepEqual(await playlistNames({ ...old, deviceToken: fresh.body.deviceToken }), ['Hall ads']);
    const status = await call(t.base, 'GET', '/devices/status', { token: fresh.body.deviceToken });
    assert.equal(status.body.paired, true);
    assert.equal(status.body.screenName, 'Nadiad hall');
    assert.equal(await t.prisma.screen.count({ where: { id: fresh.body.deviceId } }), 0);
    // The old TV (if it ever comes back) is out.
    assert.equal((await call(t.base, 'GET', '/devices/manifest', { token: old.deviceToken })).status, 401);

    const row = await t.prisma.screen.findUniqueOrThrow({ where: { id: old.deviceId } });
    assert.equal(row.model, 'New panel');
    assert.equal(row.appVersion, '0.2.0');
    assert.equal(row.safeMode, false, "the old TV's state is not carried over");
    assert.equal(row.filesTotal, null);
    assert.equal(row.capabilities, null);
    assert.equal(await t.prisma.playLog.count({ where: { screenId: old.deviceId } }), 1, 'proof of play stays with the screen');
    const audit = await t.prisma.auditLog.findFirstOrThrow({ where: { action: 'screen.replace', entityId: old.deviceId } });
    assert.equal((audit.details as { newModel: string }).newModel, 'New panel');
  });

  it('refuses a code that is wrong, expired, or belongs to another paired screen', async () => {
    const target = await pairedTv(t.base, admin, places.matarBranch.id, 'Keep me');
    const other = await pairedTv(t.base, admin, places.matarBranch.id, 'Someone else');
    const before = await t.prisma.screen.findUniqueOrThrow({ where: { id: target.deviceId } });
    const replace = (code: string) => call(t.base, 'POST', `/screens/${target.deviceId}/replace`, { cookie: admin, body: { pairingCode: code } });

    assert.equal((await replace('000000')).status, 400);
    const expired = await registerTv(t.base);
    await t.prisma.screen.update({ where: { id: expired.deviceId }, data: { pairingExpires: new Date(Date.now() - 1000) } });
    assert.equal((await replace(expired.pairingCode)).status, 400);
    // A paired screen asking to be moved to new hardware shows a code too; it is not this screen's.
    const otherRow = await t.prisma.screen.findUniqueOrThrow({ where: { id: other.deviceId } });
    const copy = await call(t.base, 'POST', '/devices/register', {
      body: { hardwareId: otherRow.hardwareId, model: 'X', osVersion: '11', resolution: '1920x1080' },
    });
    const res = await replace(copy.body.pairingCode);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /another screen/);

    const after = await t.prisma.screen.findUniqueOrThrow({ where: { id: target.deviceId } });
    assert.equal(after.deviceTokenHash, before.deviceTokenHash);
    assert.equal(after.hardwareId, before.hardwareId);
    assert.equal(await t.prisma.screen.count({ where: { id: expired.deviceId } }), 1, 'nothing removed on a refusal');
    assert.equal(await t.prisma.auditLog.count({ where: { action: 'screen.replace_failed', entityId: target.deviceId } }), 3);
  });

  it('is for head office only', async () => {
    const target = await pairedTv(t.base, admin, places.matarBranch.id, 'Locked');
    const tv = await registerTv(t.base);
    const viewer = await login(t.base, await createUser(t.prisma, 'BRANCH_VIEWER'));
    const res = await call(t.base, 'POST', `/screens/${target.deviceId}/replace`, { cookie: viewer, body: { pairingCode: tv.pairingCode } });
    assert.equal(res.status, 403);
  });
});

describe('abandoned registrations', () => {
  it('a TV registered but never paired, silent for 7 days, is removed; others stay', async () => {
    const svc = t.app.get(ScreensService);
    const old = new Date(Date.now() - 8 * 86_400_000);
    const abandoned = await registerTv(t.base);
    const waiting = await registerTv(t.base); // still on screen, asking for its code
    await t.prisma.$executeRaw`UPDATE "Screen" SET "updatedAt" = ${old} WHERE id = ${abandoned.deviceId}::uuid`;
    // A paired screen that has been off for weeks must never go.
    const admin = await login(t.base, await createUser(t.prisma, 'HO_ADMIN'));
    const paired = await pairedTv(t.base, admin, places.matarBranch.id, 'Off for weeks');
    await t.prisma.$executeRaw`UPDATE "Screen" SET "updatedAt" = ${old}, status = 'OFFLINE' WHERE id = ${paired.deviceId}::uuid`;

    assert.equal(await svc.prunePending(), 1);
    assert.equal(await t.prisma.screen.count({ where: { id: abandoned.deviceId } }), 0);
    assert.equal(await t.prisma.screen.count({ where: { id: waiting.deviceId } }), 1);
    assert.equal(await t.prisma.screen.count({ where: { id: paired.deviceId } }), 1);
    // The removed TV just registers again if it ever comes back.
    assert.equal((await call(t.base, 'GET', '/devices/status', { token: abandoned.deviceToken })).status, 401);
  });
});

describe('preview: what a screen shows at a chosen time', () => {
  it('answers with the playlist for that time, media names included, and only for screens the user may see', async () => {
    const tv = await pairedTv(t.base, admin, places.nadiadStation.id, 'Preview TV');
    const poster = await createMedia(t.prisma, 'Preview poster');
    const evening = await createMedia(t.prisma, 'Preview evening ad');
    await assign(t.prisma, (await createPlaylist(t.prisma, 'Preview all day', [poster.id])).id, 'SCREEN', tv.deviceId);
    await assign(t.prisma, (await createPlaylist(t.prisma, 'Preview evenings', [evening.id])).id, 'SCREEN', tv.deviceId, [{ start: '17:00', end: '20:00' }]);
    t.app.get(ManifestService).invalidate(null);

    const at = (hhmm: string) => {
      const d = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
      return encodeURIComponent(new Date(`${d}T${hhmm}:00+05:30`).toISOString());
    };
    const morning = await call(t.base, 'GET', `/screens/${tv.deviceId}/preview?at=${at('11:00')}`, { cookie: admin });
    assert.equal(morning.status, 200, JSON.stringify(morning.body));
    assert.equal(morning.body.state, 'PLAYLIST');
    assert.equal(morning.body.playlist.name, 'Preview all day');
    assert.equal(morning.body.items[0].name, 'Preview poster');
    const evenings = await call(t.base, 'GET', `/screens/${tv.deviceId}/preview?at=${at('18:30')}`, { cookie: admin });
    assert.equal(evenings.body.playlist.name, 'Preview evenings');
    assert.equal((await call(t.base, 'GET', `/screens/${tv.deviceId}/preview`, { cookie: admin })).status, 200, 'no time means now');

    assert.equal((await call(t.base, 'GET', `/screens/${tv.deviceId}/preview?at=soon`, { cookie: admin })).status, 400);
    assert.equal((await call(t.base, 'GET', `/screens/${tv.deviceId}/preview?at=2031-01-01T00:00:00Z`, { cookie: admin })).status, 400);
    const otherBranch = await login(t.base, await createUser(t.prisma, 'BRANCH_VIEWER', { branchId: places.matarBranch.id }));
    assert.equal((await call(t.base, 'GET', `/screens/${tv.deviceId}/preview`, { cookie: otherBranch })).status, 404);
  });
});
