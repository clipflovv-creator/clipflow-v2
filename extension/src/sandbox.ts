// Sandboxed page (eval allowed). Runs YouTube's player decipher script for youtubei.js.
window.addEventListener('message', (e) => {
  const { id, code } = e.data || {};
  if (!id) return;
  try {
    const result = new Function(code)();
    (e.source as Window).postMessage({ id, result }, '*');
  } catch (err: any) {
    (e.source as Window).postMessage({ id, error: String(err?.message || err) }, '*');
  }
});
