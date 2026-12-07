import type { DownloadOptions, MediaInfo, Platform } from '../protocol';

/** One stream to fetch. */
export interface StreamInput {
  url: string;
  referer?: string;
  kind?: 'video' | 'audio' | 'av';    // av = single file with both
  mime?: string;
  size?: number;
  /** fMP4 byte layout (YouTube DASH) → enables fetching only a time range via sidx */
  layout?: { initEnd: number; indexStart: number; indexEnd: number };
}

/**
 * What to fetch for a download. The offscreen runner decides how:
 * - direct download (single file, nothing to change), or
 * - fetch only what's needed + ffmpeg.wasm (mux / HLS / trim / crop / audio conversion).
 */
export interface Plan {
  formatLabel: string;
  inputs: StreamInput[];   // 1 = single file or stream; 2 = separate video + audio (YouTube DASH)
  needsFfmpeg: boolean;    // true when the source can't be saved as-is (DASH, HLS)
  hls?: boolean;           // Twitch VOD / live playlists
  live?: boolean;          // record until stopped
  durationSec?: number;
}

export interface Adapter {
  platform: Platform;
  match(url: URL): boolean;
  resolve(url: URL): Promise<MediaInfo>;
  plan(info: MediaInfo, options: DownloadOptions): Promise<Plan> | Plan;
}

/** Picks the requested format, else the best at or below maxHeight, else the first (adapters list best first). */
export function pickFormat(info: MediaInfo, formatId?: string, maxHeight?: number) {
  const byHeight = maxHeight
    ? info.formats.find((x) => x.hasVideo && x.ext === 'mp4' && (x.height ?? 0) <= maxHeight) ??
      info.formats.find((x) => x.hasVideo && (x.height ?? 0) <= maxHeight)
    : undefined;
  const f = (formatId && info.formats.find((x) => x.id === formatId)) || byHeight || info.formats[0];
  if (!f) throw new Error('No downloadable formats found');
  return f;
}
