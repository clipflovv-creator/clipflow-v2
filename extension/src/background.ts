// Service worker: owns the offscreen document, header rules, cookies and chrome.downloads.
// All fetching and processing runs in the offscreen document (offscreen.ts).

const OFFSCREEN_URL = 'offscreen.html';

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  if (existing.length) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.BLOBS],
      justification: 'Download and mux video on the user device with ffmpeg.wasm',
    });
  } catch (err: any) {
    if (!String(err?.message).includes('single offscreen')) throw err;
  }
}

// CDNs check Referer/Origin; fetch() can't set them, so rewrite them for extension-originated requests (tabId -1).
const HEADER_RULES: Array<{ domains: string[]; origin: string }> = [
  { domains: ['instagram.com', 'cdninstagram.com', 'fbcdn.net'], origin: 'https://www.instagram.com' },
  { domains: ['twitch.tv', 'ttvnw.net', 'jtvnw.net', 'cloudfront.net'], origin: 'https://www.twitch.tv' },
  { domains: ['twimg.com'], origin: 'https://x.com' },
  ...(__BUILD__ === 'full' ? [{ domains: ['youtube.com', 'googlevideo.com'], origin: 'https://www.youtube.com' }] : []),
];

async function installHeaderRules() {
  // Three rules per platform: requests with no tab (offscreen), requests made by our relay iframe inside a
  // site tab, and the preview <video>/<img> on the ClipFlow site itself (CDNs like video.twimg.com answer 403
  // to a localhost / clipflow Referer).
  const siteHosts = __SITE_ORIGINS__.map((o) => new URL(o).hostname);
  const conditions = (domains: string[]): chrome.declarativeNetRequest.RuleCondition[] => [
    { requestDomains: domains, tabIds: [chrome.tabs.TAB_ID_NONE] },
    { requestDomains: domains, initiatorDomains: [chrome.runtime.id] },
    {
      requestDomains: domains, initiatorDomains: siteHosts,
      resourceTypes: [chrome.declarativeNetRequest.ResourceType.MEDIA, chrome.declarativeNetRequest.ResourceType.IMAGE],
    },
  ];
  const rules: chrome.declarativeNetRequest.Rule[] = HEADER_RULES.flatMap((r) => conditions(r.domains).map((condition) => ({ r, condition })))
    .map(({ r, condition }, i) => ({
    id: i + 1,
    priority: 1,
    action: {
      type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
      requestHeaders: [
        { header: 'referer', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: `${r.origin}/` },
        { header: 'origin', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: r.origin },
      ],
    },
    condition,
  }));
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id),
    addRules: rules,
  });

  // Facebook's Comet page router rejects fetch() GETs that carry Sec-Fetch-Mode: cors (HTTP 400).
  // Rewriting extension-originated GETs on facebook.com / fb.watch to document navigation headers
  // makes Facebook serve the full Relay data-sjs payload directly to offscreen fetch().
  try {
    const fbConds: chrome.declarativeNetRequest.RuleCondition[] = [
      { requestDomains: ['facebook.com', 'fb.watch'], tabIds: [chrome.tabs.TAB_ID_NONE], requestMethods: [chrome.declarativeNetRequest.RequestMethod.GET] },
      { requestDomains: ['facebook.com', 'fb.watch'], initiatorDomains: [chrome.runtime.id], requestMethods: [chrome.declarativeNetRequest.RequestMethod.GET] },
    ];
    const baseId = rules.length + 100;
    const fbRules: chrome.declarativeNetRequest.Rule[] = fbConds.map((condition, idx) => ({
      id: baseId + idx,
      priority: 2,
      action: {
        type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
        requestHeaders: [
          { header: 'sec-fetch-mode', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: 'navigate' },
          { header: 'sec-fetch-dest', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: 'document' },
          { header: 'sec-fetch-site', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: 'none' },
          { header: 'sec-fetch-user', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: '?1' },
          { header: 'upgrade-insecure-requests', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: '1' },
        ],
      },
      condition,
    }));
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: fbRules });
  } catch (err) {
    console.warn('[ClipFlow bg] Facebook navigation header rule skipped:', err);
  }
}

chrome.runtime.onInstalled.addListener(() => void installHeaderRules());
chrome.runtime.onStartup.addListener(() => void installHeaderRules());

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'bg') return;
  (async () => {
    switch (msg.type) {
      case 'ensureOffscreen':
        await installHeaderRules();
        await ensureOffscreen();
        return { ok: true };
      case 'getCookies': {
        const all = await chrome.cookies.getAll({ url: msg.url });
        return { header: all.map((c) => `${c.name}=${c.value}`).join('; ') };
      }
      case 'getCookie': {
        const c = await chrome.cookies.get({ url: msg.url, name: msg.name });
        return { value: c?.value ?? null };
      }
      case 'saveFile':
        console.log(`[ClipFlow bg] saving ${msg.filename}`);
        return saveAndWait(msg.url, msg.filename);
    }
  })().then(sendResponse, (err) => sendResponse({ error: String(err?.message || err) }));
  return true;
});

/** Saves via chrome.downloads and resolves only once the file is fully written (or fails). */
function saveAndWait(url: string, filename: string): Promise<{ downloadId?: number; error?: string }> {
  return new Promise((resolve) => {
    let downloadId: number | undefined;
    const early: chrome.downloads.DownloadDelta[] = []; // deltas that arrive before download() returns the id
    const finish = (r: { downloadId?: number; error?: string }) => {
      chrome.downloads.onChanged.removeListener(onChanged);
      // Free the offscreen blob now that Chrome is done with it.
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke', url }).catch(() => {});
      resolve(r);
    };
    const onChanged = (d: chrome.downloads.DownloadDelta) => {
      if (downloadId === undefined) { early.push(d); return; }
      if (d.id !== downloadId) return;
      if (d.state?.current === 'complete') { console.log(`[ClipFlow bg] saved #${downloadId}`); finish({ downloadId }); }
      else if (d.state?.current === 'interrupted') finish({ error: `Saving failed: ${d.error?.current || 'interrupted'}` });
    };
    chrome.downloads.onChanged.addListener(onChanged);
    // Chrome occasionally accepts a download() call but never creates the download (no item, no error).
    // If nothing has started after 15 s, retry once with a plain-ASCII name, then give up with a clear error.
    let settled = false;
    const attempt = (name: string, retry: boolean) => {
      const timer = setTimeout(() => {
        if (settled) return;
        console.warn(`[ClipFlow bg] download of "${name}" did not start in 15s${retry ? ', retrying' : ''}`);
        if (retry) attempt(asciiName(name), false);
        else { settled = true; finish({ error: 'Chrome did not start the download. Please click Download again.' }); }
      }, 15_000);
      chrome.downloads.download({ url, filename: name, saveAs: false, conflictAction: 'uniquify' }).then(
        (id) => {
          clearTimeout(timer);
          if (settled) { chrome.downloads.cancel(id).catch(() => {}); return; }   // a late duplicate of a retried call
          settled = true;
          downloadId = id;
          early.forEach(onChanged);
        },
        (err) => {
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          console.warn('[ClipFlow bg] chrome.downloads failed:', err?.message || err);
          finish({ error: `Saving failed: ${err?.message || err}` });
        },
      );
    };
    attempt(filename, true);
  });
}

/** "Iron Man, Mark 1-85 🔥.mp3" → "Iron Man, Mark 1-85.mp3" (fallback name for the retry). */
function asciiName(name: string): string {
  const dot = name.lastIndexOf('.');
  const base = (dot > 0 ? name.slice(0, dot) : name).replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim() || 'ClipFlow clip';
  return dot > 0 ? base + name.slice(dot) : base;
}

// After install / update, open ClipFlow tabs don't have the content script yet (Chrome only injects
// declared content scripts into pages loaded afterwards) — inject it so the site sees the extension
// immediately, without a page reload.
chrome.runtime.onInstalled.addListener(async () => {
  const matches = chrome.runtime.getManifest().content_scripts?.[0]?.matches ?? [];
  const tabs = await chrome.tabs.query({ url: matches });
  for (const tab of tabs) {
    if (!tab.id) continue;
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
      .then(() => console.log(`[ClipFlow bg] injected into open tab ${tab.url}`))
      .catch((err) => console.warn('[ClipFlow bg] inject failed:', tab.url, err?.message));
  }
});

// Debug: log every header-rewrite match (only available for unpacked extensions with
// declarativeNetRequestFeedback). If YouTube returns 403 and nothing is logged here, the
// Origin/Referer rewrite isn't being applied in this browser.
chrome.declarativeNetRequest.onRuleMatchedDebug?.addListener((info) => {
  console.log(`[ClipFlow bg] header rule ${info.rule.ruleId} applied → ${info.request.url.split('?')[0]}`);
});
chrome.declarativeNetRequest.getSessionRules().then((rules) => console.log(`[ClipFlow bg] ${rules.length} header rules active`));
