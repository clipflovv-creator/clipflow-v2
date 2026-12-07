// Range downloads for fragmented MP4 (YouTube DASH). The `sidx` box maps time → byte offsets,
// so a 10s clip from a 20h video downloads only the init header + the few fragments covering it.
import { concatBytes, fetchRanged, fetchRetry } from './net';

export interface SidxRef { start: number; end: number; t0: number; t1: number }

/** Parses a sidx box. `boxOffset` is the box's absolute byte offset in the file. */
export function parseSidx(buf: Uint8Array, boxOffset: number): SidxRef[] {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const size = v.getUint32(0);
  if (String.fromCharCode(buf[4], buf[5], buf[6], buf[7]) !== 'sidx') throw new Error('No sidx box at index range');
  const version = buf[8];
  const timescale = v.getUint32(16);
  let p = 20;
  let t = version === 0 ? v.getUint32(p) : Number(v.getBigUint64(p));
  p += version === 0 ? 4 : 8;
  const firstOffset = version === 0 ? v.getUint32(p) : Number(v.getBigUint64(p));
  p += version === 0 ? 4 : 8;
  p += 2; // reserved
  const count = v.getUint16(p);
  p += 2;
  let offset = boxOffset + size + firstOffset;
  const refs: SidxRef[] = [];
  for (let i = 0; i < count; i++) {
    const refSize = v.getUint32(p) & 0x7fffffff;
    const dur = v.getUint32(p + 4);
    p += 12;
    refs.push({ start: offset, end: offset + refSize - 1, t0: t / timescale, t1: (t + dur) / timescale });
    offset += refSize;
    t += dur;
  }
  return refs;
}

export interface TimeSlice { bytes: Uint8Array; relativeStart: number }

/** Init segment + only the fragments covering [startSec, endSec]. relativeStart = where startSec falls in the slice. */
export async function fetchTimeSlice(
  url: string,
  layout: { initEnd: number; indexStart: number; indexEnd: number },
  startSec: number,
  endSec: number,
  signal: AbortSignal,
  onBytes: (received: number, total: number) => void
): Promise<TimeSlice> {
  const useParam = url.includes('googlevideo.com');
  const head = useParam
    ? await fetchRetry(`${url}&range=0-${layout.indexEnd}`, { signal })
    : await fetchRetry(url, { signal, headers: { Range: `bytes=0-${layout.indexEnd}` } });
  if (!head.ok) throw new Error(`Index fetch failed: HTTP ${head.status}`);
  const headBytes = new Uint8Array(await head.arrayBuffer());
  const refs = parseSidx(headBytes.subarray(layout.indexStart), layout.indexStart);
  const picked = refs.filter((r) => r.t1 > startSec && r.t0 < endSec);
  if (!picked.length) throw new Error('Requested time range is outside the video');

  const from = picked[0].start;
  const to = picked[picked.length - 1].end;
  const total = to - from + 1;
  console.log(`[ClipFlow ext] range ${startSec}-${endSec}s → ${picked.length} fragments, ${(total / 1048576).toFixed(1)} MB`);
  const body = await fetchRanged(url, from, to + 1, signal, (n) => onBytes(n, total), 4 * 1024 * 1024, 4, useParam ? 'param' : 'header');
  return {
    bytes: concatBytes([headBytes.subarray(0, layout.initEnd + 1), body]),
    relativeStart: Math.max(0, startSec - picked[0].t0),
  };
}
