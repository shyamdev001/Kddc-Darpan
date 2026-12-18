// Proof of play from the TVs: plays recorded while a TV's clock was not set are kept, flagged and counted.
import './env';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 as nodeCrc32, inflateRawSync } from 'node:zlib';
import { call, createMedia, createPlaces, createUser, login, pairedTv, resetDb, startApp, type TestApp, type TestTv } from './helpers';

let t: TestApp;
let admin: string;
let tv: TestTv;
let mediaId: string;

before(async () => {
  t = await startApp();
  await resetDb(t.prisma);
  const places = await createPlaces(t.prisma);
  admin = await login(t.base, await createUser(t.prisma, 'HO_ADMIN'));
  tv = await pairedTv(t.base, admin, places.matarBranch.id, 'Clock test');
  mediaId = (await createMedia(t.prisma, 'Poster')).id;
});
after(() => t.close());

const day = new Date().toISOString().slice(0, 10);
const upload = (entries: object[]) => call(t.base, 'POST', '/devices/playlogs', { token: tv.deviceToken, body: { entries } });

describe('plays recorded while the TV clock was not set', () => {
  it('are stored with a flag and counted in the report and the export', async () => {
    const now = Date.now();
    const res = await upload([
      { mediaId, startedAt: new Date(now - 60_000).toISOString(), durationMs: 10_000 },
      { mediaId, startedAt: new Date(now - 30_000).toISOString(), durationMs: 10_000, clockUncertain: true },
    ]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.accepted, 2);
    assert.equal(await t.prisma.playLog.count({ where: { screenId: tv.deviceId, clockUncertain: true } }), 1);

    const report = await call(t.base, 'GET', `/reports/plays?from=${day}&to=${day}`, { cookie: admin });
    assert.equal(report.status, 200);
    assert.equal(report.body.totals.plays, 2);
    assert.equal(report.body.totals.uncertainPlays, 1);

    const csv = await call(t.base, 'GET', `/reports/plays/export?from=${day}&to=${day}`, { cookie: admin });
    const text = String(csv.body);
    assert.match(text, /Plays with TV clock not set/);
    assert.match(text, /,2,[\d.]+,1\r?\n?$/m);
  });

  it('a batch sent twice (the reply was lost) counts once (OF11)', async () => {
    const startedAt = new Date(Date.now() - 4 * 60_000).toISOString();
    const batch = [{ mediaId, startedAt, durationMs: 8_000 }];
    assert.equal((await upload(batch)).body.accepted, 1);
    const again = await upload(batch);
    assert.equal(again.status, 200);
    assert.equal(again.body.accepted, 0);
    assert.equal(await t.prisma.playLog.count({ where: { screenId: tv.deviceId, startedAt: new Date(startedAt) } }), 1);
  });

  it('a play re-sent with its time corrected once the clock was set still counts once, by its play id (OF11)', async () => {
    const before = (await call(t.base, 'GET', `/reports/plays?from=${day}&to=${day}`, { cookie: admin })).body.totals.plays as number;
    const playId = '6f1c2a40-8d3b-4c55-9a7e-2b0d9e1f4a11';
    const guessed = new Date(Date.now() - 3 * 60_000).toISOString();
    const real = new Date(Date.now() - 2 * 60_000).toISOString();
    assert.equal((await upload([{ mediaId, startedAt: guessed, durationMs: 9_000, clockUncertain: true, playId }])).body.accepted, 1);
    // The reply was lost; meanwhile the clock was set, so the same play goes again with its real time.
    assert.equal((await upload([{ mediaId, startedAt: real, durationMs: 9_000, playId }])).body.accepted, 0);
    assert.equal(await t.prisma.playLog.count({ where: { screenId: tv.deviceId, playId } }), 1);
    const after = (await call(t.base, 'GET', `/reports/plays?from=${day}&to=${day}`, { cookie: admin })).body.totals.plays as number;
    assert.equal(after, before + 1);
    // Older apps send no play id: still fine.
    assert.equal((await upload([{ mediaId, startedAt: new Date(Date.now() - 90_000).toISOString(), durationMs: 5_000 }])).body.accepted, 1);
    assert.equal((await upload([{ mediaId, startedAt: real, durationMs: 9_000, playId: 'not-a-uuid' }])).status, 400);
  });

  it('refuses the TV’s own bookkeeping fields, so the TV must send clean entries', async () => {
    const res = await upload([{ mediaId, startedAt: new Date().toISOString(), durationMs: 5_000, elapsedAt: 1, boot: 'boot-1' }]);
    assert.equal(res.status, 400);
  });
});

/** Reads a zip as the .xlsx is written (deflate, sizes in the local headers), checking each CRC with Node's own. */
function unzip(buf: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const crc = buf.readUInt32LE(at + 14);
    const size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString('utf8');
    const start = at + 30 + nameLen + extra;
    const data = inflateRawSync(buf.subarray(start, start + size));
    assert.equal(nodeCrc32(data), crc, `CRC of ${name}`);
    files.set(name, data.toString('utf8'));
    at = start + size;
  }
  assert.equal(buf.readUInt32LE(at), 0x02014b50, 'central directory follows the files');
  return files;
}

describe('proof of play as an Excel workbook', () => {
  it('has summary, by ad, by screen, by day and detail sheets, with Gujarati names and real numbers', async () => {
    const gujarati = (await createMedia(t.prisma, 'દિવાળી FD ઓફર')).id;
    await upload([{ mediaId: gujarati, startedAt: new Date(Date.now() - 50_000).toISOString(), durationMs: 30_000 }]);
    const res = await fetch(`${t.base}/reports/plays/export?from=${day}&to=${day}&format=xlsx`, { headers: { cookie: admin } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(res.headers.get('content-disposition') ?? '', /proof-of-play-.*\.xlsx"/);
    const files = unzip(Buffer.from(await res.arrayBuffer()));

    for (const part of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml']) assert.ok(files.has(part), part);
    const workbook = files.get('xl/workbook.xml')!;
    for (const sheet of ['Summary', 'By ad', 'By screen', 'By day', 'Every play day']) assert.match(workbook, new RegExp(`name="${sheet}"`));

    const summary = files.get('xl/worksheets/sheet1.xml')!;
    assert.match(summary, /KDCC Darpan: proof of play/);
    assert.match(summary, /All screens and ads/);
    const byAd = files.get('xl/worksheets/sheet2.xml')!;
    assert.match(byAd, /દિવાળી FD ઓફર/, 'Gujarati kept as UTF-8');
    assert.match(byAd, /<pane ySplit="1"[^>]*state="frozen"/, 'header stays in view');
    assert.match(byAd, /<autoFilter ref="A1:D\d+"\/>/);
    assert.match(byAd, /<c r="B\d+" s="2"><v>\d+<\/v><\/c>/, 'plays are numbers, not text');
    const detail = files.get('xl/worksheets/sheet5.xml')!;
    assert.match(detail, /Clock test/);
    assert.match(detail, /<c r="F\d+" s="3"><v>0\.5<\/v><\/c>/, '30 s is 0.5 minutes');
    assert.equal((await call(t.base, 'GET', `/reports/plays/export?from=${day}&to=${day}&format=pdf`, { cookie: admin })).status, 400);
  });
});
