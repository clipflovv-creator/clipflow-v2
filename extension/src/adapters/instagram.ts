// Instagram posts / reels. Uses the user's own Instagram session when logged in,
// with the public GraphQL endpoint as fallback.
import type { FormatOption, MediaInfo } from '../protocol';
import { fetchRetry } from '../lib/net';
import { pickFormat, type Adapter } from './types';

const IG_APP_ID = '936619743392459';
const SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function shortcodeOf(url: URL): string | null {
  return url.pathname.match(/\/(?:p|reels?|tv)\/([A-Za-z0-9_-]+)/)?.[1] ?? null;
}

export function mediaIdFromShortcode(code: string): string {
  let id = 0n;
  for (const ch of code.slice(0, 11)) id = id * 64n + BigInt(SHORTCODE_ALPHABET.indexOf(ch));
  return id.toString();
}

interface Candidate { url: string; width?: number; height?: number }

function fromApiItem(item: any): { candidates: Candidate[]; title: string; author?: string; duration?: number; thumb?: string; hasAudio: boolean } | null {
  const media = item.video_versions ? item : item.carousel_media?.find((m: any) => m.video_versions);
  if (!media?.video_versions?.length) return null;
  return {
    candidates: media.video_versions.map((v: any) => ({ url: v.url, width: v.width, height: v.height })),
    title: item.caption?.text?.split('\n')[0]?.slice(0, 100) || `Instagram ${item.code}`,
    author: item.user?.username,
    duration: media.video_duration,
    thumb: media.image_versions2?.candidates?.[0]?.url,
    hasAudio: media.has_audio !== false,
  };
}

async function viaApi(code: string) {
  const res = await fetchRetry(`https://www.instagram.com/api/v1/media/${mediaIdFromShortcode(code)}/info/`, {
    credentials: 'include',
    headers: { 'X-IG-App-ID': IG_APP_ID },
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.items?.[0] ? fromApiItem(data.items[0]) : null;
}

// Logged-out flow, ported from yt-dlp's Instagram extractor (yt_dlp/extractor/instagram.py):
// 1. load instagram.com → session cookies (csrftoken) + LSD token, 2. accessibility check,
// 3. GraphQL "PolarisLoggedOutDesktopWWWPostRootContentQuery" by media id.
// If Instagram changes this, update DOC_ID / ASBD_ID from yt-dlp's current source.
const DOC_ID = '27130156389949648';
const ASBD_ID = '359341';
const apiHeaders = { 'X-IG-App-ID': IG_APP_ID, 'X-ASBD-ID': ASBD_ID, 'X-IG-WWW-Claim': '0', Accept: '*/*' };

async function csrfCookie(): Promise<string | null> {
  const r = await chrome.runtime.sendMessage({ target: 'bg', type: 'getCookie', url: 'https://www.instagram.com', name: 'csrftoken' }).catch(() => null);
  return r?.value ?? null;
}

async function viaLoggedOutGraphql(code: string) {
  const mediaId = mediaIdFromShortcode(code);
  const home = await (await fetchRetry('https://www.instagram.com/', { credentials: 'include' })).text();
  const eqmc = home.match(/<script\b[^>]*\bid="__eqmc"[^>]*>([^<]+)</)?.[1];
  let lsd: string | undefined;
  try { lsd = eqmc ? JSON.parse(eqmc).l : undefined; } catch { /* fall through to the LSD regex */ }
  lsd ??= home.match(/\["LSD",\[\],\{"token":"([^"]+)"/)?.[1];
  if (!lsd) throw new Error('Instagram LSD token not found');

  const ruling = await fetchRetry(`https://www.instagram.com/api/v1/web/get_ruling_for_content/?content_type=MEDIA&target_id=${mediaId}`,
    { credentials: 'include', headers: apiHeaders }).then((r) => r.json()).catch(() => ({}));
  const csrf = ruling?.status === 'ok' ? await csrfCookie() : null;
  console.log(`[ClipFlow ext] Instagram logged-out flow: lsd=${!!lsd} ruling=${ruling?.status} csrf=${!!csrf}`);

  const body = new URLSearchParams({
    lsd,
    fb_api_caller_class: 'RelayModern',
    fb_api_req_friendly_name: 'PolarisLoggedOutDesktopWWWPostRootContentQuery',
    server_timestamps: 'true',
    variables: JSON.stringify({ media_id: mediaId }),
    doc_id: DOC_ID,
  });
  const res = await fetchRetry('https://www.instagram.com/api/graphql', {
    method: 'POST',
    credentials: 'include',
    headers: {
      ...apiHeaders,
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-FB-Friendly-Name': 'PolarisLoggedOutDesktopWWWPostRootContentQuery',
      'X-FB-LSD': lsd,
      'X-Requested-With': 'XMLHttpRequest',
      ...(csrf ? { 'X-CSRFToken': csrf } : {}),
    },
    body,
  });
  if (!res.ok) throw new Error(`Instagram GraphQL HTTP ${res.status}`);
  const data = await res.json().catch(() => null);
  const item = data?.data?.xig_polaris_media?.if_not_gated_logged_out;
  if (!item) {
    const why = [ruling?.title, ruling?.description].filter(Boolean).join(': ');
    throw new Error(why || 'Instagram returned no media for this post');
  }
  return fromApiItem(item);
}

export const instagram: Adapter = {
  platform: 'instagram',
  match: (u) => /(^|\.)instagram\.com$/.test(u.hostname) && !!shortcodeOf(u),

  async resolve(url): Promise<MediaInfo> {
    const code = shortcodeOf(url)!;
    // Logged-in API first (works for private posts you can see), then yt-dlp's logged-out flow.
    let lastErr = '';
    const r = (await viaApi(code).catch(() => null))
      || (await viaLoggedOutGraphql(code).catch((e) => { lastErr = e?.message || String(e); console.warn('[ClipFlow ext] Instagram logged-out flow failed:', lastErr); return null; }));
    if (!r) throw new Error(`Could not read this Instagram post (${lastErr || 'blocked'}). If it's private, log in to Instagram in this browser and retry.`);
    const seen = new Set<string>();
    const tierOf = (c: Candidate) => (c.width && c.height ? Math.min(c.width, c.height) : c.height);
    const formats: FormatOption[] = r.candidates
      .filter((c) => { const t = `${tierOf(c)}`; return !seen.has(t) && seen.add(t); })
      .sort((a, b) => (tierOf(b) || 0) - (tierOf(a) || 0))
      .map((c, i) => {
        const tier = tierOf(c);
        return {
          id: `ig-${i}`, label: tier ? `${tier}p` : 'original', height: tier,
          hasVideo: true, hasAudio: r.hasAudio, ext: 'mp4', url: c.url,
        } as FormatOption & { url: string };
      });
    return {
      platform: 'instagram', kind: url.pathname.includes('/reel') ? 'reel' : 'post', id: code, url: url.toString(),
      title: r.title, author: r.author, durationSec: r.duration, thumbnail: r.thumb, formats,
    };
  },

  plan(info, options) {
    const audioOnly = !!options.output && ['mp3', 'm4a', 'wav'].includes(options.output);
    if (audioOnly && info.formats.every((x) => !x.hasAudio)) {
      throw new Error('This Instagram video has no audio track.');
    }
    const f = pickFormat(info, options.formatId, options.maxHeight) as FormatOption & { url: string };
    return { formatLabel: f.label, inputs: [{ url: f.url, referer: 'https://www.instagram.com/' }], needsFfmpeg: false, durationSec: info.durationSec };
  },
};
