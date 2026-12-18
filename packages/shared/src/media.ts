import type { MediaType } from './enums';

export const MediaStatus = {
  UPLOADED: 'UPLOADED', // waiting in the processing queue
  PROCESSING: 'PROCESSING',
  READY: 'READY',
  FAILED: 'FAILED',
} as const;
export type MediaStatus = (typeof MediaStatus)[keyof typeof MediaStatus];

/** A media item as the dashboard sees it (GET /api/media). Dates are ISO 8601 UTC. */
export interface MediaItem {
  id: string;
  displayName: string;
  originalName: string;
  type: MediaType;
  status: MediaStatus;
  errorMessage: string | null;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  /** Processed file size once READY, otherwise the uploaded size. */
  sizeBytes: number;
  originalSizeBytes: number;
  startDate: string | null;
  endDate: string | null;
  tags: string[];
  usedInPlaylists: number;
  uploadedBy: string | null;
  createdAt: string;
  updatedAt: string;
  thumbUrl: string | null;
  fileUrl: string | null;
  /** Shown on any screen that has nothing else to play. At most one poster is the default slide. */
  defaultSlide: boolean;
}

/** A processed video above this size is flagged as slow to reach branch TVs. */
export const LARGE_VIDEO_MB = 25;
/** ...or above this length. Most ads are 15 to 30 seconds. */
export const LONG_VIDEO_SEC = 60;
/** A slow branch link, for the time estimate (megabits per second). */
export const BRANCH_LINK_MBPS = 2;

/**
 * Null for a video that reaches TVs quickly, otherwise a plain warning with the time it takes on a
 * slow branch link. Every TV downloads the whole file before it can play it.
 */
export function largeVideoNote(m: Pick<MediaItem, 'type' | 'status' | 'sizeBytes' | 'durationSec'>): string | null {
  if (m.type !== 'VIDEO' || m.status !== 'READY') return null;
  const mb = m.sizeBytes / 1_048_576;
  const long = (m.durationSec ?? 0) > LONG_VIDEO_SEC;
  if (mb <= LARGE_VIDEO_MB && !long) return null;
  const min = Math.max(1, Math.round((m.sizeBytes * 8) / (BRANCH_LINK_MBPS * 1_000_000) / 60));
  const why = long ? `${Math.round(m.durationSec!)} s long, ${Math.round(mb)} MB` : `${Math.round(mb)} MB`;
  return `${why}: about ${min} min for each TV to download on a ${BRANCH_LINK_MBPS} Mbps branch link before it can play. A shorter clip reaches screens faster.`;
}

export interface MediaListResponse {
  items: MediaItem[];
  counts: { all: number; images: number; videos: number; processing: number; failed: number };
  /** Pass as `cursor` to get the next page; null on the last page. */
  nextCursor: string | null;
}

/** Media list page size: default and largest allowed. */
export const MEDIA_PAGE_SIZE = 200;
export const MEDIA_PAGE_MAX = 500;

export interface UploadResult {
  created: MediaItem[];
  duplicates: { fileName: string; existingId: string; existingName: string }[];
  rejected: { fileName: string; reason: string }[];
}

export interface UpdateMediaRequest {
  displayName?: string;
  startDate?: string | null;
  endDate?: string | null;
  tags?: string[];
  /** Make this poster the default slide (true), or stop it being one (false). */
  defaultSlide?: boolean;
}
