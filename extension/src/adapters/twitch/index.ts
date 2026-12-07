// Twitch is handled differently from the other platforms:
// - clips are plain MP4 files → direct download,
// - VODs and live streams are HLS playlists → the extension fetches only the segments in the requested
//   range (VODs) or records the live playlist until the user clicks stop, then ffmpeg.wasm remuxes to MP4.
// Sub-only VODs work because the playlist token is requested with the user's own Twitch login.
import type { FormatOption, MediaInfo } from '../../protocol';
import { pickFormat, type Adapter } from '../types';
import { clipInfo, hiddenDvrVariants, liveMeta, variants, vodMeta } from './gql';

type TwFormat = FormatOption & { url: string };

const RESERVED = new Set(['directory', 'videos', 'settings', 'downloads', 'search', 'p', 'subscriptions', 'inventory', 'wallet', 'drops', 'jobs', 'turbo', 'friends', 'messages']);
const DEFAULT_MAX_LIVE_SEC = 4 * 3600;

export type Target = { kind: 'clip'; slug: string } | { kind: 'vod'; id: string } | { kind: 'live'; login: string };

export function targetOf(url: URL): Target | null {
  const host = url.hostname.replace(/^(www|m)\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  if (host === 'clips.twitch.tv' && parts[0]) return { kind: 'clip', slug: parts[0] };
  if (host !== 'twitch.tv') return null;
  if (parts[0] === 'videos' && /^\d+$/.test(parts[1] || '')) return { kind: 'vod', id: parts[1] };
  if (parts[1] === 'clip' && parts[2]) return { kind: 'clip', slug: parts[2] };
  if (parts.length === 1 && !RESERVED.has(parts[0].toLowerCase())) return { kind: 'live', login: parts[0] };
  return null;
}

function hlsFormats(vs: Awaited<ReturnType<typeof variants>>): TwFormat[] {
  return vs.map((v) => ({
    id: v.name, label: v.name, height: v.height, url: v.url,
    hasVideo: v.name !== 'audio_only', hasAudio: true, ext: 'mp4',
  }));
}

export const twitch: Adapter = {
  platform: 'twitch',
  match: (u) => !!targetOf(u),

  async resolve(url): Promise<MediaInfo> {
    const t = targetOf(url)!;
    if (t.kind === 'clip') {
      const { meta, qualities } = await clipInfo(t.slug);
      return {
        platform: 'twitch', kind: 'clip', id: t.slug, url: url.toString(), title: meta.title, author: meta.broadcaster?.displayName,
        durationSec: meta.durationSeconds, thumbnail: meta.thumbnailURL,
        formats: qualities.map((q) => ({
          id: `${q.height}p${q.fps}`, label: `${q.height}p${q.fps > 30 ? q.fps : ''}`, height: q.height, url: q.url,
          hasVideo: true, hasAudio: true, ext: 'mp4',
        } as TwFormat)),
      };
    }
    if (t.kind === 'vod') {
      const [meta, vs] = await Promise.all([vodMeta(t.id), variants(t.id, true)]);
      return {
        platform: 'twitch', kind: 'vod', id: t.id, url: url.toString(), title: meta.title, author: meta.owner?.displayName,
        durationSec: meta.lengthSeconds, thumbnail: meta.previewThumbnailURL, formats: hlsFormats(vs),
      };
    }
    const meta = await liveMeta(t.login);
    const live = await variants(t.login, false);
    // DVR = the whole broadcast so far: public recording VOD if listed, else the hidden recording on the CDN.
    const dvr = (meta.dvrVodId ? await variants(meta.dvrVodId, true).catch(() => null) : null)
      ?? await hiddenDvrVariants(t.login, meta.stream.id, meta.stream.createdAt, live[0]?.height).catch(() => null);
    console.log(`[ClipFlow ext] Twitch live ${t.login}: ${dvr ? 'DVR (full broadcast so far)' : 'no DVR — live window only'}`);
    const elapsed = meta.stream.createdAt ? Math.max(0, (Date.now() - Date.parse(meta.stream.createdAt)) / 1000) : undefined;
    return {
      platform: 'twitch', kind: 'live', id: t.login, url: url.toString(), title: meta.stream.title || `${meta.displayName} live`,
      author: meta.displayName, thumbnail: meta.stream.previewImageURL, isLive: true,
      // Preview + ranged downloads use the DVR playlist when there is one (whole stream so far, no ads).
      formats: hlsFormats(dvr ?? live),
      durationSec: dvr ? elapsed : undefined,
      liveFormats: hlsFormats(live),
    } as MediaInfo;
  },

  plan(info, options) {
    const f = pickFormat(info, options.formatId, options.maxHeight) as TwFormat;
    console.log(`[ClipFlow ext] Twitch ${info.kind}: ${f.label}`);
    if (info.kind === 'clip') {
      return { formatLabel: f.label, inputs: [{ url: f.url }], needsFfmpeg: false, durationSec: info.durationSec };
    }
    const liveFormats = (info as any).liveFormats as TwFormat[] | undefined;
    const hasDvr = info.kind === 'live' && liveFormats && liveFormats[0]?.url !== f.url;
    const ranged = options.startSec !== undefined || options.endSec !== undefined;
    // Live + a time range + DVR → cut it from the recording VOD like any VOD (any moment since the stream began).
    if (info.kind === 'vod' || (hasDvr && ranged)) {
      return { formatLabel: f.label, inputs: [{ url: f.url, referer: 'https://www.twitch.tv/' }], needsFfmpeg: true, hls: true, live: false, durationSec: info.durationSec };
    }
    // Otherwise record the live playlist from now on.
    const lf = liveFormats?.find((x) => x.height === f.height) ?? liveFormats?.[0] ?? f;
    return {
      formatLabel: lf.label, inputs: [{ url: lf.url, referer: 'https://www.twitch.tv/' }], needsFfmpeg: true, hls: true, live: true,
      durationSec: options.maxLiveSec ?? DEFAULT_MAX_LIVE_SEC,
    };
  },
};
