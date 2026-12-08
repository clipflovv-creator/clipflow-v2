// YouTube (full build only). Resolves through InnerTube with youtubei.js — no yt-dlp.
// Tries several InnerTube clients and keeps the first whose stream URLs actually play,
// because YouTube regularly breaks individual clients.
import { Innertube, Platform, type Types } from 'youtubei.js';
import type { CaptionCue, CaptionTrack, FormatOption, MediaInfo, RawStream } from '../protocol';
import { fetchRetry } from '../lib/net';
import { sandboxEval } from '../lib/sandbox-eval';
import { pickFormat, type Adapter } from './types';

Platform.load({
  ...Platform.shim,
  eval: (data) => sandboxEval(data.output),
});

// Clients tried without a login, then with the user's own YouTube login (cookies from this browser).
// YouTube changes which ones work per network: some answer "sign in to confirm you're not a bot"
// (LOGIN_REQUIRED), some return URLs that only serve the first few MB without a PO token. Logged-in
// TV / WEB sessions pass the bot check — that's the advantage of running in the user's browser.
// VISIONOS first: it's what yt-dlp uses — full-file URLs, no PO token, no login (needs a real visitor session).
const ANON_CLIENTS: Types.InnerTubeClient[] = ['VISIONOS', 'TV', 'IOS', 'ANDROID_VR', 'MWEB', 'WEB_EMBEDDED'];
const AUTH_CLIENTS: Types.InnerTubeClient[] = ['TV', 'WEB', 'MWEB', 'IOS'];

interface Stream {
  url: string; size: number; mime: string; width?: number; height?: number; fps?: number; bitrate: number; label: string;
  initEnd?: number; indexStart?: number; indexEnd?: number;   // fMP4 byte layout, enables range downloads
  language?: string; isDefaultAudio?: boolean; isDubbed?: boolean; audioScore?: number; trackName?: string;
}
type YtFormat = FormatOption & { video?: Stream; audio?: Stream };

/** The user's youtube.com cookies as a header string (read by the service worker), or '' if not logged in. */
async function youtubeCookie(): Promise<string> {
  const r = await chrome.runtime.sendMessage({ target: 'bg', type: 'getCookies', url: 'https://www.youtube.com' }).catch(() => null);
  return r?.header ?? '';
}

/** youtubei.js's own requests: retry transient network errors ("Failed to fetch") twice. */
async function fetchWithRetry(input: RequestInfo | URL, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    // Same 20 s limit for the response headers as fetchRetry: a stalled YouTube request would hang forever.
    const ctrl = new AbortController();
    init.signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const res = await fetch(input, { ...init, signal: ctrl.signal });
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      if (attempt >= 2 || init.signal?.aborted) throw err;
      console.warn(`[ClipFlow ext] YouTube request failed (${(err as Error).message}), retrying...`);
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
}

const sessions = new Map<'anon' | 'auth', Promise<Innertube>>();
function yt(mode: 'anon' | 'auth', cookie = ''): Promise<Innertube> {
  let s = sessions.get(mode);
  if (!s) {
    s = Innertube.create({
      retrieve_player: true,
      // Real visitor session from youtube.com (like yt-dlp). A locally generated one makes YouTube answer
      // LOGIN_REQUIRED ("confirm you're not a bot") for VISIONOS / TV / ANDROID_VR.
      generate_session_locally: false,
      // youtubei.js needs the cookie string to compute YouTube's SAPISIDHASH auth header; the browser
      // itself attaches the real cookies because the request is sent with credentials.
      ...(mode === 'auth' ? { cookie } : {}),
      fetch: (input, init) => fetchWithRetry(input, { ...init, credentials: mode === 'auth' ? 'include' : 'omit' }),
    }).catch((e) => { sessions.delete(mode); throw e; });
    sessions.set(mode, s);
  }
  return s;
}

function videoIdOf(url: URL): string | null {
  if (url.hostname === 'youtu.be') return url.pathname.slice(1, 12) || null;
  if (!/(^|\.)youtube\.com$/.test(url.hostname)) return null;
  return url.searchParams.get('v') || url.pathname.match(/\/(?:shorts|live|embed|v)\/([\w-]{11})/)?.[1] || null;
}

/**
 * A client is only usable if its URLs serve the *middle* of the file too — without a PO token some
 * clients (IOS, MWEB) serve the first few MB and then 403, which would break any clip past the start.
 */
async function servesWholeFile(st: Stream): Promise<boolean> {
  const mid = Math.max(0, Math.floor(st.size / 2) - 1024);
  const res = await fetchRetry(`${st.url}&range=${mid}-${mid + 1023}`, {}, 1).catch(() => null);
  return !!res?.ok;
}

async function tryClient(tube: Innertube, id: string, client: Types.InnerTubeClient) {
  const info = await tube.getBasicInfo(id, { client });
  if (info.playability_status?.status !== 'OK') {
    throw new Error(info.playability_status?.reason || info.playability_status?.status || 'not playable');
  }
  const streams: Array<Stream & RawStream> = [];
  for (const f of info.streaming_data?.adaptive_formats ?? []) {
    if (!f.content_length) continue;
    const url = await f.decipher(tube.session.player).catch(() => '');
    if (!url) continue;
    const aud = f.has_audio ? scoreYouTubeAudio({
      hasXtags: Boolean((f as any).xtags),
      url,
      isOriginalFlag: f.is_original,
      isDubbedFlag: (f as any).is_dubbed,
      isAutoDubbedFlag: (f as any).is_auto_dubbed,
      isDescriptiveFlag: (f as any).is_descriptive,
      isSecondaryFlag: (f as any).is_secondary,
      isDrc: (f as any).is_drc,
      language: f.language,
      trackId: (f as any).audio_track?.id,
      trackDisplayName: (f as any).audio_track?.display_name,
      audioIsDefault: (f as any).audio_track?.audio_is_default,
    }) : null;
    streams.push({
      url, size: f.content_length, mime: f.mime_type, height: f.height, fps: f.fps, bitrate: f.bitrate,
      label: f.quality_label || f.audio_quality || `${Math.round(f.bitrate / 1000)}k`,
      hasVideo: f.has_video, hasAudio: f.has_audio, itag: f.itag, width: f.width,
      initEnd: f.init_range?.end, indexStart: f.index_range?.start, indexEnd: f.index_range?.end,
      language: aud?.language ?? f.language ?? undefined,
      isDefaultAudio: aud?.isOriginal || undefined,
      isDubbed: aud?.isDubbed || undefined,
      audioScore: aud?.score,
      trackName: (f as any).audio_track?.display_name ?? undefined,
    });
  }
  if (!streams.length) throw new Error('no decipherable streams');
  // Probe the biggest video stream — the one most likely to be cut off.
  const probe = streams.filter((st) => st.hasVideo).sort((a, b) => b.size - a.size)[0] ?? streams[0];
  if (!(await servesWholeFile(probe))) throw new Error('URLs only serve the start of the file (PO token required)');
  return { info, streams };
}

async function resolveStreams(id: string) {
  const reasons: string[] = [];
  const attempt = async (mode: 'anon' | 'auth', clients: Types.InnerTubeClient[], cookie?: string) => {
    const tube = await yt(mode, cookie);
    for (const client of clients) {
      try {
        const r = await tryClient(tube, id, client);
        console.log(`[ClipFlow ext] YouTube: using ${client} (${mode === 'auth' ? 'your YouTube login' : 'anonymous'})`);
        return r;
      } catch (err: any) {
        const reason = err?.message || String(err);
        console.warn(`[ClipFlow ext] YouTube ${client} (${mode}) failed: ${reason}`);
        reasons.push(`${client}/${mode}: ${reason}`);
      }
    }
    return null;
  };

  const anon = await attempt('anon', ANON_CLIENTS);
  if (anon) return anon;

  const cookie = await youtubeCookie();
  if (!/(^|; )(__Secure-3PAPISID|SAPISID)=/.test(cookie)) {
    throw new Error('YouTube is asking this network to sign in. Log in to youtube.com in this browser and try again.');
  }
  console.log('[ClipFlow ext] anonymous access blocked — retrying with your YouTube login');
  const auth = await attempt('auth', AUTH_CLIENTS, cookie);
  if (auth) return auth;
  throw new Error(`YouTube blocked every client (${reasons.join(' | ')})`);
}

export interface YouTubeAudioMeta {
  hasXtags?: boolean;
  url?: string;
  isOriginalFlag?: boolean;
  isDubbedFlag?: boolean;
  isAutoDubbedFlag?: boolean;
  isDescriptiveFlag?: boolean;
  isSecondaryFlag?: boolean;
  isDrc?: boolean;
  language?: string | null;
  trackId?: string | null;
  trackDisplayName?: string | null;
  audioIsDefault?: boolean | null;
}

/**
 * Scores a YouTube audio track so the creator's original / default audio always beats dubbed tracks
 * (even when youtubei.js falsely sets is_original=true on tracks without xtags, or when YouTube
 * geo-defaults a local AI dub).
 */
export function scoreYouTubeAudio(meta: YouTubeAudioMeta): { score: number; isOriginal: boolean; isDubbed: boolean; language?: string } {
  let urlXtags = '';
  if (meta.url) {
    const raw = meta.url.match(/[?&]xtags=([^&]+)/)?.[1];
    if (raw) {
      try { urlXtags = decodeURIComponent(raw); } catch { urlXtags = raw; }
    }
  }

  const language = meta.language
    || urlXtags.match(/(?:^|:)lang=([^:&]+)/)?.[1]
    || meta.trackId?.split('.')[0]
    || undefined;

  const isDubbed = Boolean(
    meta.isDubbedFlag
    || meta.isAutoDubbedFlag
    || meta.isDescriptiveFlag
    || meta.isSecondaryFlag
    || /acont=(?:dubbed|dubbed-auto|descriptive|secondary)\b/i.test(urlXtags)
    || /\b(?:dubbed|auto-dubbed|descriptive)\b/i.test(meta.trackDisplayName || '')
    || /\.(?:3|10)$/.test(meta.trackId || '')
  );

  // Only trust youtubei.js is_original when xtags actually existed; when xtags is absent,
  // Format.js sets is_original=true on every track including Urdu/Bengali dubs.
  const isOriginal = !isDubbed && (
    /acont=original\b/i.test(urlXtags)
    || /\boriginal\b/i.test(meta.trackDisplayName || '')
    || /\.4$/.test(meta.trackId || '')
    || (Boolean(meta.hasXtags) && Boolean(meta.isOriginalFlag) && (!meta.trackDisplayName || Boolean(meta.audioIsDefault)))
  );

  let score = 0;
  if (isOriginal) score += 1000;
  if (isDubbed) score -= 1000;
  if (meta.audioIsDefault) score += 300;
  if (!meta.trackId && !meta.trackDisplayName && !language) score += 100;
  if (!isDubbed && language && /^en\b/i.test(language)) score += 50;
  if (!meta.isDrc) score += 10;

  return {
    score,
    isOriginal: isOriginal || (!isDubbed && Boolean(meta.audioIsDefault)),
    isDubbed,
    language,
  };
}

/**
 * Resolution tier for both landscape (1920x1080 → 1080) and vertical Shorts (1080x1920, label "1080p60" → 1080).
 * Using raw pixel height (1920) on 9:16 Shorts caused maxHeight=1080 to skip 1080p and 720p!
 */
function resolutionTier(s: Stream): number | undefined {
  const fromLabel = parseInt(s.label, 10);
  if (fromLabel >= 144) return fromLabel;
  if (s.width && s.height) return Math.min(s.width, s.height);
  return s.height;
}

/**
 * ffmpeg.wasm (@ffmpeg/core) includes H.264 (avc1) and VP9 decoders, NOT AV1 (av01) or HEVC.
 * Picking av01 causes ffmpeg.wasm to exit with code 1 whenever re-encoding or capturing frames.
 */
function videoCodecRank(s: Stream): number {
  if (s.mime.includes('av01') || s.mime.includes('hev1') || s.mime.includes('hvc1')) return -1;
  if (s.mime.includes('mp4') && s.mime.includes('avc1')) return 3;
  if (s.mime.includes('vp9') || s.mime.includes('vp09')) return 2;
  if (s.mime.includes('mp4')) return 1;
  return 0;
}

function buildFormats(streams: Awaited<ReturnType<typeof resolveStreams>>['streams']): YtFormat[] {
  const isMp4 = (s: Stream) => s.mime.includes('mp4');
  const audios = streams
    .filter((s) => s.hasAudio && !s.hasVideo)
    .sort((a, b) => (b.audioScore ?? 0) - (a.audioScore ?? 0) || b.bitrate - a.bitrate);
  const bestM4a = audios.find(isMp4);
  const bestWebmAudio = audios.find((s) => s.mime.includes('webm'));

  const videoCandidates = streams.filter((s) => s.hasVideo && !s.hasAudio && s.height);
  const decodable = videoCandidates.filter((s) => videoCodecRank(s) >= 0);
  const usableVideos = decodable.length ? decodable : videoCandidates;

  // One option per resolution tier: H.264/MP4 when available (plays & re-encodes everywhere), else VP9.
  const byTier = new Map<number, Stream>();
  for (const v of usableVideos) {
    const tier = resolutionTier(v);
    if (!tier) continue;
    const cur = byTier.get(tier);
    const vr = videoCodecRank(v);
    const cr = cur ? videoCodecRank(cur) : -99;
    const better = !cur || vr > cr || (vr === cr && v.bitrate > cur.bitrate);
    if (better) byTier.set(tier, v);
  }

  const formats: YtFormat[] = [];
  for (const [tier, v] of [...byTier.entries()].sort((a, b) => b[0] - a[0])) {
    // AAC audio muxes into MP4 with any video codec (H.264 / VP9), so prefer it.
    const audio = bestM4a ?? bestWebmAudio;
    if (!audio) continue;
    formats.push({
      id: `v${tier}-${isMp4(v) ? 'mp4' : 'webm'}`, label: v.label, height: tier, hasVideo: true, hasAudio: true,
      ext: isMp4(v) ? 'mp4' : 'webm', sizeBytes: v.size + audio.size, video: v, audio,
    });
  }
  if (bestM4a) {
    formats.push({ id: 'audio', label: `Audio ${Math.round(bestM4a.bitrate / 1000)}k`, hasVideo: false, hasAudio: true, ext: 'm4a', sizeBytes: bestM4a.size, audio: bestM4a });
  }
  return formats;
}

export const youtube: Adapter = {
  platform: 'youtube',
  match: (u) => !!videoIdOf(u),

  async resolve(url): Promise<MediaInfo> {
    const id = videoIdOf(url)!;
    const { info, streams } = await resolveStreams(id);
    const b = info.basic_info;
    if (b.is_live) throw new Error('YouTube live streams are not supported yet — try again after the stream ends');
    return {
      platform: 'youtube', kind: 'video', id, url: url.toString(), title: b.title || id, author: b.author,
      durationSec: b.duration, thumbnail: b.thumbnail?.[0]?.url, formats: buildFormats(streams),
      rawStreams: streams.map(({ label: _label, ...s }) => s),
      captionTracks: (info.captions?.caption_tracks ?? []).map((t) => ({
        lang: t.language_code, name: t.name?.toString() || t.language_code, auto: t.kind === 'asr', url: t.base_url,
      })),
    };
  },

  plan(info, options) {
    const audioOnly = !!options.output && ['mp3', 'm4a', 'wav'].includes(options.output);
    const f = (audioOnly ? info.formats.find((x) => x.id === 'audio') : undefined)
      ?? (pickFormat(info, options.formatId, options.maxHeight) as YtFormat);
    const yf = f as YtFormat;
    console.log(`[ClipFlow ext] YouTube format: ${yf.label} (video ${yf.video?.mime ?? 'none'}, audio ${yf.audio?.mime ?? 'none'} lang=${yf.audio?.language ?? 'default'} track=${yf.audio?.trackName ?? 'primary'})`);
    // YouTube serves video and audio separately (DASH) → always needs ffmpeg to join them.
    const toInput = (st: Stream, kind: 'video' | 'audio') => ({
      url: st.url, kind, mime: st.mime, size: st.size,
      layout: st.initEnd !== undefined && st.indexStart !== undefined && st.indexEnd !== undefined && st.mime.includes('mp4')
        ? { initEnd: st.initEnd, indexStart: st.indexStart, indexEnd: st.indexEnd } : undefined,
    });
    const inputs = audioOnly || !yf.video ? [toInput(yf.audio!, 'audio')] : [toInput(yf.video, 'video'), toInput(yf.audio!, 'audio')];
    return { formatLabel: yf.label, inputs, needsFfmpeg: true, durationSec: info.durationSec };
  },
};

/** Downloads one caption track (YouTube timedtext, json3) as timed cues. */
export async function fetchCaptionCues(track: CaptionTrack): Promise<CaptionCue[]> {
  if (!track.url) throw new Error('Caption track has no URL');
  const res = await fetchRetry(`${track.url}&fmt=json3`, { credentials: 'omit' });
  if (!res.ok) throw new Error(`Captions request failed: HTTP ${res.status}`);
  const data = await res.json();
  const cues: CaptionCue[] = [];
  for (const ev of data.events ?? []) {
    const text = (ev.segs ?? []).map((sg: any) => sg.utf8 ?? '').join('').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const start = (ev.tStartMs ?? 0) / 1000;
    cues.push({ start, end: start + (ev.dDurationMs ?? 0) / 1000, text });
  }
  return cues;
}
