// Comprehensive verification across ALL 5 supported platforms (YouTube, YouTube Shorts,
// Facebook, Instagram, Twitter/X, Twitch) and ALL download options (MP4, MP3, Subtitles: SRT/VTT/TXT),
// plus explicit verification that multi-dub YouTube videos select original/default audio instead of Urdu/Bangla dubs.
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { test, expect, waitForFile } from './fixtures';

const FFMPEG = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../backend/node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'
);

const YT_MULTI_DUB_URL = 'https://www.youtube.com/watch?v=0e3GPea1Tyg'; // 24 dubs incl. Bangla & Hindi
const YT_USER_URL = 'https://youtu.be/iah-z0uYtOs';                     // 7 dubs, English original + ASR
const YT_SHORT_URL = 'https://youtube.com/shorts/izoIR--GUvg';          // 21 auto-dubs, 1080x1920 vertical
const FB_VIDEO_URL = 'https://www.facebook.com/cnn/videos/10155529876156509/';
const FB_REEL_URL = 'https://www.facebook.com/reel/1491046195556859';
const IG_REEL_URL = 'https://www.instagram.com/reels/Cop84x6u7CP/';     // public reel with audio
const X_VIDEO_URL = 'https://x.com/Adamk0_o/status/2112573567443374460';
const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

async function twitchGql(query: string) {
  const res = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: { 'Client-ID': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  return (await res.json()).data;
}

async function twitchTargets() {
  const d = await twitchGql('query { streams(first: 8) { edges { node { broadcaster { login } } } } }');
  const logins: string[] = (d?.streams?.edges ?? []).map((e: any) => e.node.broadcaster.login);
  let clipUrl: string | null = null;
  let vodUrl: string | null = null;
  for (const login of logins) {
    const u = await twitchGql(`query { user(login: "${login}") { clips(first: 1, criteria: { period: ALL_TIME }) { edges { node { slug } } } videos(first: 1, type: ARCHIVE) { edges { node { id } } } } }`);
    const slug = u?.user?.clips?.edges?.[0]?.node?.slug;
    const vod = u?.user?.videos?.edges?.[0]?.node?.id;
    if (!clipUrl && slug) clipUrl = `https://clips.twitch.tv/${slug}`;
    if (!vodUrl && vod) vodUrl = `https://www.twitch.tv/videos/${vod}`;
    if (clipUrl && vodUrl) break;
  }
  return { clip: clipUrl, vod: vodUrl };
}

function probe(file: string) {
  const out = spawnSync(FFMPEG, ['-hide_banner', '-i', file], { encoding: 'utf8' }).stderr;
  const m = out.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const res = out.match(/Video:.*?\b(\d{3,4}x\d{3,4})\b/)?.[1];
  return {
    raw: out,
    duration: m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0,
    resolution: res,
    hasVideo: /Stream #.*Video:/.test(out),
    hasAudio: /Stream #.*Audio:/.test(out),
    isMp3: /Audio: mp3/.test(out),
  };
}

function cleanDir(dir: string) {
  for (const f of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, f), { force: true });
  }
}

test.describe('All Platforms × MP4 / MP3 / Subtitles + Original Audio Proof', () => {
  test('1. YouTube multi-dub (0e3GPea1Tyg, 24 dubs): picks original en-US audio for MP4, MP3 & SRT/VTT/TXT', async ({ page, downloadDir, logs }) => {
    const extLogs: string[] = [];
    page.on('console', (m) => {
      const txt = m.text();
      if (txt.includes('[ClipFlow ext]')) extLogs.push(txt);
    });

    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(YT_MULTI_DUB_URL)}&start=15&end=18`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    // 1a. MP4 3s clip
    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp4File = await waitForFile(downloadDir);
    const mp4Info = probe(path.join(downloadDir, mp4File.name));
    console.log('[YT Multi-Dub MP4]', mp4File, { dur: mp4Info.duration, res: mp4Info.resolution, hasVideo: mp4Info.hasVideo, hasAudio: mp4Info.hasAudio });
    expect(mp4Info.hasVideo).toBe(true);
    expect(mp4Info.hasAudio).toBe(true);
    expect(mp4Info.duration).toBeGreaterThan(2.3);
    expect(mp4Info.duration).toBeLessThan(4.2);

    const formatLine = extLogs.find((l) => l.includes('Audio track:')) || '';
    console.log('[YT Multi-Dub Audio Track]', formatLine);
    expect(formatLine).toContain('en-US');
    expect(formatLine.toLowerCase()).toContain('original');
    expect(formatLine).not.toMatch(/:\s*(?:ur|bn|hi|fr|de)\b/);

    // 1b. MP3 3s clip
    cleanDir(downloadDir);
    await page.getByRole('button', { name: 'MP3 Audio' }).click();
    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp3File = await waitForFile(downloadDir);
    const mp3Info = probe(path.join(downloadDir, mp3File.name));
    console.log('[YT Multi-Dub MP3]', mp3File, { dur: mp3Info.duration, isMp3: mp3Info.isMp3 });
    expect(mp3Info.isMp3).toBe(true);
    expect(mp3Info.duration).toBeGreaterThan(2.3);
    expect(mp3Info.duration).toBeLessThan(4.2);

    // 1c. Subtitles: SRT, VTT, TXT (default English 'en')
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(YT_USER_URL)}&start=0&end=20`);
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Subtitles' }).click();
    await expect(page.locator('select').first()).toHaveValue('en');

    for (const fmt of ['srt', 'vtt', 'txt'] as const) {
      await page.getByRole('button', { name: new RegExp(`^${fmt}$`, 'i') }).click();
      const dlPromise = page.waitForEvent('download', { timeout: 90_000 });
      await dlBtn.click();
      const text = fs.readFileSync((await (await dlPromise).path())!, 'utf8');
      console.log(`[YT ${fmt.toUpperCase()} head]`, text.slice(0, 120).replace(/\n/g, ' | '));
      if (fmt === 'srt') {
        expect(text.trim().startsWith('1')).toBe(true);
        expect(text).toContain('-->');
      } else if (fmt === 'vtt') {
        expect(text.trim().startsWith('WEBVTT')).toBe(true);
        expect(text).toContain('-->');
      } else {
        expect(text).not.toContain('-->');
        expect(text.trim().length).toBeGreaterThan(10);
      }
    }

    await expect.poll(() => logs.filter((l) => l.status === 'completed').length, { timeout: 10_000 }).toBeGreaterThanOrEqual(5);
  });

  test('2. YouTube Short (izoIR--GUvg, 21 dubs): 1080x1920 MP4 + MP3 with original en-US audio', async ({ page, downloadDir }) => {
    const extLogs: string[] = [];
    page.on('console', (m) => {
      const txt = m.text();
      if (txt.includes('[ClipFlow ext]')) extLogs.push(txt);
    });

    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(YT_SHORT_URL)}&start=2&end=5`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp4 = await waitForFile(downloadDir);
    const mp4Info = probe(path.join(downloadDir, mp4.name));
    console.log('[YT Short MP4]', mp4, { dur: mp4Info.duration, res: mp4Info.resolution, hasAudio: mp4Info.hasAudio });
    expect(mp4Info.hasVideo).toBe(true);
    expect(mp4Info.hasAudio).toBe(true);
    expect(mp4Info.resolution).toBe('1080x1920');

    const formatLine = extLogs.find((l) => l.includes('Audio track:')) || '';
    console.log('[YT Short Audio Track]', formatLine);
    expect(formatLine).toContain('en-US');
    expect(formatLine.toLowerCase()).toContain('original');

    cleanDir(downloadDir);
    await page.getByRole('button', { name: 'MP3 Audio' }).click();
    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp3 = await waitForFile(downloadDir);
    const mp3Info = probe(path.join(downloadDir, mp3.name));
    console.log('[YT Short MP3]', mp3, { dur: mp3Info.duration, isMp3: mp3Info.isMp3 });
    expect(mp3Info.isMp3).toBe(true);
    expect(mp3Info.duration).toBeGreaterThan(2.3);
    expect(mp3Info.duration).toBeLessThan(4.2);
  });

  test('3. Facebook (video + reel): preview + 3s MP4 + 3s MP3 + captions check', async ({ page, downloadDir }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(FB_VIDEO_URL)}&start=5&end=8`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp4 = await waitForFile(downloadDir);
    const mp4Info = probe(path.join(downloadDir, mp4.name));
    console.log('[FB MP4]', mp4, { dur: mp4Info.duration, hasVideo: mp4Info.hasVideo, hasAudio: mp4Info.hasAudio });
    expect(mp4Info.hasVideo).toBe(true);
    expect(mp4Info.hasAudio).toBe(true);
    expect(mp4Info.duration).toBeGreaterThan(2.3);
    expect(mp4Info.duration).toBeLessThan(4.2);

    // Captions check on Facebook video (either downloads SRT or surfaces clean "no captions" status before the 4s toast clears)
    await page.getByRole('button', { name: 'Subtitles' }).click();
    const dlPromise = page.waitForEvent('download', { timeout: 20_000 }).then((d) => ({ kind: 'dl' as const, d })).catch(() => null);
    const errPromise = page.getByText(/This video has no captions|No captions in the selected range/i)
      .waitFor({ state: 'visible', timeout: 20_000 })
      .then(() => ({ kind: 'no-captions' as const }))
      .catch(() => null);
    await dlBtn.click();
    const capOutcome = await Promise.race([dlPromise, errPromise]);
    expect(capOutcome, 'expected either Facebook captions download or clean no-captions notice').not.toBeNull();
    if (capOutcome?.kind === 'dl') {
      const srt = fs.readFileSync((await capOutcome.d.path())!, 'utf8');
      console.log('[FB SRT]', srt.slice(0, 120));
      expect(srt).toContain('-->');
    } else {
      console.log('[FB Captions] clean no-captions notice displayed');
    }

    cleanDir(downloadDir);
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(FB_REEL_URL)}&start=1&end=4`);
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });
    await page.getByRole('button', { name: 'MP3 Audio' }).click();
    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp3 = await waitForFile(downloadDir);
    const mp3Info = probe(path.join(downloadDir, mp3.name));
    console.log('[FB Reel MP3]', mp3, { dur: mp3Info.duration, isMp3: mp3Info.isMp3 });
    expect(mp3Info.isMp3).toBe(true);
    expect(mp3Info.duration).toBeGreaterThan(2.3);
    expect(mp3Info.duration).toBeLessThan(4.2);
  });

  test('4. Instagram (Reel Cop84x6u7CP): 3s MP4 + 3s MP3 + clean Subtitles message', async ({ page, downloadDir }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(IG_REEL_URL)}&start=1&end=4`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp4 = await waitForFile(downloadDir);
    const mp4Info = probe(path.join(downloadDir, mp4.name));
    console.log('[IG MP4]', mp4, { dur: mp4Info.duration, hasVideo: mp4Info.hasVideo, hasAudio: mp4Info.hasAudio });
    expect(mp4Info.hasVideo).toBe(true);
    expect(mp4Info.hasAudio).toBe(true);
    expect(mp4Info.duration).toBeGreaterThan(2.2);
    expect(mp4Info.duration).toBeLessThan(4.5);

    cleanDir(downloadDir);
    await page.getByRole('button', { name: 'MP3 Audio' }).click();
    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp3 = await waitForFile(downloadDir);
    const mp3Info = probe(path.join(downloadDir, mp3.name));
    console.log('[IG MP3]', mp3, { dur: mp3Info.duration, isMp3: mp3Info.isMp3 });
    expect(mp3Info.isMp3).toBe(true);
    expect(mp3Info.duration).toBeGreaterThan(2.2);
    expect(mp3Info.duration).toBeLessThan(4.5);

    await page.getByRole('button', { name: 'Subtitles' }).click();
    await dlBtn.click();
    await expect(page.getByText(/Captions are available for YouTube and Facebook videos/i)).toBeVisible({ timeout: 20_000 });
  });

  test('5. Twitter / X: 3s MP4 + 3s MP3', async ({ page, downloadDir }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(X_VIDEO_URL)}&start=1&end=4`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp4 = await waitForFile(downloadDir);
    const mp4Info = probe(path.join(downloadDir, mp4.name));
    console.log('[X MP4]', mp4, { dur: mp4Info.duration, hasVideo: mp4Info.hasVideo, hasAudio: mp4Info.hasAudio });
    expect(mp4Info.hasVideo).toBe(true);
    expect(mp4Info.hasAudio).toBe(true);
    expect(mp4Info.duration).toBeGreaterThan(2.2);
    expect(mp4Info.duration).toBeLessThan(4.5);

    cleanDir(downloadDir);
    await page.getByRole('button', { name: 'MP3 Audio' }).click();
    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const mp3 = await waitForFile(downloadDir);
    const mp3Info = probe(path.join(downloadDir, mp3.name));
    console.log('[X MP3]', mp3, { dur: mp3Info.duration, isMp3: mp3Info.isMp3 });
    expect(mp3Info.isMp3).toBe(true);
    expect(mp3Info.duration).toBeGreaterThan(2.2);
    expect(mp3Info.duration).toBeLessThan(4.5);
  });

  test('6. Twitch (Clip MP4 + MP3, and VOD trimmed MP4)', async ({ page, downloadDir }) => {
    const { clip, vod } = await twitchTargets();
    test.skip(!clip && !vod, 'No public Twitch clip/VOD available');

    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    if (clip) {
      await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(clip)}&start=1&end=4`);
      await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

      await dlBtn.click();
      await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
      const mp4 = await waitForFile(downloadDir);
      const mp4Info = probe(path.join(downloadDir, mp4.name));
      console.log('[Twitch Clip MP4]', mp4, { dur: mp4Info.duration, hasVideo: mp4Info.hasVideo, hasAudio: mp4Info.hasAudio });
      expect(mp4Info.hasVideo).toBe(true);
      expect(mp4Info.hasAudio).toBe(true);

      cleanDir(downloadDir);
      await page.getByRole('button', { name: 'MP3 Audio' }).click();
      await dlBtn.click();
      await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
      const mp3 = await waitForFile(downloadDir);
      const mp3Info = probe(path.join(downloadDir, mp3.name));
      console.log('[Twitch Clip MP3]', mp3, { dur: mp3Info.duration, isMp3: mp3Info.isMp3 });
      expect(mp3Info.isMp3).toBe(true);
    }

    if (vod) {
      cleanDir(downloadDir);
      await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(vod)}&start=30&end=35`);
      await expect(dlBtn).toBeEnabled({ timeout: 60_000 });
      // Select lowest quality to keep VOD test fast
      await page.getByRole('button', { name: '360p' }).click().catch(() => {});
      await dlBtn.click();
      await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 180_000 });
      const vodMp4 = await waitForFile(downloadDir);
      const vodInfo = probe(path.join(downloadDir, vodMp4.name));
      console.log('[Twitch VOD MP4]', vodMp4, { dur: vodInfo.duration, hasVideo: vodInfo.hasVideo, hasAudio: vodInfo.hasAudio });
      expect(vodInfo.hasVideo).toBe(true);
      expect(vodInfo.hasAudio).toBe(true);
    }
  });
});
