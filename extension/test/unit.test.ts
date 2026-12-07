import { describe, expect, it } from 'vitest';
import { parseMaster, parseMedia } from '../src/lib/hls';
import { safeFilename, mapPool } from '../src/lib/net';
import { targetOf } from '../src/adapters/twitch';
import { mediaIdFromShortcode, shortcodeOf } from '../src/adapters/instagram';
import { tweetIdOf } from '../src/adapters/twitter';
import { facebookTargetOf, parseFacebookDashXml, extractFromFacebookHtml } from '../src/adapters/facebook';

const u = (s: string) => new URL(s);

describe('twitch URL detection', () => {
  it.each([
    ['https://clips.twitch.tv/FunnySlug-abc', { kind: 'clip', slug: 'FunnySlug-abc' }],
    ['https://www.twitch.tv/somechan/clip/FunnySlug-abc?filter=clips', { kind: 'clip', slug: 'FunnySlug-abc' }],
    ['https://www.twitch.tv/videos/2212345678', { kind: 'vod', id: '2212345678' }],
    ['https://m.twitch.tv/videos/2212345678?t=1h2m', { kind: 'vod', id: '2212345678' }],
    ['https://www.twitch.tv/somechan', { kind: 'live', login: 'somechan' }],
  ])('%s', (url, expected) => expect(targetOf(u(url))).toEqual(expected));

  it.each(['https://www.twitch.tv/directory', 'https://www.twitch.tv/somechan/videos', 'https://example.com/videos/1'])(
    'ignores %s', (url) => expect(targetOf(u(url))).toBeNull()
  );
});

describe('instagram', () => {
  it('extracts shortcodes from post/reel links', () => {
    expect(shortcodeOf(u('https://www.instagram.com/p/C1a2B3c4D5e/'))).toBe('C1a2B3c4D5e');
    expect(shortcodeOf(u('https://www.instagram.com/reel/C1a2B3c4D5e/?igsh=x'))).toBe('C1a2B3c4D5e');
    expect(shortcodeOf(u('https://www.instagram.com/someuser/'))).toBeNull();
  });
  it('decodes shortcode to media id', () => {
    // Known pair: shortcode "B" → 1, "BA" → 64
    expect(mediaIdFromShortcode('B')).toBe('1');
    expect(mediaIdFromShortcode('BA')).toBe('64');
  });
});

describe('twitter', () => {
  it('extracts tweet ids from x.com and twitter.com', () => {
    expect(tweetIdOf(u('https://x.com/user/status/1790000000000000000'))).toBe('1790000000000000000');
    expect(tweetIdOf(u('https://twitter.com/user/status/123/video/1'))).toBe('123');
    expect(tweetIdOf(u('https://x.com/user'))).toBeNull();
  });
});

describe('facebook', () => {
  it.each([
    ['https://www.facebook.com/reel/1195289147628387', { kind: 'reel', id: '1195289147628387' }],
    ['https://www.facebook.com/cnn/videos/10155529876156509/', { kind: 'video', id: '10155529876156509' }],
    ['https://www.facebook.com/watch/?v=647537299265662', { kind: 'video', id: '647537299265662' }],
    ['https://www.facebook.com/video.php?v=274175099429670', { kind: 'video', id: '274175099429670' }],
    ['https://www.facebook.com/share/r/1AbCdEf/', { kind: 'reel', id: '1AbCdEf' }],
    ['https://www.facebook.com/share/v/1XyZ987/', { kind: 'video', id: '1XyZ987' }],
    ['https://fb.watch/abc123XYZ/', { kind: 'video', id: 'abc123XYZ' }],
    ['https://www.facebook.com/attn/posts/pfbid0j1Czf2gGDVqeQ8KiMLFm3pWN8GxsQmeRrVhimWDzMuKQoR8r4b1knNsejELmUgyhl', { kind: 'post', id: 'pfbid0j1Czf2gGDVqeQ8KiMLFm3pWN8GxsQmeRrVhimWDzMuKQoR8r4b1knNsejELmUgyhl' }],
  ])('matches %s', (url, expected) => expect(facebookTargetOf(u(url))).toEqual(expected));

  it.each([
    'https://www.facebook.com/',
    'https://www.facebook.com/login',
    'https://www.facebook.com/marketplace',
    'https://www.facebook.com/somepage',
  ])('ignores non-video page %s', (url) => expect(facebookTargetOf(u(url))).toBeNull());

  it('parses DASH MPD XML video + audio tracks and sidx byte layout', () => {
    const xml = `<MPD mediaPresentationDuration="PT0H0M44.5S"><Period><AdaptationSet contentType="video" frameRate="30"><Representation id="1v" bandwidth="1800000" codecs="vp09.00" mimeType="video/mp4" width="1080" height="1080"><BaseURL>https://video.xx.fbcdn.net/v1080.mp4?a=1&amp;b=2</BaseURL><SegmentBase indexRange="799-938"><Initialization range="0-798"/></SegmentBase></Representation></AdaptationSet><AdaptationSet contentType="audio"><Representation id="1a" bandwidth="64000" codecs="mp4a.40.2" mimeType="audio/mp4"><BaseURL>https://video.xx.fbcdn.net/a.mp4</BaseURL><SegmentBase indexRange="894-1201"><Initialization range="0-893"/></SegmentBase></Representation></AdaptationSet></Period></MPD>`;
    const parsed = parseFacebookDashXml(xml);
    expect(parsed.durationSec).toBe(44.5);
    expect(parsed.videos).toHaveLength(1);
    expect(parsed.videos[0]).toMatchObject({ height: 1080, url: 'https://video.xx.fbcdn.net/v1080.mp4?a=1&b=2', layout: { initEnd: 798, indexStart: 799, indexEnd: 938 } });
    expect(parsed.audios[0]).toMatchObject({ hasAudio: true, hasVideo: false, layout: { initEnd: 893, indexStart: 894, indexEnd: 1201 } });
  });

  it('extracts the matching video id from data-sjs HTML', () => {
    const html = `<html><head><meta property="og:title" content="Test Video | Facebook"/></head><body>
      <script type="application/json" data-sjs>{"data":{"other":{"id":"111","browser_native_hd_url":"https://video.xx.fbcdn.net/wrong.mp4","playable_duration_in_ms":5000},"main":{"__typename":"Video","id":"222","name":"Right Clip","owner":{"name":"Creator"},"playable_duration_in_ms":12500,"browser_native_hd_url":"https://video.xx.fbcdn.net/right_hd.mp4"}}}</script>
    </body></html>`;
    const media = extractFromFacebookHtml(html, '222');
    expect(media).toMatchObject({
      id: '222',
      title: 'Right Clip',
      author: 'Creator',
      durationSec: 12.5,
      progressiveHd: 'https://video.xx.fbcdn.net/right_hd.mp4',
    });
  });
});

describe('hls parsing', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60 (source)"',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,VIDEO="chunked"',
    'https://cdn.example/chunked/index.m3u8',
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="480p30",NAME="480p"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=852x480,VIDEO="480p30"',
    '480p30/index.m3u8',
  ].join('\n');

  it('parses variants best-first and resolves relative URLs', () => {
    const v = parseMaster(master, 'https://cdn.example/master.m3u8');
    expect(v.map((x) => x.name)).toEqual(['1080p60 (source)', '480p']);
    expect(v[0].height).toBe(1080);
    expect(v[1].url).toBe('https://cdn.example/480p30/index.m3u8');
  });

  it('parses media playlist segments, sequence, titles and end marker', () => {
    const media = [
      '#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:100',
      '#EXTINF:2.000,live', 's100.ts',
      '#EXTINF:2.000,Amazon', 'ad.ts',
      '#EXTINF:1.500,live', 's101.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const pl = parseMedia(media, 'https://cdn.example/x/index.m3u8');
    expect(pl.ended).toBe(true);
    expect(pl.targetDuration).toBe(2);
    expect(pl.segments.map((s) => [s.seq, s.title, s.duration])).toEqual([[100, 'live', 2], [101, 'Amazon', 2], [102, 'live', 1.5]]);
    expect(pl.segments[0].url).toBe('https://cdn.example/x/s100.ts');
  });

  it('detects fMP4 init segment', () => {
    const pl = parseMedia('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\nseg.mp4', 'https://c.example/a/b.m3u8');
    expect(pl.initUrl).toBe('https://c.example/a/init.mp4');
  });
});

describe('net helpers', () => {
  it('sanitizes filenames', () => {
    expect(safeFilename('a/b:c*?"<>|  d', 'mp4')).toBe('a b c d.mp4');
    expect(safeFilename('   ', 'mp4')).toBe('video.mp4');
  });
  it('mapPool keeps order and limits concurrency', async () => {
    let active = 0;
    let peak = 0;
    const out = await mapPool([30, 10, 20, 5], 2, async (ms, i) => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, ms));
      active--;
      return i;
    });
    expect(out).toEqual([0, 1, 2, 3]);
    expect(peak).toBe(2);
  });
});

