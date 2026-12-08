// MV3 extension pages can't eval. YouTube's decipher script runs in sandbox.html
// (an iframe inside offscreen.html) and the result comes back over postMessage.

let nextId = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

if (typeof window !== 'undefined') {
  window.addEventListener('message', (e) => {
    const { id, result, error } = e.data || {};
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    error ? p.reject(new Error(error)) : p.resolve(result);
  });
}

export function sandboxEval(code: string): Promise<any> {
  const frame = document.getElementById('sandbox') as HTMLIFrameElement | null;
  if (!frame?.contentWindow) return Promise.reject(new Error('Sandbox frame missing'));
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    frame.contentWindow!.postMessage({ id, code }, '*');
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error('Sandbox eval timed out'));
    }, 15_000);
  });
}
