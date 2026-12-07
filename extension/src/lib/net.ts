export class CancelledError extends Error {
  constructor() { super('Cancelled'); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch with retries on network errors / 5xx / 429. Other 4xx fail fast. */
// A server that accepts the connection but never answers (YouTube does this when throttling) would
// otherwise hang the request forever. Only the wait for the response headers is limited; the body of a
// large download may take as long as it needs.
const HEADERS_TIMEOUT_MS = 20_000;

export async function fetchRetry(url: string, init: RequestInit = {}, retries = 3): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (init.signal?.aborted) throw new CancelledError();
    const ctrl = new AbortController();
    init.signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, HEADERS_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok || (res.status < 500 && res.status !== 429)) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      clearTimeout(timer);
      if (init.signal?.aborted) throw new CancelledError();
      lastErr = timedOut ? new Error(`No response from ${new URL(url).host} in ${HEADERS_TIMEOUT_MS / 1000}s`) : err;
      if (timedOut) console.warn(`[ClipFlow ext] ${lastErr instanceof Error ? lastErr.message : lastErr}, retrying`);
    }
    await sleep(500 * 2 ** attempt);
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function fetchJson<T = any>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetchRetry(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json() as Promise<T>;
}

export async function fetchText(url: string, init: RequestInit = {}): Promise<string> {
  const res = await fetchRetry(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.text();
}

/** Joins chunks into one array. Media stays in plain JS memory (no Blobs): Blob reads go through the
 *  browser process and can stall for minutes when the PC is low on RAM. */
export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

/** Streams a response body into bytes, reporting progress. */
async function readBody(res: Response, onBytes: (received: number, total?: number) => void, total?: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    received += value.byteLength;
    onBytes(received, total);
  }
  return concatBytes(parts);
}

/**
 * Downloads a whole file. If the server supports ranges (twimg, Instagram/Facebook CDN, Twitch clips do),
 * it's fetched as parallel 4 MB ranges — single connections to these CDNs are slow.
 */
export async function fetchBytes(
  url: string,
  signal: AbortSignal,
  onBytes: (received: number, total?: number) => void
): Promise<Uint8Array> {
  const CHUNK = 4 * 1024 * 1024;
  const first = await fetchRetry(url, { signal, headers: { Range: `bytes=0-${CHUNK - 1}` } });
  if (!first.ok) throw new Error(`Download failed: HTTP ${first.status}`);
  const total = Number(first.headers.get('content-range')?.split('/')[1]) || undefined;
  if (first.status !== 206 || !total) {
    // No range support: plain streaming download.
    return readBody(first, onBytes, Number(first.headers.get('content-length')) || undefined);
  }
  const head = new Uint8Array(await first.arrayBuffer());
  onBytes(head.byteLength, total);
  if (head.byteLength >= total) return head;
  const rest = await fetchRanged(url, head.byteLength, total, signal, (n) => onBytes(head.byteLength + n, total), CHUNK, 6, 'header');
  return concatBytes([head, rest]);
}

/**
 * Byte range [from, to) as parallel chunks. mode 'param' uses googlevideo's &range=a-b query
 * (googlevideo throttles single connections); 'header' uses a standard Range header.
 */
export async function fetchRanged(
  url: string,
  from: number,
  to: number,
  signal: AbortSignal,
  onBytes: (received: number) => void,
  chunk = 10 * 1024 * 1024,
  concurrency = 4,
  mode: 'param' | 'header' = 'param'
): Promise<Uint8Array> {
  const ranges: Array<[number, number]> = [];
  for (let s = from; s < to; s += chunk) ranges.push([s, Math.min(s + chunk, to) - 1]);
  let received = 0;
  const parts = await mapPool(ranges, concurrency, async ([s, e]) => {
    const res = mode === 'param'
      ? await fetchRetry(`${url}&range=${s}-${e}`, { signal })
      : await fetchRetry(url, { signal, headers: { Range: `bytes=${s}-${e}` } });
    if (!res.ok) throw new Error(`Range ${s}-${e} failed: HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    received += buf.byteLength;
    onBytes(received);
    return buf;
  }, signal);
  return concatBytes(parts);
}

/** Ordered parallel map with a fixed number of workers. */
export async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      if (signal?.aborted) throw new CancelledError();
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

export function safeFilename(title: string, ext: string): string {
  const base = title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'video';
  return `${base}.${ext}`;
}
