// Message protocol shared by the website bridge, content script and offscreen job runner.

export type Platform = 'youtube' | 'instagram' | 'twitter' | 'twitch' | 'facebook';
export type MediaKind = 'video' | 'clip' | 'vod' | 'live' | 'post' | 'reel';

export interface FormatOption {
  id: string;
  label: string;          // "1080p60", "Audio 128k", "source"
  height?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  ext: 'mp4' | 'm4a' | 'webm' | 'ts';
  sizeBytes?: number;
}

/** A directly fetchable stream, resolved from the user's own IP. Used by the website's editor engine. */
export interface RawStream {
  url: string;
  itag?: number;
  mime: string;           // e.g. 'video/mp4; codecs="avc1.640028"'
  width?: number;
  height?: number;
  fps?: number;
  bitrate: number;
  size?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  language?: string;
  isDefaultAudio?: boolean;
  isDubbed?: boolean;
}

export interface MediaInfo {
  platform: Platform;
  kind: MediaKind;
  id: string;
  url: string;
  title: string;
  author?: string;
  durationSec?: number;
  thumbnail?: string;
  isLive?: boolean;
  formats: FormatOption[];
  rawStreams?: RawStream[];   // internal; only sent to the page by getStreams
  captionTracks?: CaptionTrack[];
}

export interface CaptionTrack {
  lang: string;
  name: string;
  auto: boolean;      // YouTube auto-generated (ASR)
  url?: string;       // internal
}

export interface CaptionCue { start: number; end: number; text: string }

export interface DownloadOptions {
  formatId?: string;       // omitted → best
  startSec?: number;       // VOD / long-form range
  endSec?: number;
  maxLiveSec?: number;     // live capture cap (default 4h)
  filename?: string;
  maxHeight?: number;      // pick the best format at or below this height (editor quality picker)
  videoFilter?: string;    // ffmpeg -vf chain from the editor (crop / aspect ratio)
  output?: OutputFormat;   // default mp4
  audioBitrate?: string;   // mp3 / m4a bitrate, e.g. '320k'; omitted → best quality
}

export type OutputFormat = 'mp4' | 'mp3' | 'm4a' | 'wav' | 'jpg' | 'png';   // jpg/png = single frame at startSec

/** Page → extension (via window.postMessage, relayed by content script) */
export type Request =
  | { type: 'ping' }
  | { type: 'getInfo'; url: string }
  | { type: 'getStreams'; url: string }
  | { type: 'download'; url: string; options?: DownloadOptions }
  | { type: 'getCaptions'; url: string; lang?: string }
  | { type: 'cancel'; jobId: string }
  | { type: 'stop'; jobId: string };   // live: stop recording and save what we have

export type ProgressStage = 'fetching' | 'processing' | 'recording' | 'saving';

/** Extension → page, streamed per request id */
export type JobEvent =
  | { event: 'pong'; version: string; build: 'store' | 'full'; platforms: Platform[]; relayUrl: string }
  | { event: 'info'; info: MediaInfo }
  | { event: 'streams'; info: MediaInfo }
  | { event: 'captions'; tracks: CaptionTrack[]; lang: string; cues: CaptionCue[] }
  | { event: 'started'; jobId: string; info: MediaInfo; formatLabel: string; usesFfmpeg: boolean }
  | { event: 'progress'; jobId: string; stage: ProgressStage; percent?: number; bytes?: number; seconds?: number }
  | { event: 'log'; jobId?: string; message: string }
  | { event: 'done'; jobId: string; filename: string; sizeBytes: number; durationSec?: number }
  | { event: 'error'; jobId?: string; message: string }
  | { event: 'ack'; jobId?: string };

export const PAGE_SOURCE = 'clipflow-page';
export const EXT_SOURCE = 'clipflow-ext';
