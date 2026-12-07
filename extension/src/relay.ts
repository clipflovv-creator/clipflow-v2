// relay.html: a hidden iframe the ClipFlow website embeds. It runs at the extension's origin,
// so it can fetch platform CDN bytes from the user's own IP without CORS, and hands the bytes
// back to the page as a transferable ArrayBuffer (no copies, no base64, no server relay).
//
// Locked down: only our site origins may talk to it, and only platform media hosts may be fetched,
// so other websites can't use it as an open proxy.

const ALLOWED_ORIGINS: string[] = __SITE_ORIGINS__;
const MEDIA_HOSTS = [
  'googlevideo.com',
  'cdninstagram.com', 'fbcdn.net', 'fbsbx.com',
  'twimg.com',
  'ttvnw.net', 'jtvnw.net', 'cloudfront.net',
].filter((h) => __BUILD__ === 'full' || h !== 'googlevideo.com');

interface RelayRequest { id: string; url: string; range?: string }

const inflight = new Map<string, AbortController>();

function allowedUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && MEDIA_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

window.addEventListener('message', async (e) => {
  if (!ALLOWED_ORIGINS.includes(e.origin)) return;
  const reply = (msg: object, transfer: Transferable[] = []) => (e.source as Window).postMessage({ source: 'clipflow-relay', ...msg }, e.origin, transfer);

  if (e.data?.type === 'abort') {
    inflight.get(e.data.id)?.abort();
    return;
  }
  if (e.data?.type !== 'fetch') return;
  const { id, url, range } = e.data as RelayRequest;
  if (!allowedUrl(url)) {
    reply({ id, error: 'URL not allowed' });
    return;
  }

  const ctrl = new AbortController();
  inflight.set(id, ctrl);
  try {
    const res = await fetch(url, { headers: range ? { Range: range } : {}, credentials: 'omit', signal: ctrl.signal });
    const headers = {
      'content-type': res.headers.get('content-type') || '',
      'content-length': res.headers.get('content-length') || '',
      'content-range': res.headers.get('content-range') || '',
    };
    const total = Number(headers['content-length']) || 0;
    const parts: Uint8Array[] = [];
    let received = 0;
    let lastReport = 0;
    const reader = res.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      received += value.byteLength;
      if (Date.now() - lastReport > 200) {
        lastReport = Date.now();
        reply({ id, progress: received, total });
      }
    }
    const body = new Uint8Array(received);
    let off = 0;
    for (const p of parts) { body.set(p, off); off += p.byteLength; }
    reply({ id, status: res.status, headers, body: body.buffer }, [body.buffer]);
  } catch (err: any) {
    reply({ id, error: ctrl.signal.aborted ? 'aborted' : String(err?.message || err) });
  } finally {
    inflight.delete(id);
  }
});

// Tell the embedding page we're ready.
for (const origin of ALLOWED_ORIGINS) {
  try { window.parent.postMessage({ source: 'clipflow-relay', ready: true }, origin); } catch {}
}
