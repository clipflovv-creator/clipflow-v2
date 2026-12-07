// Content script on the ClipFlow website: relays window.postMessage requests from the page
// to the offscreen job runner over a runtime port, and streams events back.
import { EXT_SOURCE, PAGE_SOURCE, type Platform, type Request } from './protocol';

const PLATFORMS: Platform[] = __BUILD__ === 'full'
  ? ['youtube', 'instagram', 'twitter', 'twitch', 'facebook']
  : ['instagram', 'twitter', 'twitch', 'facebook'];

// Hidden iframe the page embeds to fetch media bytes from the user's IP (see relay.ts).
const RELAY_URL = chrome.runtime.getURL('relay.html');

function reply(id: string, data: object) {
  window.postMessage({ source: EXT_SOURCE, id, ...data }, window.location.origin);
}

window.addEventListener('message', async (e) => {
  if (e.source !== window || e.data?.source !== PAGE_SOURCE) return;
  // After an extension update the old copy of this script stays in the tab but is disconnected;
  // only the live copy (re-injected by the service worker) answers.
  if (!chrome.runtime?.id) return;
  const { id, request } = e.data as { id: string; request: Request };

  if (request.type === 'ping') {
    reply(id, { event: 'pong', version: __VERSION__, build: __BUILD__, platforms: PLATFORMS, relayUrl: RELAY_URL });
    return;
  }

  try {
    await chrome.runtime.sendMessage({ target: 'bg', type: 'ensureOffscreen' });
  } catch (err: any) {
    reply(id, { event: 'error', message: `Extension not ready: ${err?.message || err}` });
    return;
  }

  console.log('[ClipFlow content] →', request.type, request);
  const port = chrome.runtime.connect({ name: 'job' });
  port.onMessage.addListener((msg) => {
    reply(id, msg);
    // 'log', 'started', 'progress' keep the port open; these end the request.
    if (['done', 'error', 'info', 'streams', 'captions', 'ack'].includes(msg.event)) port.disconnect();
  });
  port.postMessage(request);
});

// Let the page know the extension is installed without waiting for a ping.
reply('announce', { event: 'pong', version: __VERSION__, build: __BUILD__, platforms: PLATFORMS, relayUrl: RELAY_URL });
