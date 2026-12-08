// Facebook videos, reels, Watch links, posts and fb.watch short links.
// Resolves directly from the user's own browser session & IP by parsing Facebook's
// embedded Relay/Comet data-sjs payloads (both progressive HD/SD MP4 and 1080p DASH fMP4).
import type { CaptionCue, CaptionTrack, FormatOption, MediaInfo, MediaKind, RawStream } from '../protocol';
import { fetchRetry } from '../lib/net';
import { pickFormat, type Adapter, type StreamInput } from './types';

export interface FacebookTarget {
  kind: MediaKind;
  id?: string;
}

const RESERVED_ROOTS = new Set([
  'login', 'recover', 'reg', 'signup', 'help', 'privacy', 'policies', 'terms', 'about',
  'settings', 'notifications', 'messages', 'marketplace', 'bookmarks', 'friends',
  'gaming', 'memories', 'saved', 'onthisday', 'ads', 'business', 'developers',
  'dialog', 'sharer', 'sharer.php', 'l.php', 'flx', 'ajax', 'api',
]);

/** Recognizes Facebook video / reel / Watch / post / share / fb.watch URLs and extracts any ID in the URL. */
export function facebookTargetOf(url: URL): FacebookTarget | null {
  const host = url.hostname.toLowerCase();
  if (host === 'fb.watch') {
    const slug = url.pathname.replace(/^\/+|\/+$/g, '').split('/')[0];
    return slug ? { kind: 'video', id: slug } : null;
  }
  if (!/(^|\.)facebook\.com$/.test(host)) return null;

  const p = url.pathname;
  const segments = p.split('/').filter(Boolean);

  // Embedded player wrapper: /plugins/video.php?href=...
  if (/^\/plugins\/video\.php$/i.test(p)) {
    const href = url.searchParams.get('href');
    if (!href) return null;
    try {
      return facebookTargetOf(new URL(href));
    } catch {
      return null;
    }
  }

  // Reels: /reel/<id> or /reels/<id>
  const reelMatch = p.match(/^\/reels?\/([A-Za-z0-9_-]+)/i);
  if (reelMatch) return { kind: 'reel', id: reelMatch[1] };

  // Share links: /share/r/<code>, /share/v/<code>, /share/<code>
  const shareMatch = p.match(/^\/share\/(?:(r|v)\/)?([A-Za-z0-9_-]+)/i);
  if (shareMatch) {
    return { kind: shareMatch[1]?.toLowerCase() === 'r' ? 'reel' : 'video', id: shareMatch[2] };
  }

  // Watch & legacy PHP video endpoints: /watch/?v=<id>, /watch/live/?v=<id>, /video.php?v=<id>, /video/embed?video_id=<id>
  if (/^\/(?:watch(?:\/live)?|video(?:\/video)?\.php|video\/embed|photo\.php)\/?$/i.test(p)) {
    const vid = url.searchParams.get('v') || url.searchParams.get('video_id');
    if (vid) return { kind: /\/live\b/i.test(p) ? 'live' : 'video', id: vid };
    return null;
  }

  // Story / Permalink PHP: /permalink.php?story_fbid=... or /story.php?story_fbid=...
  if (/^\/(?:permalink|story)\.php$/i.test(p)) {
    const fbid = url.searchParams.get('story_fbid') || url.searchParams.get('v');
    return fbid ? { kind: 'post', id: fbid } : null;
  }

  // /<page-or-user>/videos/(?:<slug>/)?<id>
  const videoMatch = p.match(/^\/[^/]+\/videos\/(?:[^/]+\/)?(\d+|pfbid[A-Za-z0-9]+)/i);
  if (videoMatch && !RESERVED_ROOTS.has(segments[0].toLowerCase())) {
    return { kind: 'video', id: videoMatch[1] };
  }

  // /<page-or-user>/posts/<id>
  const postMatch = p.match(/^\/[^/]+\/posts\/(\d+|pfbid[A-Za-z0-9]+)/i);
  if (postMatch && !RESERVED_ROOTS.has(segments[0].toLowerCase())) {
    return { kind: 'post', id: postMatch[1] };
  }

  // /groups/<group>/(permalink|posts)/(?:<hash>/)?<id>
  const groupMatch = p.match(/^\/groups\/[^/]+\/(?:permalink|posts)\/(?:[\da-f]+\/)?(\d+|pfbid[A-Za-z0-9]+)/i);
  if (groupMatch) return { kind: 'post', id: groupMatch[1] };

  // /events/<id> or /watchparty/<id>
  const eventMatch = p.match(/^\/(?:events|watchparty)\/(?:[^/]+\/)?(\d+)/i);
  if (eventMatch) return { kind: 'video', id: eventMatch[1] };

  return null;
}

interface DashTrack {
  id: string;
  url: string;
  mime: string;
  codecs: string;
  bandwidth: number;
  width?: number;
  height?: number;
  fps?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  language?: string;
  isDefaultAudio?: boolean;
  isDubbed?: boolean;
  audioScore?: number;
  layout?: { initEnd: number; indexStart: number; indexEnd: number };
}

interface CandidateMedia {
  id?: string;
  progressiveHd?: string;
  progressiveSd?: string;
  dashXml?: string;
  durationSec?: number;
  title?: string;
  description?: string;
  author?: string;
  thumbnail?: string;
  isLive?: boolean;
  audioMuted?: boolean;
  captions: CaptionTrack[];
}

type FbFormat = FormatOption & {
  progressiveUrl?: string;
  video?: DashTrack;
  audio?: DashTrack;
};

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'");
}

function decodeHtmlEntities(s: string): string {
  return decodeXmlEntities(s).replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
    try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return _; }
  }).replace(/&#(\d+);/g, (_, dec) => {
    try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return _; }
  });
}

/** Parses Facebook's MPD XML string into video and audio fMP4 DASH representations (with sidx layout). */
export function parseFacebookDashXml(rawXml: string): { videos: DashTrack[]; audios: DashTrack[]; durationSec?: number } {
  let xml = rawXml.trim();
  if (!xml.startsWith('<') && xml.includes('%3C')) {
    try { xml = decodeURIComponent(xml.replace(/\+/g, ' ')); } catch {}
  }

  let durationSec: number | undefined;
  const durAttr = xml.match(/mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?([\d.]+)S"/i);
  if (durAttr) {
    durationSec = (Number(durAttr[1] || 0) * 3600) + (Number(durAttr[2] || 0) * 60) + Number(durAttr[3] || 0);
  }

  const videos: DashTrack[] = [];
  const audios: DashTrack[] = [];

  let audioSetOrder = 0;

  for (const adaptMatch of xml.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi)) {
    const adaptAttrs = adaptMatch[1];
    const adaptBody = adaptMatch[2];
    const adaptContentType = adaptAttrs.match(/\bcontentType="([^"]+)"/i)?.[1]?.toLowerCase();
    const adaptMime = adaptAttrs.match(/\bmimeType="([^"]+)"/i)?.[1];
    const adaptLang = adaptAttrs.match(/\blang="([^"]+)"/i)?.[1];
    const adaptFpsRaw = adaptAttrs.match(/\bframeRate="(\d+)(?:\/(\d+))?"/i);
    const adaptFps = adaptFpsRaw ? Math.round(Number(adaptFpsRaw[1]) / Number(adaptFpsRaw[2] || 1)) : undefined;
    const isAudioAdapt = adaptContentType === 'audio' || (adaptMime?.startsWith('audio/') ?? false);
    const currentAudioOrder = isAudioAdapt ? audioSetOrder++ : -1;

    for (const repMatch of adaptBody.matchAll(/<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi)) {
      const attrs = repMatch[1];
      const body = repMatch[2];
      const baseUrlRaw = body.match(/<BaseURL>([^<]+)<\/BaseURL>/i)?.[1];
      if (!baseUrlRaw) continue;
      const url = decodeXmlEntities(baseUrlRaw.trim());
      if (!url.startsWith('http')) continue;

      const attr = (name: string) => attrs.match(new RegExp(`\\b${name}="([^"]+)"`, 'i'))?.[1];
      const id = attr('id') || `rep-${videos.length + audios.length}`;
      const mimeType = attr('mimeType') || adaptMime || 'video/mp4';
      const codecs = attr('codecs') || '';
      const bandwidth = Number(attr('bandwidth') || 0);
      const width = attr('width') ? Number(attr('width')) : undefined;
      const height = attr('height') ? Number(attr('height')) : (() => {
        const ql = attr('FBQualityLabel')?.match(/(\d+)p/i);
        return ql ? Number(ql[1]) : undefined;
      })();

      const idxMatch = body.match(/\bindexRange="(\d+)-(\d+)"/i);
      const initMatch = body.match(/<Initialization\b[^>]*\brange="(\d+)-(\d+)"/i);
      const layout = idxMatch && initMatch && Number(initMatch[1]) === 0
        ? { initEnd: Number(initMatch[2]), indexStart: Number(idxMatch[1]), indexEnd: Number(idxMatch[2]) }
        : undefined;

      const isAudio = adaptContentType === 'audio' || mimeType.startsWith('audio/') || (!width && !height && /mp4a|opus/i.test(codecs));
      let language: string | undefined;
      let isDefaultAudio: boolean | undefined;
      let isDubbed: boolean | undefined;
      let audioScore: number | undefined;
      if (isAudio) {
        language = attr('lang') || adaptLang;
        const roleValues = [
          ...[...adaptBody.matchAll(/<Role\b[^>]*\bvalue="([^"]+)"/gi)].map((m) => m[1]),
          ...[...body.matchAll(/<Role\b[^>]*\bvalue="([^"]+)"/gi)].map((m) => m[1]),
        ];
        const encTag = attr('FBEncodingTag') || '';
        const dub = roleValues.some((r) => /^(?:dub|alternate|supplementary|commentary)$/i.test(r))
          || /\bdub(?:bed)?\b/i.test(encTag)
          || /\bdub(?:bed)?\b/i.test(adaptAttrs);
        const def = !dub && (
          roleValues.some((r) => /^main$/i.test(r))
          || /\bFBIsDefaultTrack="true"/i.test(adaptAttrs)
          || /\bFBIsDefaultTrack="true"/i.test(attrs)
          || /\boriginal\b/i.test(encTag)
        );
        const order = currentAudioOrder >= 0 ? currentAudioOrder : audioSetOrder++;
        isDubbed = dub || undefined;
        isDefaultAudio = def || undefined;
        audioScore = (dub ? -1000 : 0) + (def ? 500 : 0) + (order === 0 ? 100 : 0);
      }
      const track: DashTrack = {
        id,
        url,
        mime: codecs ? `${mimeType}; codecs="${codecs}"` : mimeType,
        codecs,
        bandwidth,
        width,
        height,
        fps: adaptFps,
        hasVideo: !isAudio,
        hasAudio: isAudio,
        language,
        isDefaultAudio,
        isDubbed,
        audioScore,
        layout,
      };
      if (isAudio) audios.push(track);
      else videos.push(track);
    }
  }

  return { videos, audios, durationSec };
}

function toDesktopFacebookUrl(raw: URL): URL {
  if (/^\/plugins\/video\.php$/i.test(raw.pathname)) {
    const href = raw.searchParams.get('href');
    if (href) {
      try { return toDesktopFacebookUrl(new URL(href)); } catch {}
    }
  }
  const copy = new URL(raw.toString());
  if (/(^|\.)facebook\.com$/i.test(copy.hostname)) {
    copy.hostname = 'www.facebook.com';
  }
  return copy;
}

const NAV_HEADERS: Record<string, string> = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function fetchFacebookHtml(targetUrl: URL): Promise<{ html: string; finalUrl: string }> {
  const desktop = toDesktopFacebookUrl(targetUrl);
  let res = await fetchRetry(desktop.toString(), {
    credentials: 'include',
    headers: NAV_HEADERS,
  });

  // Handle Facebook's anti-bot cookie challenge (/ __rd_verify...) if triggered.
  if (res.status === 403) {
    const errText = await res.text();
    const challenge = errText.match(/fetch\s*\(\s*["'](\/__rd_verify[^"']+)["']/)?.[1];
    if (challenge) {
      const challengeUrl = new URL(challenge, desktop.origin).toString();
      await fetchRetry(challengeUrl, { method: 'POST', credentials: 'include', body: '' }).catch(() => null);
      res = await fetchRetry(desktop.toString(), { credentials: 'include', headers: NAV_HEADERS });
    } else {
      throw new Error('Facebook blocked access to this page (HTTP 403). Log in to facebook.com in this browser and try again.');
    }
  }

  // If fb.watch or a share link redirected to m.facebook.com, re-fetch on www.facebook.com for full Relay data.
  if (res.url) {
    try {
      const landed = new URL(res.url);
      if (/(^|\.)facebook\.com$/i.test(landed.hostname) && landed.hostname !== 'www.facebook.com') {
        landed.hostname = 'www.facebook.com';
        res = await fetchRetry(landed.toString(), { credentials: 'include', headers: NAV_HEADERS });
      }
    } catch {}
  }

  if (!res.ok) {
    throw new Error(`Facebook returned HTTP ${res.status}. Make sure the video is public or log in to Facebook in this browser.`);
  }
  return { html: await res.text(), finalUrl: res.url || desktop.toString() };
}

/** Walks all ScheduledServerJS / data-sjs JSON payloads in the page and collects media + metadata. */
export function extractFromFacebookHtml(html: string, preferredId?: string): CandidateMedia | null {
  const blocks: any[] = [];
  for (const m of html.matchAll(/<script\b[^>]*>(\{[\s\S]*?\})<\/script>/gi)) {
    const body = m[1];
    if (!body.includes('playable_duration') && !body.includes('browser_native_') && !body.includes('playable_url')
      && !body.includes('progressive_url') && !body.includes('dash_manifest') && !body.includes('savable_description')
      && !body.includes('preferred_thumbnail') && !body.includes('video_owner') && !body.includes('"Video"')) {
      continue;
    }
    try {
      blocks.push(JSON.parse(body));
    } catch {}
  }

  const byId = new Map<string, CandidateMedia>();
  const ensure = (id: string): CandidateMedia => {
    let c = byId.get(id);
    if (!c) {
      c = { id, captions: [] };
      byId.set(id, c);
    }
    return c;
  };
  const globalMeta: CandidateMedia = { captions: [] };

  const mergeInto = (dst: CandidateMedia, o: any) => {
    // Progressive URLs (legacy & modern videoDeliveryResponseResult)
    const hd = o.browser_native_hd_url || o.playable_url_quality_hd || o.hd_src_no_ratelimit || o.hd_src || o.video_hd_url;
    const sd = o.browser_native_sd_url || o.playable_url || o.sd_src_no_ratelimit || o.sd_src || o.video_sd_url;
    if (typeof hd === 'string' && hd.startsWith('http') && !dst.progressiveHd) dst.progressiveHd = hd;
    if (typeof sd === 'string' && sd.startsWith('http') && !dst.progressiveSd) dst.progressiveSd = sd;

    if (Array.isArray(o.progressive_urls)) {
      for (const p of o.progressive_urls) {
        const u = p?.progressive_url;
        if (typeof u !== 'string' || !u.startsWith('http')) continue;
        const q = String(p?.metadata?.quality || '').toUpperCase();
        if (q === 'HD' && !dst.progressiveHd) dst.progressiveHd = u;
        else if (!dst.progressiveSd) dst.progressiveSd = u;
      }
    }

    // DASH manifest XML
    const xml = o.dash_manifest_xml_string || o.manifest_xml || o.dash_manifest;
    if (typeof xml === 'string' && xml.includes('<Representation') && !dst.dashXml) dst.dashXml = xml;
    if (Array.isArray(o.dash_manifests)) {
      for (const dm of o.dash_manifests) {
        if (typeof dm?.manifest_xml === 'string' && dm.manifest_xml.includes('<Representation') && !dst.dashXml) {
          dst.dashXml = dm.manifest_xml;
        }
      }
    }

    // Duration & Live flags
    if (typeof o.playable_duration_in_ms === 'number' && o.playable_duration_in_ms > 0 && !dst.durationSec) {
      dst.durationSec = o.playable_duration_in_ms / 1000;
    } else if (typeof o.length_in_second === 'number' && o.length_in_second > 0 && !dst.durationSec) {
      dst.durationSec = o.length_in_second;
    }
    if (o.is_live_streaming === true || o.is_video_broadcast === true) dst.isLive = true;
    if (typeof o.audio_availability === 'string' && /MUTED|UNAVAILABLE/i.test(o.audio_availability)) {
      dst.audioMuted = true;
    }

    // Metadata (title, description, author, thumbnail)
    if (typeof o.name === 'string' && o.name.trim() && (o.__typename === 'Video' || o.playable_duration_in_ms) && !dst.title) {
      dst.title = o.name.trim();
    }
    if (typeof o.title?.text === 'string' && o.title.text.trim() && !dst.title) {
      dst.title = o.title.text.trim();
    }
    if (typeof o.savable_description?.text === 'string' && o.savable_description.text.trim() && !dst.description) {
      dst.description = o.savable_description.text.trim();
    }
    if (typeof o.message?.text === 'string' && o.message.text.trim() && !globalMeta.description) {
      globalMeta.description = o.message.text.trim();
    }
    if (typeof o.video_owner?.name === 'string' && o.video_owner.name && !dst.author) {
      dst.author = o.video_owner.name;
    }
    if (typeof o.owner?.name === 'string' && o.owner.name && (o.__typename === 'Video' || o.playable_duration_in_ms || o.browser_native_hd_url || o.browser_native_sd_url) && !dst.author) {
      dst.author = o.owner.name;
    }
    if (Array.isArray(o.actors) && typeof o.actors[0]?.name === 'string' && !globalMeta.author) {
      globalMeta.author = o.actors[0].name;
    }
    const thumb = o.preferred_thumbnail?.image?.uri || o.thumbnailImage?.uri || o.video_preview_image_url;
    if (typeof thumb === 'string' && thumb.startsWith('http') && !dst.thumbnail) dst.thumbnail = thumb;

    // Captions
    if (Array.isArray(o.video_available_captions_locales)) {
      for (const c of o.video_available_captions_locales) {
        if (typeof c?.captions_url === 'string' && c.captions_url.startsWith('http')) {
          const lang = String(c.locale || c.localized_language || 'en').replace('_', '-');
          if (!dst.captions.some((x) => x.lang === lang)) {
            dst.captions.push({
              lang,
              name: c.localized_language || lang,
              auto: Boolean(c.localized_creation_method),
              url: c.captions_url,
            });
          }
        }
      }
    } else if (typeof o.captions_url === 'string' && o.captions_url.startsWith('http') && !dst.captions.length) {
      dst.captions.push({ lang: 'en', name: 'English', auto: false, url: o.captions_url });
    }
  };

  const walk = (node: any, activeVid?: string) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, activeVid);
      return;
    }
    const rawId = node.videoId ?? node.video_id ?? (
      (node.__typename === 'Video' || node.browser_native_hd_url || node.browser_native_sd_url
        || node.playable_url || node.playable_duration_in_ms || node.videoDeliveryResponseFragment
        || node.videoDeliveryLegacyFields) ? node.id : undefined
    );
    const vid = rawId !== undefined && rawId !== null ? String(rawId) : activeVid;
    const target = vid ? ensure(vid) : globalMeta;
    mergeInto(target, node);

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') walk(val, vid);
    }
  };

  walk(blocks);

  // Regex fallback directly on raw HTML in case JSON script framing changed
  if (![...byId.values(), globalMeta].some((c) => c.progressiveHd || c.progressiveSd || c.dashXml)) {
    const parseJsonStr = (raw?: string) => {
      if (!raw) return undefined;
      try { return JSON.parse(`"${raw}"`); } catch { return undefined; }
    };
    const hd = parseJsonStr(html.match(/"(?:browser_native_hd_url|playable_url_quality_hd)":"([^"]+)"/)?.[1]);
    const sd = parseJsonStr(html.match(/"(?:browser_native_sd_url|playable_url)":"([^"]+)"/)?.[1]);
    const xml = parseJsonStr(html.match(/"(?:dash_manifest_xml_string|manifest_xml|dash_manifest)":"([^"]+)"/)?.[1]);
    if (hd || sd || xml) {
      globalMeta.progressiveHd = hd;
      globalMeta.progressiveSd = sd;
      globalMeta.dashXml = xml;
    }
  }

  // Pick the candidate with real streams: prefer exact preferredId match, then first playable candidate.
  const playable = [...byId.values()].filter((c) => c.progressiveHd || c.progressiveSd || c.dashXml);
  const chosen = (preferredId ? playable.find((c) => c.id === preferredId) : undefined)
    ?? playable[0]
    ?? (globalMeta.progressiveHd || globalMeta.progressiveSd || globalMeta.dashXml ? globalMeta : null);

  if (!chosen) return null;

  // Fill in missing metadata from matching ID entry, global Relay fields, or HTML meta tags.
  const og = (prop: string) => {
    const m = html.match(new RegExp(`<meta[^>]+(?:property|name)="${prop}"[^>]+content="([^"]+)"`, 'i'))
      ?? html.match(new RegExp(`<meta[^>]+content="([^"]+)"[^>]+(?:property|name)="${prop}"`, 'i'));
    return m ? decodeHtmlEntities(m[1]).trim() : undefined;
  };
  const rawOgTitle = og('og:title')?.replace(/\s*\|\s*Facebook$/i, '').trim();
  const cleanOgTitle = rawOgTitle && !/^facebook$/i.test(rawOgTitle) ? rawOgTitle : undefined;

  return {
    ...chosen,
    id: chosen.id || preferredId,
    title: chosen.title || chosen.description?.split('\n')[0]?.slice(0, 110) || globalMeta.title || globalMeta.description?.split('\n')[0]?.slice(0, 110) || cleanOgTitle,
    author: chosen.author || globalMeta.author,
    thumbnail: chosen.thumbnail || globalMeta.thumbnail || og('og:image'),
    durationSec: chosen.durationSec || globalMeta.durationSec,
    captions: chosen.captions.length ? chosen.captions : globalMeta.captions,
  };
}

function fbTierHeight(w?: number, h?: number): number | undefined {
  if (w && h) return Math.min(w, h);
  return h;
}

function fbCodecRank(codecs: string): number {
  if (/av01|hev1|hvc1/i.test(codecs)) return -1;
  if (/avc1/i.test(codecs)) return 2;
  if (/vp0?9/i.test(codecs)) return 1;
  return 0;
}

function buildFormatsAndStreams(media: CandidateMedia): { formats: FbFormat[]; rawStreams: RawStream[]; durationSec?: number } {
  const dash = media.dashXml ? parseFacebookDashXml(media.dashXml) : { videos: [], audios: [], durationSec: undefined };
  const bestAudio = [...dash.audios].sort((a, b) => (b.audioScore ?? 0) - (a.audioScore ?? 0) || b.bandwidth - a.bandwidth)[0];

  const decodableVideos = dash.videos.filter((v) => fbCodecRank(v.codecs) >= 0);
  const usableVideos = decodableVideos.length ? decodableVideos : dash.videos;

  // Deduplicate DASH video representations by resolution tier (short edge on vertical Reels), preferring H.264 over VP9.
  const dashByHeight = new Map<number, DashTrack>();
  for (const v of usableVideos) {
    const tier = fbTierHeight(v.width, v.height);
    if (!tier) continue;
    const cur = dashByHeight.get(tier);
    const vr = fbCodecRank(v.codecs);
    const cr = cur ? fbCodecRank(cur.codecs) : -99;
    if (!cur || vr > cr || (vr === cr && v.bandwidth > cur.bandwidth)) {
      dashByHeight.set(tier, v);
    }
  }

  const formats: FbFormat[] = [];
  const rawStreams: RawStream[] = [];

  // 1. Progressive MP4 streams (single file with H.264 video + AAC audio — ideal for instant HTML5 <video> preview!)
  const maxDashHeight = dashByHeight.size ? Math.max(...dashByHeight.keys()) : 0;
  const hdHeight = dashByHeight.has(720) ? 720 : (maxDashHeight > 0 && maxDashHeight < 720 ? maxDashHeight : 720);
  const sdHeight = dashByHeight.has(360) ? 360 : 480;
  const progHasAudio = !media.audioMuted && (!media.dashXml || Boolean(bestAudio));

  if (media.progressiveHd) {
    rawStreams.push({
      url: media.progressiveHd,
      mime: progHasAudio ? 'video/mp4; codecs="avc1.64001F, mp4a.40.2"' : 'video/mp4; codecs="avc1.64001F"',
      height: hdHeight,
      bitrate: 2_200_000,
      hasVideo: true,
      hasAudio: progHasAudio,
    });
  }
  if (media.progressiveSd) {
    rawStreams.push({
      url: media.progressiveSd,
      mime: progHasAudio ? 'video/mp4; codecs="avc1.4D401E, mp4a.40.2"' : 'video/mp4; codecs="avc1.4D401E"',
      height: sdHeight,
      bitrate: 750_000,
      hasVideo: true,
      hasAudio: progHasAudio,
    });
  }

  // 2. Add DASH rawStreams so the editor sees 1080p+ resolutions and companion audio if needed.
  for (const v of [...dashByHeight.values()].sort((a, b) => (b.height || 0) - (a.height || 0))) {
    rawStreams.push({
      url: v.url,
      mime: v.mime,
      width: v.width,
      height: v.height,
      fps: v.fps,
      bitrate: v.bandwidth,
      hasVideo: true,
      hasAudio: false,
    });
  }
  if (bestAudio) {
    rawStreams.push({
      url: bestAudio.url,
      mime: bestAudio.mime,
      bitrate: bestAudio.bandwidth,
      hasVideo: false,
      hasAudio: true,
      language: bestAudio.language,
      isDefaultAudio: !bestAudio.isDubbed,
      isDubbed: bestAudio.isDubbed,
    });
  }

  // 3. Build unified downloadable formats sorted highest-resolution first.
  //    Where progressive HD/SD matches a height, prefer progressive (single file, H.264+AAC, zero mux needed for full download);
  //    for higher tiers (e.g. 1080p DASH) or intermediate tiers (540p DASH), pair DASH video + DASH audio.
  const heights = new Set<number>([...dashByHeight.keys()]);
  if (media.progressiveHd) heights.add(hdHeight);
  if (media.progressiveSd) heights.add(sdHeight);

  for (const h of [...heights].sort((a, b) => b - a)) {
    if (media.progressiveHd && h === hdHeight) {
      formats.push({
        id: `fb-hd-${h}`,
        label: `${h}p HD`,
        height: h,
        hasVideo: true,
        hasAudio: progHasAudio,
        ext: 'mp4',
        progressiveUrl: media.progressiveHd,
      });
      continue;
    }
    if (media.progressiveSd && h === sdHeight && (!dashByHeight.has(h) || !bestAudio)) {
      formats.push({
        id: `fb-sd-${h}`,
        label: `${h}p`,
        height: h,
        hasVideo: true,
        hasAudio: progHasAudio,
        ext: 'mp4',
        progressiveUrl: media.progressiveSd,
      });
      continue;
    }
    const dv = dashByHeight.get(h);
    if (dv && (bestAudio || (!media.progressiveHd && !media.progressiveSd))) {
      formats.push({
        id: `fb-dash-${h}`,
        label: `${h}p`,
        height: h,
        hasVideo: true,
        hasAudio: Boolean(bestAudio),
        ext: 'mp4',
        video: dv,
        audio: bestAudio,
      });
    } else if (media.progressiveSd && h === sdHeight) {
      formats.push({
        id: `fb-sd-${h}`,
        label: `${h}p`,
        height: h,
        hasVideo: true,
        hasAudio: progHasAudio,
        ext: 'mp4',
        progressiveUrl: media.progressiveSd,
      });
    }
  }

  if (bestAudio) {
    formats.push({
      id: 'audio',
      label: `Audio ${Math.max(48, Math.round(bestAudio.bandwidth / 1000))}k`,
      hasVideo: false,
      hasAudio: true,
      ext: 'm4a',
      audio: bestAudio,
    });
  }

  return { formats, rawStreams, durationSec: media.durationSec || dash.durationSec };
}

export const facebook: Adapter = {
  platform: 'facebook',
  match: (u) => !!facebookTargetOf(u),

  async resolve(url): Promise<MediaInfo> {
    const target = facebookTargetOf(url)!;
    const { html, finalUrl } = await fetchFacebookHtml(url);

    let resolvedTarget = target;
    try {
      const landedTarget = facebookTargetOf(new URL(finalUrl));
      if (landedTarget?.id) resolvedTarget = landedTarget;
    } catch {}

    const preferredId = resolvedTarget.id && /^\d+$/.test(resolvedTarget.id) ? resolvedTarget.id : undefined;
    const media = extractFromFacebookHtml(html, preferredId);
    if (!media) {
      if (html.includes('id="login_form"') || html.includes('>You must log in to continue')) {
        throw new Error('This Facebook video requires logging in. Log in to facebook.com in this browser and try again.');
      }
      throw new Error('Could not find a downloadable video on this Facebook link. Make sure the post contains a video and is accessible in your browser.');
    }
    if (media.isLive) {
      throw new Error('Facebook live streams can be clipped once the broadcast finishes.');
    }

    const { formats, rawStreams, durationSec } = buildFormatsAndStreams(media);
    if (!formats.length) {
      throw new Error('No playable video streams found for this Facebook post.');
    }

    const id = media.id || resolvedTarget.id || 'facebook-video';
    const kind: MediaKind = resolvedTarget.kind === 'reel' || /\/reels?\//i.test(finalUrl) ? 'reel' : resolvedTarget.kind;
    return {
      platform: 'facebook',
      kind,
      id,
      url: url.toString(),
      title: media.title || `Facebook ${kind === 'reel' ? 'Reel' : 'Video'} ${id}`,
      author: media.author,
      durationSec,
      thumbnail: media.thumbnail,
      formats,
      rawStreams,
      captionTracks: media.captions.length ? media.captions : undefined,
    };
  },

  plan(info, options) {
    const audioOnly = !!options.output && ['mp3', 'm4a', 'wav'].includes(options.output);
    const dedicatedAudio = audioOnly ? (info.formats.find((x) => x.id === 'audio') as FbFormat | undefined) : undefined;
    if (dedicatedAudio?.audio) {
      const a = dedicatedAudio.audio;
      return {
        formatLabel: dedicatedAudio.label,
        inputs: [{ url: a.url, kind: 'audio', mime: a.mime, layout: a.layout, referer: 'https://www.facebook.com/' }],
        needsFfmpeg: true,
        durationSec: info.durationSec,
      };
    }
    if (audioOnly && info.formats.every((x) => !x.hasAudio)) {
      throw new Error('This Facebook video has no audio track (silent or muted on Facebook).');
    }

    const f = pickFormat(info, options.formatId, options.maxHeight) as FbFormat;
    if (f.progressiveUrl) {
      return {
        formatLabel: f.label,
        inputs: [{ url: f.progressiveUrl, kind: 'av', mime: 'video/mp4', referer: 'https://www.facebook.com/' }],
        needsFfmpeg: false,
        durationSec: info.durationSec,
      };
    }

    const inputs: StreamInput[] = [];
    if (f.video) {
      inputs.push({ url: f.video.url, kind: 'video', mime: f.video.mime, layout: f.video.layout, referer: 'https://www.facebook.com/' });
    }
    if (f.audio) {
      inputs.push({ url: f.audio.url, kind: 'audio', mime: f.audio.mime, layout: f.audio.layout, referer: 'https://www.facebook.com/' });
    }
    return {
      formatLabel: f.label,
      inputs,
      needsFfmpeg: true,
      durationSec: info.durationSec,
    };
  },
};

/** Parses SRT or WebVTT caption files served by Facebook's captions_url into timed cues. */
export async function fetchFacebookCaptionCues(track: CaptionTrack): Promise<CaptionCue[]> {
  if (!track.url) throw new Error('Caption track has no URL');
  const res = await fetchRetry(track.url, { credentials: 'omit' });
  if (!res.ok) throw new Error(`Facebook captions request failed: HTTP ${res.status}`);
  const text = (await res.text()).replace(/\r\n/g, '\n');
  const parseStamp = (s: string): number => {
    const m = s.trim().match(/(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/);
    if (!m) return 0;
    return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
  };
  const cues: CaptionCue[] = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const arrowIdx = lines.findIndex((l) => l.includes('-->'));
    if (arrowIdx === -1) continue;
    const [a, b] = lines[arrowIdx].split('-->');
    const body = lines.slice(arrowIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (!body) continue;
    cues.push({ start: parseStamp(a), end: parseStamp(b.split(/\s+/)[0]), text: body });
  }
  return cues;
}
