// Small pure functions that decide important things: which screens a setting reaches, sign-in codes,
// and which links can be broadcast.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isYoutubeHost, largeVideoNote, previewAt, youtubeId, type Manifest } from '@darpan/shared';
import { base32Decode, base32Encode, codeAt, decryptSecret, encryptSecret, hashRecoveryCode, verifyCode } from '../src/auth/totp';
import { hashDeviceToken, newDeviceToken, newPairingCode } from '../src/screens/device-auth';
import { appliesTo, type ScreenPlace } from '../src/screens/playlist-resolver.service';
import { olderBuildProblem } from '../src/releases/releases.service';
import './env'; // TOTP_ENCRYPTION_KEY for the secret round trip

describe('which screens a setting reaches', () => {
  const screen: ScreenPlace = { id: 's1', branchId: 'b1', branch: { talukaId: 't1', taluka: { regionId: 'r1' } } };
  const unpaired: ScreenPlace = { id: 's2', branchId: null, branch: null };
  const at = (targetType: 'SCREEN' | 'BRANCH' | 'TALUKA' | 'REGION' | 'ALL', id: string | null = null) => ({
    targetType,
    screenId: targetType === 'SCREEN' ? id : null,
    branchId: targetType === 'BRANCH' ? id : null,
    talukaId: targetType === 'TALUKA' ? id : null,
    regionId: targetType === 'REGION' ? id : null,
  });

  it('matches the screen, its branch, taluka, region and everything', () => {
    assert.equal(appliesTo(at('SCREEN', 's1'), screen, false), true);
    assert.equal(appliesTo(at('BRANCH', 'b1'), screen, false), true);
    assert.equal(appliesTo(at('TALUKA', 't1'), screen, false), true);
    assert.equal(appliesTo(at('REGION', 'r1'), screen, false), true);
    assert.equal(appliesTo(at('ALL'), screen, false), true);
  });

  it('does not match other places', () => {
    assert.equal(appliesTo(at('SCREEN', 'other'), screen, false), false);
    assert.equal(appliesTo(at('BRANCH', 'other'), screen, false), false);
    assert.equal(appliesTo(at('TALUKA', 'other'), screen, false), false);
    assert.equal(appliesTo(at('REGION', 'other'), screen, false), false);
  });

  it('can leave out the screen-level setting (to show what the screen inherits)', () => {
    assert.equal(appliesTo(at('SCREEN', 's1'), screen, true), false);
    assert.equal(appliesTo(at('BRANCH', 'b1'), screen, true), true);
  });

  it('gives a screen without a branch only its own settings', () => {
    assert.equal(appliesTo(at('SCREEN', 's2'), unpaired, false), true);
    assert.equal(appliesTo(at('ALL'), unpaired, false), false);
    assert.equal(appliesTo(at('BRANCH', 'b1'), unpaired, false), false);
  });
});

describe('two-step sign-in codes', () => {
  // RFC 6238 test secret: ASCII "12345678901234567890"
  const secret = base32Encode(Buffer.from('12345678901234567890'));

  it('encodes base32 the way authenticator apps expect', () => {
    assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.equal(base32Decode(secret).toString(), '12345678901234567890');
    assert.equal(base32Decode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq').toString(), '12345678901234567890');
  });

  it('produces the RFC 6238 reference codes (last 6 digits)', () => {
    assert.equal(codeAt(secret, Math.floor(59 / 30)), '287082');
    assert.equal(codeAt(secret, Math.floor(1111111109 / 30)), '081804');
    assert.equal(codeAt(secret, Math.floor(1234567890 / 30)), '005924');
  });

  it('accepts the current code and one step of clock drift either way', () => {
    const now = 1234567890_000;
    const step = Math.floor(now / 30_000);
    assert.equal(verifyCode(secret, codeAt(secret, step), null, now), step);
    assert.equal(verifyCode(secret, codeAt(secret, step - 1), null, now), step - 1);
    assert.equal(verifyCode(secret, codeAt(secret, step + 1), null, now), step + 1);
    assert.equal(verifyCode(secret, codeAt(secret, step - 2), null, now), null);
  });

  it('refuses a code that was already used', () => {
    const now = 1234567890_000;
    const step = Math.floor(now / 30_000);
    assert.equal(verifyCode(secret, codeAt(secret, step), step, now), null);
  });

  it('refuses anything that is not 6 digits', () => {
    assert.equal(verifyCode(secret, '12345', null), null);
    assert.equal(verifyCode(secret, 'abcdef', null), null);
  });

  it('stores secrets encrypted and reads them back', () => {
    const stored = encryptSecret(secret);
    assert.ok(!stored.includes(secret));
    assert.equal(decryptSecret(stored), secret);
    const [v, iv, tag, data] = stored.split('.');
    const tampered = [v, iv, tag, data.slice(0, -2) + (data.endsWith('AA') ? 'BB' : 'AA')].join('.');
    assert.throws(() => decryptSecret(tampered));
  });

  it('accepts recovery codes typed with spaces or capitals', () => {
    assert.equal(hashRecoveryCode('ABCD EFGH'), hashRecoveryCode('abcd-efgh'));
    assert.equal(hashRecoveryCode('abcdefgh'), hashRecoveryCode('abcd-efgh'));
  });
});

describe('TV tokens and pairing codes', () => {
  it('stores only a hash of the device token', () => {
    const { token, hash } = newDeviceToken();
    assert.ok(token.length >= 40);
    assert.equal(hash, hashDeviceToken(token));
    assert.notEqual(hash, token);
  });

  it('makes 6-digit pairing codes, keeping leading zeros', () => {
    for (let i = 0; i < 200; i++) assert.match(newPairingCode(), /^\d{6}$/);
  });
});

describe('broadcast links', () => {
  const id = 'dQw4w9WgXcQ';

  it('finds the video in every common YouTube link', () => {
    for (const url of [
      `https://www.youtube.com/watch?v=${id}`,
      `https://youtube.com/watch?v=${id}&t=30s`,
      `https://m.youtube.com/watch?v=${id}`,
      `https://youtu.be/${id}?si=abc`,
      `https://www.youtube.com/live/${id}?feature=share`,
      `https://www.youtube.com/embed/${id}`,
      `https://www.youtube.com/shorts/${id}`,
      `  https://www.youtube.com/watch?v=${id}  `,
    ]) {
      assert.equal(youtubeId(url), id, url);
    }
  });

  it('finds no video in channel pages and other sites', () => {
    assert.equal(youtubeId('https://www.youtube.com/@NarendraModi/live'), null);
    assert.equal(youtubeId('https://www.youtube.com/channel/UC1NF71EwP41VdjAU1iXdLkw'), null);
    assert.equal(youtubeId('https://www.youtube.com/watch?v=short'), null);
    assert.equal(youtubeId('https://example.com/watch?v=' + id), null);
    assert.equal(youtubeId('not a link'), null);
  });

  it('knows which links are YouTube (so they play in YouTube’s player)', () => {
    assert.equal(isYoutubeHost('https://www.youtube.com/@NarendraModi/live'), true);
    assert.equal(isYoutubeHost('https://youtu.be/' + id), true);
    assert.equal(isYoutubeHost('https://notyoutube.com/x'), false);
    assert.equal(isYoutubeHost('https://cdn.example.com/live/index.m3u8'), false);
  });
});

describe('app builds only go up (K4)', () => {
  it('refuses a build that is not newer than the newest uploaded, and says how to fix it', () => {
    assert.equal(olderBuildProblem(1001, null), null);
    assert.equal(olderBuildProblem(1043, { versionCode: 1042, versionName: '0.1.1042' }), null);
    assert.match(olderBuildProblem(1042, { versionCode: 1042, versionName: '0.1.1042' })!, /not newer/);
    const msg = olderBuildProblem(1003, { versionCode: 142, versionName: '0.1.142' });
    assert.equal(msg, null, 'the offset lifts new builds above the old run numbers');
    assert.match(olderBuildProblem(5, { versionCode: 1042, versionName: '0.1.1042' })!, /version\.properties/);
  });
});

describe('large video warning', () => {
  const v = (mb: number, sec: number | null, extra: object = {}) =>
    ({ type: 'VIDEO', status: 'READY', sizeBytes: mb * 1_048_576, durationSec: sec, ...extra }) as Parameters<typeof largeVideoNote>[0];

  it('a short ad is fine', () => {
    assert.equal(largeVideoNote(v(10, 20)), null);
    assert.equal(largeVideoNote(v(80, null, { type: 'IMAGE' })), null, 'images never');
    assert.equal(largeVideoNote(v(80, 120, { status: 'PROCESSING' })), null, 'only once processed');
  });

  it('a big or long video says how long each TV needs on a slow link', () => {
    assert.match(largeVideoNote(v(54, 40))!, /^54 MB: about 4 min for each TV to download on a 2 Mbps branch link/);
    assert.match(largeVideoNote(v(12, 95))!, /^95 s long, 12 MB: about 1 min/);
  });
});

describe('what a screen shows at a chosen time', () => {
  const item = (mediaId: string, validUntil: string | null = null) => ({
    mediaId, url: `/m/${mediaId}`, sha256: mediaId, size: 1, type: 'IMAGE' as const, durationSec: 10, validFrom: null, validUntil,
  });
  const manifest = (over: Partial<Manifest> = {}): Manifest => ({
    version: '1',
    items: [item('slide'), item('fd-offer'), item('evening-ad', '2026-12-25T00:00:00Z'), item('gold-loan')],
    playlists: [
      { id: 'eve', name: 'Evening', slots: [{ days: [], start: '17:00', end: '20:00', fromDate: null, toDate: null }], items: [{ mediaId: 'evening-ad', durationSec: 15 }] },
      { id: 'all', name: 'Main', slots: [], items: [{ mediaId: 'fd-offer', durationSec: 10 }, { mediaId: 'gold-loan', durationSec: 12 }] },
    ],
    settings: { orientation: 'LANDSCAPE', hours: { days: [1, 2, 3, 4, 5, 6], on: '10:00', off: '19:00', closedSaturdays: [2, 4] } },
    fallbackMediaId: 'slide',
    ...over,
  }) as Manifest;
  // India time = UTC + 5:30. Monday 21 Dec 2026.
  const ist = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`);

  it('plays the all-day playlist in the morning and the timed one in its slot', () => {
    const morning = previewAt(manifest(), ist('2026-12-21', '11:00'));
    assert.equal(morning.state, 'PLAYLIST');
    assert.equal(morning.playlist?.name, 'Main');
    assert.deepEqual(morning.items.map((i) => i.mediaId), ['fd-offer', 'gold-loan']);
    assert.equal(morning.loopSec, 22);
    assert.equal(previewAt(manifest(), ist('2026-12-21', '18:00')).playlist?.name, 'Evening');
  });

  it('is dark outside display hours, on Sundays and on the 2nd Saturday', () => {
    assert.equal(previewAt(manifest(), ist('2026-12-21', '19:30')).state, 'OFF');
    assert.equal(previewAt(manifest(), ist('2026-12-20', '12:00')).state, 'OFF', 'Sunday');
    assert.equal(previewAt(manifest(), ist('2026-12-12', '12:00')).state, 'OFF', '2nd Saturday');
    assert.equal(previewAt(manifest(), ist('2026-12-19', '12:00')).state, 'PLAYLIST', '3rd Saturday');
  });

  it('falls through to the next playlist once the timed ad has ended, and to the default slide when nothing is left', () => {
    assert.equal(previewAt(manifest(), ist('2026-12-28', '18:00')).playlist?.name, 'Main', 'evening ad ended on the 25th');
    const onlyTimed = manifest({ playlists: [manifest().playlists[0]] });
    const slide = previewAt(onlyTimed, ist('2026-12-21', '11:00'));
    assert.equal(slide.state, 'DEFAULT_SLIDE');
    assert.deepEqual(slide.items.map((i) => i.mediaId), ['slide']);
    assert.equal(previewAt(manifest({ playlists: [], fallbackMediaId: null }), ist('2026-12-21', '11:00')).state, 'NOTHING');
  });

  it('a running broadcast holds the screen until it ends', () => {
    const broadcast = {
      id: 'b', kind: 'MESSAGE' as const, title: 'Branch closed today', message: null, media: null, link: null, muted: true,
      startedAt: ist('2026-12-21', '09:00').toISOString(), endsAt: ist('2026-12-21', '13:00').toISOString(),
    };
    assert.equal(previewAt(manifest({ broadcast }), ist('2026-12-21', '12:00')).state, 'BROADCAST');
    assert.equal(previewAt(manifest({ broadcast }), ist('2026-12-21', '14:00')).state, 'PLAYLIST');
  });
});
