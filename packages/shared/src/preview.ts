import type { Manifest } from './device-protocol';
import type { MediaType } from './enums';
import { hoursOn, slotsActive } from './schedule';

/**
 * What a screen will show at a chosen time, worked out from its manifest by the same rules the TV
 * uses (apps/tv Playback.queueNow): a running broadcast holds the screen; outside display hours it
 * goes dark; otherwise the first playlist whose time slots match and that has an ad inside its
 * start and end dates; otherwise the default slide. Files not yet on the TV are not considered:
 * this is what head office has set up, not what one TV has downloaded.
 */
export type PreviewState = 'BROADCAST' | 'OFF' | 'PLAYLIST' | 'DEFAULT_SLIDE' | 'NOTHING';

export interface PreviewItem {
  mediaId: string;
  type: MediaType;
  durationSec: number;
  /** Filled in by the server from the media library. */
  name?: string;
  thumbUrl?: string | null;
}

export interface ScreenPreview {
  at: string;
  state: PreviewState;
  /** One plain sentence for the dashboard. */
  reason: string;
  playlist: { id: string; name: string } | null;
  items: PreviewItem[];
  broadcast: { kind: string; title: string | null; endsAt: string | null } | null;
  /** Length of one full round of the playlist, in seconds. */
  loopSec: number;
}

/** GET /api/screens/:id/preview?at=ISO */
export type ScreenPreviewResponse = ScreenPreview;

export function previewAt(m: Manifest, at: Date): ScreenPreview {
  const t = at.getTime();
  const base = { at: at.toISOString(), playlist: null, items: [] as PreviewItem[], broadcast: null, loopSec: 0 };

  const b = m.broadcast;
  if (b && Date.parse(b.startedAt) <= t && (b.endsAt === null || t < Date.parse(b.endsAt))) {
    return {
      ...base,
      state: 'BROADCAST',
      reason: 'A broadcast holds the screen at this time; the playlists carry on when it ends.',
      broadcast: { kind: b.kind, title: b.title, endsAt: b.endsAt },
    };
  }

  if (m.settings.hours && !hoursOn(m.settings.hours, at)) {
    return { ...base, state: 'OFF', reason: 'Outside display hours: the screen is dark.' };
  }

  const byId = new Map(m.items.map((i) => [i.mediaId, i]));
  const inDates = (id: string) => {
    const i = byId.get(id);
    if (!i) return false;
    return (i.validFrom === null || t >= Date.parse(i.validFrom)) && (i.validUntil === null || t <= Date.parse(i.validUntil));
  };

  let timedButEmpty = false;
  for (const p of m.playlists) {
    if (!slotsActive(p.slots, at)) continue;
    const items = p.items
      .filter((e) => inDates(e.mediaId))
      .map((e): PreviewItem => ({ mediaId: e.mediaId, type: byId.get(e.mediaId)!.type, durationSec: e.durationSec }));
    if (!items.length) {
      timedButEmpty = true;
      continue;
    }
    return {
      ...base,
      state: 'PLAYLIST',
      reason: p.slots.length ? `"${p.name}" is scheduled for this time.` : `"${p.name}" plays all day here.`,
      playlist: { id: p.id, name: p.name },
      items,
      loopSec: items.reduce((a, i) => a + i.durationSec, 0),
    };
  }

  const why = !m.playlists.length
    ? 'No playlist reaches this screen.'
    : timedButEmpty
      ? 'Every ad in the playlist for this time is outside its start and end dates.'
      : 'No playlist is set for this time.';
  const fallback = m.fallbackMediaId ? byId.get(m.fallbackMediaId) : undefined;
  if (fallback) {
    return {
      ...base,
      state: 'DEFAULT_SLIDE',
      reason: `${why} The default slide shows.`,
      items: [{ mediaId: fallback.mediaId, type: fallback.type, durationSec: fallback.durationSec }],
    };
  }
  return { ...base, state: 'NOTHING', reason: `${why} There is no default slide, so the screen shows a waiting message.` };
}
