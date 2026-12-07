// Twitch HLS: VOD ranges (parallel segment fetch) and live recording (playlist polling).
import { parseMedia, type Segment } from './hls';
import { CancelledError, concatBytes, fetchRetry, fetchText, mapPool } from './net';

export interface HlsResult { bytes: Uint8Array; ext: 'ts' | 'mp4'; durationSec: number; relativeStart: number }

/** Twitch marks copyright-muted VOD segments; the "-unmuted" name 403s, the "-muted" one works. */
async function fetchSegment(seg: Segment, signal: AbortSignal): Promise<Uint8Array> {
  let res = await fetchRetry(seg.url, { signal });
  if (res.status === 403 && seg.url.includes('-unmuted')) res = await fetchRetry(seg.url.replace('-unmuted', '-muted'), { signal });
  if (!res.ok) throw new Error(`Segment ${seg.seq} failed: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Only the segments overlapping [startSec, endSec], 6 at a time. */
export async function downloadVodRange(
  playlistUrl: string,
  startSec: number | undefined,
  endSec: number | undefined,
  signal: AbortSignal,
  onProgress: (bytes: number, percent: number) => void
): Promise<HlsResult> {
  const pl = parseMedia(await fetchText(playlistUrl, { signal }), playlistUrl);
  let t = 0;
  let firstStart: number | null = null;   // VOD time where the first kept segment begins
  const selected = pl.segments.filter((s) => {
    const from = t;
    t += s.duration;
    const keep = (startSec === undefined || t > startSec) && (endSec === undefined || from < endSec);
    if (keep && firstStart === null) firstStart = from;
    return keep;
  });
  if (!selected.length) throw new Error('Nothing in that time range');
  console.log(`[ClipFlow ext] Twitch VOD: ${selected.length}/${pl.segments.length} segments for ${startSec ?? 0}-${endSec ?? 'end'}s`);

  let bytes = 0;
  let done = 0;
  const parts = await mapPool(selected, 6, async (seg) => {
    const buf = await fetchSegment(seg, signal);
    bytes += buf.byteLength;
    onProgress(bytes, (++done / selected.length) * 100);
    return buf;
  }, signal);
  const init = pl.initUrl ? [new Uint8Array(await (await fetchRetry(pl.initUrl, { signal })).arrayBuffer())] : [];
  return {
    bytes: concatBytes([...init, ...parts]),
    ext: pl.initUrl ? 'mp4' : 'ts',
    durationSec: selected.reduce((a, s) => a + s.duration, 0),
    relativeStart: startSec !== undefined ? Math.max(0, startSec - (firstStart ?? 0)) : 0,
  };
}

/** Records a live playlist until stopSignal, the stream ends, or maxSec. Skips stitched ads. */
export async function recordLive(
  playlistUrl: string,
  maxSec: number,
  signal: AbortSignal,
  stopSignal: AbortSignal,
  onProgress: (bytes: number, seconds: number) => void
): Promise<HlsResult> {
  const parts: Uint8Array[] = [];
  let lastSeq = -1;
  let bytes = 0;
  let recorded = 0;
  let init: Uint8Array | null = null;
  let misses = 0;

  while (!stopSignal.aborted && recorded < maxSec) {
    if (signal.aborted) throw new CancelledError();
    let pl;
    try {
      pl = parseMedia(await fetchText(playlistUrl, { signal }), playlistUrl);
      misses = 0;
    } catch {
      if (signal.aborted) throw new CancelledError();
      if (++misses > 5) break; // stream went away; keep what we have
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (pl.initUrl && !init) init = new Uint8Array(await (await fetchRetry(pl.initUrl, { signal })).arrayBuffer());
    for (const seg of pl.segments.filter((s) => s.seq > lastSeq)) {
      lastSeq = seg.seq;
      // Real content segments are titled "live"; anything else is a stitched ad.
      if (seg.title && !seg.title.startsWith('live')) { onProgress(bytes, recorded); continue; }
      const buf = await fetchSegment(seg, signal).catch(() => null);
      if (!buf) continue;
      parts.push(buf);
      bytes += buf.byteLength;
      recorded += seg.duration;
      onProgress(bytes, recorded);
    }
    if (pl.ended) break;
    await new Promise<void>((r) => {
      const t = setTimeout(r, Math.max(1000, pl.targetDuration * 1000));
      stopSignal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
    });
  }
  if (!parts.length) throw new Error('Recording stopped before any video was captured');
  console.log(`[ClipFlow ext] Twitch live: recorded ${recorded.toFixed(1)}s, ${(bytes / 1048576).toFixed(1)} MB`);
  return { bytes: concatBytes(init ? [init, ...parts] : parts), ext: init ? 'mp4' : 'ts', durationSec: recorded, relativeStart: 0 };
}
