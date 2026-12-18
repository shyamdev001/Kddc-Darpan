import type { ManifestItem } from './device-protocol';
import type { PlaylistSource } from './screen';

/**
 * Broadcasts take over screens at once: an urgent message, a poster or video from the media
 * library, or a live stream (YouTube or a direct .m3u8 / .mp4 link). The newest one that applies
 * to a screen wins; the playlists carry on where they were when it ends.
 */
export const BROADCAST_KINDS = ['MESSAGE', 'MEDIA', 'LINK'] as const;
export type BroadcastKind = (typeof BROADCAST_KINDS)[number];

export const BROADCAST_TITLE_MAX = 80;
export const BROADCAST_MESSAGE_MAX = 500;

/** What the TV needs to show a broadcast. */
export interface ManifestBroadcast {
  id: string;
  kind: BroadcastKind;
  title: string | null;
  /** Full text for MESSAGE; a strip along the bottom for MEDIA and LINK. */
  message: string | null;
  /** MEDIA: the file, downloaded like any playlist item. */
  media: ManifestItem | null;
  /** LINK: 'youtube' plays in YouTube's own player; 'stream' plays the url directly. */
  link: { type: 'youtube'; youtubeId: string } | { type: 'stream'; url: string } | null;
  muted: boolean;
  /**
   * ISO time it was started (server clock). Recorded videos play from (now - startedAt), so every
   * screen shows the same moment instead of each starting from the beginning when it loads.
   */
  startedAt: string;
  /** ISO time it ends by itself. Null only for broadcasts started before every broadcast had an end. */
  endsAt: string | null;
}

/**
 * Every broadcast ends by itself, so one that is forgotten cannot keep the ads off the screens.
 * This is the length when none is chosen.
 */
export const BROADCAST_DEFAULT_MIN = 60;

/** How each screen under a broadcast is doing, from the TVs' heartbeats. */
export interface BroadcastScreenCount {
  /** Screens it applies to (paired). */
  total: number;
  playing: number;
  loading: number;
  error: number;
  /** Offline, or not yet reported. */
  waiting: number;
}

export interface BroadcastEntry {
  id: string;
  kind: BroadcastKind;
  title: string | null;
  message: string | null;
  media: { id: string; name: string; type: 'IMAGE' | 'VIDEO' } | null;
  url: string | null;
  isYoutube: boolean;
  muted: boolean;
  level: PlaylistSource;
  target: { id: string; name: string } | null;
  startedAt: string;
  endsAt: string | null;
  endedAt: string | null;
  startedBy: string | null;
  endedBy: string | null;
  active: boolean;
  /** Only for active broadcasts. */
  screens: BroadcastScreenCount | null;
  /** Error texts reported by screens, with screen names (first few). */
  problems: { screen: string; status: string }[];
}

/** Before starting a broadcast: which of the chosen screens can play a YouTube link. */
export interface BroadcastReach {
  screens: number;
  /** Screens whose WebView is missing or too old, with the reason. */
  youtubeNo: { id: string; name: string; reason: string }[];
  /** Screens that have not said (older app, or never connected since the update). */
  youtubeUnknown: number;
}

export interface BroadcastsResponse {
  active: BroadcastEntry[];
  recent: BroadcastEntry[];
}

export interface StartBroadcastRequest {
  kind: BroadcastKind;
  level: PlaylistSource;
  targetId?: string;
  title?: string;
  message?: string;
  mediaId?: string;
  url?: string;
  muted?: boolean;
  /** Minutes until it ends by itself; omitted = BROADCAST_DEFAULT_MIN. */
  durationMin?: number;
}

/**
 * The YouTube video id in a link, or null. Accepts watch, live, embed and shorts links and youtu.be.
 * A channel's "/live" page has no video id: the person must open the live video and copy its link.
 */
export function youtubeId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  const ok = (id: string | null | undefined) => (id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null);
  if (host === 'youtu.be') return ok(u.pathname.split('/')[1]);
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  if (u.pathname === '/watch') return ok(u.searchParams.get('v'));
  const m = /^\/(live|embed|shorts|v)\/([^/?#]+)/.exec(u.pathname);
  return ok(m?.[2]);
}

export function isYoutubeHost(url: string): boolean {
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/.test(host);
  } catch {
    return false;
  }
}

/**
 * Stream hosts allowed for direct (.m3u8 / .mp4) live links (SEC5). YouTube is always allowed: its
 * links are checked down to one video id. A super admin keeps this list; an entry allows that host
 * and its subdomains ("example.com" also allows "live.example.com").
 */
export interface StreamHostsResponse {
  hosts: string[];
}
export const MAX_STREAM_HOSTS = 50;

/** "https://Live.Example.com/x" or "live.example.com." -> "live.example.com"; null if not a host name. */
export function normalizeStreamHost(input: string): string | null {
  let h = input.trim().toLowerCase();
  if (!h) return null;
  if (/^[a-z]+:\/\//.test(h)) {
    try {
      h = new URL(h).hostname;
    } catch {
      return null;
    }
  }
  h = h.replace(/\.$/, '');
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h) ? h : null;
}

/** The link's host is on the list (or a subdomain of an entry). */
export function streamHostAllowed(url: string, hosts: readonly string[]): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  return hosts.some((h) => host === h || host.endsWith('.' + h));
}
