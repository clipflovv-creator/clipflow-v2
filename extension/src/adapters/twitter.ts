// Twitter / X videos. FixTweet API first, Twitter's public syndication endpoint as fallback.
import type { FormatOption, MediaInfo } from '../protocol';
import { fetchJson } from '../lib/net';
import { pickFormat, type Adapter } from './types';

type Fmt = FormatOption & { url: string; bitrate: number };

export function tweetIdOf(url: URL): string | null {
  return url.pathname.match(/\/status(?:es)?\/(\d+)/)?.[1] ?? null;
}

function heightFromUrl(u: string): number | undefined {
  const m = u.match(/\/(\d+)x(\d+)\//);
  return m ? parseInt(m[2], 10) : undefined;
}

function toFormats(variants: Array<{ url: string; bitrate?: number; height?: number }>): Fmt[] {
  return variants
    .filter((v) => v.url && !v.url.includes('.m3u8'))
    .map((v) => ({ ...v, height: v.height ?? heightFromUrl(v.url), bitrate: v.bitrate ?? 0 }))
    .sort((a, b) => (b.height || 0) - (a.height || 0) || b.bitrate - a.bitrate)
    .map((v, i) => ({
      id: `tw-${i}`, label: v.height ? `${v.height}p` : `${Math.round(v.bitrate / 1000)}k`, height: v.height,
      hasVideo: true, hasAudio: true, ext: 'mp4', url: v.url, bitrate: v.bitrate,
    }));
}

async function viaFxTwitter(id: string): Promise<Omit<MediaInfo, 'url'> | null> {
  const data = await fetchJson(`https://api.fxtwitter.com/status/${id}`);
  const tweet = data?.tweet;
  const vid = tweet?.media?.videos?.[0];
  if (!vid) return null;
  const variants = vid.formats || vid.variants || [{ url: vid.url, height: vid.height }];
  return {
    platform: 'twitter', kind: 'post', id, title: tweet.text?.split('\n')[0]?.slice(0, 100) || `Tweet ${id}`,
    author: tweet.author?.screen_name, durationSec: vid.duration, thumbnail: vid.thumbnail_url,
    formats: toFormats(variants.map((v: any) => ({ url: v.url, bitrate: v.bitrate, height: v.height }))),
  };
}

async function viaSyndication(id: string): Promise<Omit<MediaInfo, 'url'> | null> {
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  const data = await fetchJson(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${token}`);
  const media = data?.mediaDetails?.find((m: any) => m.video_info);
  if (!media) return null;
  return {
    platform: 'twitter', kind: 'post', id, title: data.text?.split('\n')[0]?.slice(0, 100) || `Tweet ${id}`,
    author: data.user?.screen_name, durationSec: media.video_info.duration_millis / 1000, thumbnail: media.media_url_https,
    formats: toFormats(media.video_info.variants.filter((v: any) => v.content_type === 'video/mp4')),
  };
}

export const twitter: Adapter = {
  platform: 'twitter',
  match: (u) => /(^|\.)(twitter|x)\.com$/.test(u.hostname) && !!tweetIdOf(u),

  async resolve(url) {
    const id = tweetIdOf(url)!;
    const r = (await viaFxTwitter(id).catch(() => null)) || (await viaSyndication(id).catch(() => null));
    if (!r?.formats.length) throw new Error('No video found in this post');
    return { ...r, url: url.toString() };
  },

  plan(info, options) {
    const f = pickFormat(info, options.formatId, options.maxHeight) as Fmt;
    return { formatLabel: f.label, inputs: [{ url: f.url, referer: 'https://x.com/' }], needsFfmpeg: false, durationSec: info.durationSec };
  },
};
