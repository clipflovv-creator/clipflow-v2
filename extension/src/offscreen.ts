// Offscreen document: runs every job, entirely inside the extension (no installs).
//   1. resolve the link to stream URLs (from the user's own IP)
//   2. adapter.plan() → which streams to fetch
//   3a. nothing to change (single file, no trim/crop/conversion) → direct download
//   3b. otherwise → fetch only what's needed (YouTube time range via sidx, Twitch segments in range)
//       → ffmpeg.wasm cuts / crops / joins / converts → chrome.downloads
// Every step is logged here (inspect the offscreen page) and forwarded to the website's console.
import type { JobEvent, MediaInfo, Request } from './protocol';
import { findAdapter } from './adapters/detect';
import { pickFormat, type Plan, type StreamInput } from './adapters/types';
import { CancelledError, fetchBytes, fetchRanged, safeFilename } from './lib/net';
import { FFMPEG_MAX_BYTES, render, setFfmpegLog, type Output } from './lib/ffmpeg';
import { fetchTimeSlice } from './lib/sidx';
import { downloadVodRange, recordLive } from './lib/hls-download';

interface Job { cancel: AbortController; stop: AbortController }
const jobs = new Map<string, Job>();

/** Strips internal fields (stream URLs etc.) before info goes to the page. */
function publicInfo(info: MediaInfo): MediaInfo {
  const { rawStreams: _raw, captionTracks, ...rest } = info;
  return {
    ...rest,
    captionTracks: captionTracks?.map(({ url: _u, ...t }) => t),
    formats: info.formats.map(({ id, label, height, hasVideo, hasAudio, ext, sizeBytes }) => ({ id, label, height, hasVideo, hasAudio, ext, sizeBytes })),
  };
}

async function saveFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const r = await chrome.runtime.sendMessage({ target: 'bg', type: 'saveFile', url, filename });
  console.log('[ClipFlow ext] save result', r);
  if (r?.error) throw new Error(r.error);
}

async function handle(req: Request, send: (e: JobEvent) => void) {
  switch (req.type) {
    case 'getInfo': {
      const { adapter, url } = findAdapter(req.url);
      send({ event: 'info', info: publicInfo(await adapter.resolve(url)) });
      return;
    }
    case 'getStreams': {
      const { adapter, url } = findAdapter(req.url);
      const info = await adapter.resolve(url);
      // Instagram / X / Twitch clips: single MP4 files. Twitch VOD / live: HLS variant playlists.
      const hls = adapter.platform === 'twitch' && info.kind !== 'clip';
      const rawStreams = info.rawStreams ?? info.formats
        .filter((f): f is typeof f & { url: string } => typeof (f as any).url === 'string')
        .map((f) => ({
          url: f.url, mime: hls ? 'application/x-mpegURL' : 'video/mp4; codecs="avc1, mp4a.40.2"',
          height: f.height, bitrate: 0, hasVideo: f.hasVideo, hasAudio: true,
        }));
      console.log(`[ClipFlow ext] streams for ${info.platform}/${info.kind}: ${rawStreams.length}`);
      send({ event: 'streams', info: { ...publicInfo(info), rawStreams } });
      return;
    }
    case 'getCaptions': {
      const { adapter, url } = findAdapter(req.url);
      if (adapter.platform !== 'youtube' && adapter.platform !== 'facebook') {
        throw new Error('Captions are available for YouTube and Facebook videos');
      }
      const info = await adapter.resolve(url);
      const tracks = info.captionTracks ?? [];
      if (!tracks.length) throw new Error('This video has no captions');
      const matchLang = (code: string) => {
        const lc = code.toLowerCase();
        return tracks.find((t) => t.lang.toLowerCase() === lc && !t.auto)
          ?? tracks.find((t) => t.lang.toLowerCase().startsWith(`${lc}-`) && !t.auto)
          ?? tracks.find((t) => t.lang.toLowerCase() === lc)
          ?? tracks.find((t) => t.lang.toLowerCase().startsWith(`${lc}-`));
      };
      // Default to English ('en' / 'en-*') when requested or when no language is specified,
      // falling back to the first manual track or first available track if English isn't present.
      const track = (req.lang ? matchLang(req.lang) : undefined)
        ?? matchLang('en')
        ?? tracks.find((t) => !t.auto)
        ?? tracks[0];
      const cues = adapter.platform === 'facebook'
        ? await (await import('./adapters/facebook')).fetchFacebookCaptionCues(track)
        : await (await import('./adapters/youtube')).fetchCaptionCues(track);
      console.log(`[ClipFlow ext] captions ${track.lang}${track.auto ? ' (auto)' : ''}: ${cues.length} cues`);
      send({ event: 'captions', tracks: tracks.map(({ url: _u, ...t }) => t), lang: track.lang, cues });
      return;
    }
    case 'cancel':
    case 'stop': {
      const job = jobs.get(req.jobId);
      console.log(`[ClipFlow ext] ${req.type} requested for job ${req.jobId} (found: ${!!job})`);
      (req.type === 'cancel' ? job?.cancel : job?.stop)?.abort();
      send({ event: 'ack', jobId: req.jobId });
      return;
    }
    case 'download':
      return runDownload(req.url, req.options ?? {}, send);
  }
}

type Opts = NonNullable<Extract<Request, { type: 'download' }>['options']>;

async function runDownload(rawUrl: string, opts: Opts, send: (e: JobEvent) => void) {
  const jobId = crypto.randomUUID();
  const job: Job = { cancel: new AbortController(), stop: new AbortController() };
  jobs.set(jobId, job);
  const log = (message: string) => {
    console.log(`[ClipFlow ext] [${jobId.slice(0, 8)}] ${message}`);
    send({ event: 'log', jobId, message });
  };
  let lastProgress = 0;
  const progress = (stage: 'fetching' | 'processing' | 'recording' | 'saving', percent?: number, extra: { bytes?: number; seconds?: number } = {}) => {
    if (Date.now() - lastProgress < 250 && percent !== 100) return;
    lastProgress = Date.now();
    send({ event: 'progress', jobId, stage, percent, ...extra });
  };

  try {
    log(`Download requested: ${rawUrl} ${JSON.stringify(opts)}`);
    const { adapter, url } = findAdapter(rawUrl);

    log(`Resolving ${adapter.platform} link (from this browser's IP)...`);
    const info = await adapter.resolve(url);
    log(`Resolved "${info.title}" (${info.kind}, ${info.formats.length} formats, ${info.durationSec ?? '?'}s)`);

    const plan: Plan = await adapter.plan(info, opts);
    const output: Output = opts.output ?? 'mp4';
    const isImage = output === 'png' || output === 'jpg';
    const start = opts.startSec ?? 0;
    const end = opts.endSec ?? info.durationSec;
    // The editor always sends [0, Math.round(duration)] even when the user didn't trim anything.
    // Treat full-length ranges as untrimmed so full downloads skip slow libx264 re-encoding!
    const isFullVideo = !isImage
      && start <= 0.1
      && (opts.endSec === undefined || (!!info.durationSec && opts.endSec >= info.durationSec - 0.6));
    const hasRange = (opts.startSec !== undefined || opts.endSec !== undefined) && !isFullVideo;
    const processing = plan.needsFfmpeg || hasRange || !!opts.videoFilter || output !== 'mp4';
    log(`Plan: ${plan.formatLabel}, ${plan.inputs.length} input(s)${plan.hls ? ', HLS' : ''}${plan.live ? ', LIVE' : ''} → ${processing ? 'fetch + ffmpeg.wasm' : 'direct download'}`);
    const audioInput = plan.inputs.find((i) => i.kind === 'audio');
    const audioMeta = audioInput ? info.rawStreams?.find((s) => s.url === audioInput.url) : undefined;
    if (audioMeta?.language) {
      log(`Audio track: ${audioMeta.language}${audioMeta.isDefaultAudio ? ' (original/default)' : audioMeta.isDubbed ? ' (dubbed)' : ''}`);
    }
    send({ event: 'started', jobId, info: publicInfo(info), formatLabel: plan.formatLabel || pickFormat(info).label, usesFfmpeg: processing });

    const baseName = opts.filename || info.title;
    const clipDuration = hasRange && end !== undefined ? Math.max(0.1, end - start) : undefined;

    // ── 3a. Direct: the file is already what the user asked for ──
    if (!processing) {
      const bytes = await fetchBytes(plan.inputs[0].url, job.cancel.signal, (b, t) => progress('fetching', t ? (b / t) * 100 : undefined, { bytes: b }));
      if (job.cancel.signal.aborted) throw new CancelledError();
      await finish(bytes, 'video/mp4', safeFilename(baseName, 'mp4'), info.durationSec);
      return;
    }

    // ── 3b. Fetch only what's needed ──
    let video: Uint8Array | null = null;
    let audio: Uint8Array | null = null;
    let videoExt = 'mp4';
    let audioExt = 'm4a';
    let vStart = 0;
    let aStart = 0;
    let duration = isImage ? undefined : clipDuration;
    const signal = job.cancel.signal;

    if (plan.hls) {
      const playlist = plan.inputs[0].url;
      const r = plan.live
        ? await recordLive(playlist, plan.durationSec ?? 4 * 3600, signal, job.stop.signal,
            (bytes, seconds) => progress('recording', undefined, { bytes, seconds }))
        : await downloadVodRange(playlist, hasRange || isImage ? start : undefined, isImage ? start + 2 : hasRange ? end : undefined, signal,
            (bytes, pct) => progress('fetching', pct, { bytes }));
      video = r.bytes;
      videoExt = r.ext;
      vStart = r.relativeStart;
      if (plan.live) duration = undefined;
    } else {
      const fetched = new Map<StreamInput, { received: number; total: number }>();
      const report = () => {
        let r = 0; let t = 0;
        for (const v of fetched.values()) { r += v.received; t += v.total; }
        progress('fetching', t ? (r / t) * 100 : undefined, { bytes: r });
      };
      const grab = async (input: StreamInput) => {
        fetched.set(input, { received: 0, total: input.size ?? 0 });
        const onBytes = (received: number, total?: number) => { fetched.set(input, { received, total: total ?? input.size ?? 0 }); report(); };
        if ((hasRange || isImage) && input.layout) {
          // YouTube: only the fragments that cover the clip (a 10s clip from a 20h video ≈ a few MB).
          // Audio is tiny, so fetch it from 15s earlier: the video cut snaps back to a keyframe, and the
          // audio must already exist there or the clip starts silent.
          const from = input.kind === 'audio' ? Math.max(0, start - 15) : start;
          const s = await fetchTimeSlice(input.url, input.layout, from, isImage ? start + 1 : end ?? start + 60, signal, onBytes);
          return { bytes: s.bytes, rel: s.relativeStart + (start - from) };
        }
        if (input.size && input.url.includes('googlevideo.com')) {
          // Whole YouTube stream: parallel ranges (googlevideo throttles single connections).
          return { bytes: await fetchRanged(input.url, 0, input.size, signal, (n) => onBytes(n, input.size)), rel: hasRange || isImage ? start : 0 };
        }
        return { bytes: await fetchBytes(input.url, signal, onBytes), rel: hasRange || isImage ? start : 0 };
      };
      const results = await Promise.all(plan.inputs.map(async (input) => ({ input, ...(await grab(input)) })));
      for (const r of results) {
        const ext = r.input.mime?.includes('webm') ? 'webm' : r.input.kind === 'audio' ? 'm4a' : 'mp4';
        if (r.input.kind === 'audio') { audio = r.bytes; audioExt = ext; aStart = r.rel; }
        else { video = r.bytes; videoExt = ext; vStart = r.rel; }
      }
      if (!video && audio && isImage) throw new Error('This format has no video to take a frame from');
    }
    if (signal.aborted) throw new CancelledError();

    const totalBytes = (video?.byteLength ?? 0) + (audio?.byteLength ?? 0);
    log(`Fetched ${(totalBytes / 1048576).toFixed(1)} MB → processing with ffmpeg.wasm`);
    if (totalBytes > FFMPEG_MAX_BYTES) throw new Error('This clip is too large to process in the browser. Pick a shorter range or lower quality.');

    // Exact start needs a re-encode (~2.5x the clip length at 1080p in wasm). Do it when that stays under
    // ~2 minutes; longer clips use the fast lossless keyframe cut (in sync, may start a second or two early).
    const height = pickFormat(info, opts.formatId, opts.maxHeight).height ?? 1080;
    const estSec = (duration ?? 0) * 2.5 * Math.max(0.15, (height / 1080) ** 2);
    const exact = hasRange && !plan.live && output === 'mp4' && !!video && !!duration && estSec <= 120;
    log(exact ? `Exact cut (re-encode, ~${Math.round(estSec)}s)` : hasRange ? 'Fast keyframe cut (no re-encode)' : 'No cut');
    setFfmpegLog(log);
    const blob = await render({
      video, videoExt, audio, audioExt, vStart, aStart, duration, exact,
      filter: opts.videoFilter, output, audioBitrate: opts.audioBitrate,
      onProgress: (p) => progress('processing', p),
    });
    if (signal.aborted) throw new CancelledError();
    await finish(blob, blob.type, safeFilename(baseName, output), plan.live ? undefined : duration ?? info.durationSec);
  } catch (err: any) {
    const message = err instanceof CancelledError || err?.message === 'Cancelled' ? 'Cancelled' : err?.message || String(err);
    console.error(`[ClipFlow ext] [${jobId.slice(0, 8)}] failed:`, err);
    send({ event: 'error', jobId, message });
  } finally {
    jobs.delete(jobId);
  }

  // The only Blob in the pipeline: the finished file, handed to chrome.downloads.
  async function finish(data: Uint8Array | Blob, type: string, filename: string, durationSec?: number) {
    const blob = data instanceof Blob ? data : new Blob([data as BlobPart], { type });
    progress('saving', 100, { bytes: blob.size });
    log(`Saving ${filename} (${(blob.size / 1048576).toFixed(1)} MB) to Downloads`);
    await saveFile(blob, filename);
    log('Saved');
    send({ event: 'done', jobId, filename, sizeBytes: blob.size, durationSec });
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'job') return;
  let open = true;
  port.onDisconnect.addListener(() => { open = false; });
  const send = (e: JobEvent) => { if (open) port.postMessage(e); };
  port.onMessage.addListener((req: Request) => {
    console.log('[ClipFlow ext] request from page:', req.type);
    handle(req, send).catch((err) => {
      console.error('[ClipFlow ext] request failed:', err);
      send({ event: 'error', message: err?.message || String(err) });
    });
  });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target === 'offscreen' && msg.type === 'revoke') URL.revokeObjectURL(msg.url);
});

console.log(`[ClipFlow ext] offscreen ready (v${__VERSION__}, ${__BUILD__} build)`);
