// Minimal HLS (m3u8) parsing for Twitch master and media playlists.

export interface Variant {
  url: string;
  name: string;         // "1080p60 (source)", "audio_only"
  height?: number;
  bandwidth?: number;
}

export interface Segment {
  url: string;
  duration: number;
  title: string;        // EXTINF title; Twitch live uses "live" for real content, other titles for ads
  seq: number;
}

export interface MediaPlaylist {
  segments: Segment[];
  initUrl?: string;     // fMP4 init segment (#EXT-X-MAP)
  targetDuration: number;
  ended: boolean;
}

function attrs(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

export function parseMaster(text: string, baseUrl: string): Variant[] {
  const lines = text.split(/\r?\n/);
  const names = new Map<string, string>();
  for (const l of lines) {
    if (!l.startsWith('#EXT-X-MEDIA:')) continue;
    const a = attrs(l);
    if (a['GROUP-ID']) names.set(a['GROUP-ID'], a['NAME'] || a['GROUP-ID']);
  }
  const variants: Variant[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const a = attrs(lines[i]);
    const uri = lines[i + 1]?.trim();
    if (!uri || uri.startsWith('#')) continue;
    const height = a['RESOLUTION'] ? parseInt(a['RESOLUTION'].split('x')[1], 10) : undefined;
    variants.push({
      url: new URL(uri, baseUrl).toString(),
      name: names.get(a['VIDEO']) || a['VIDEO'] || (height ? `${height}p` : 'audio_only'),
      height,
      bandwidth: a['BANDWIDTH'] ? parseInt(a['BANDWIDTH'], 10) : undefined,
    });
  }
  return variants.sort((x, y) => (y.bandwidth || 0) - (x.bandwidth || 0));
}

export function parseMedia(text: string, baseUrl: string): MediaPlaylist {
  const segments: Segment[] = [];
  let seq = 0;
  let initUrl: string | undefined;
  let targetDuration = 2;
  let dur = 0;
  let title = '';
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = parseInt(l.split(':')[1], 10);
    else if (l.startsWith('#EXT-X-TARGETDURATION:')) targetDuration = parseFloat(l.split(':')[1]);
    else if (l.startsWith('#EXT-X-MAP:')) initUrl = new URL(attrs(l)['URI'], baseUrl).toString();
    else if (l.startsWith('#EXTINF:')) {
      const [d, ...t] = l.slice(8).split(',');
      dur = parseFloat(d);
      title = t.join(',');
    } else if (l && !l.startsWith('#')) {
      segments.push({ url: new URL(l, baseUrl).toString(), duration: dur, title, seq: seq++ });
    }
  }
  return { segments, initUrl, targetDuration, ended: text.includes('#EXT-X-ENDLIST') };
}
