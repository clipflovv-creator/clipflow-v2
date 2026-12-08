// End-to-end verification in real Chromium with the built extension loaded:
// 1. https://youtu.be/iah-z0uYtOs -> 3s MP3, 3s MP4, and 20s default English subtitles
// 2. Live Facebook video & Reel -> editor preview + 3s MP4 clip + 3s MP3 clip
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { test, expect, waitForFile } from './fixtures';

const FFMPEG = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../backend/node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'
);

const YT_SHORT_URL = 'https://youtube.com/shorts/izoIR--GUvg';
const YT_TEST_URL = 'https://youtu.be/iah-z0uYtOs';
const FB_VIDEO_URL = 'https://www.facebook.com/cnn/videos/10155529876156509/';
const FB_REEL_URL = 'https://www.facebook.com/reel/1491046195556859';
const X_VIDEO_URL = 'https://x.com/Adamk0_o/status/2112573567443374460';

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

test.describe('YouTube Short https://youtube.com/shorts/izoIR--GUvg (vertical 9:16 regression)', () => {
  test('downloads full 0-20s Short at true 1080x1920 without AV1 ffmpeg error', async ({ page, downloadDir, logs }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(YT_SHORT_URL)}&start=0&end=20`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const saved = await waitForFile(downloadDir);
    const info = probe(path.join(downloadDir, saved.name));
    console.log('[YT Short Full 0-20s]', saved, { duration: info.duration, resolution: info.resolution, hasVideo: info.hasVideo, hasAudio: info.hasAudio });

    expect(info.hasVideo).toBe(true);
    expect(info.hasAudio).toBe(true);
    expect(info.resolution).toBe('1080x1920');
    expect(info.duration).toBeGreaterThan(18);
    expect(info.duration).toBeLessThan(21);

    await expect.poll(() => logs.find((l) => l.status === 'completed' && l.output === 'mp4'), { timeout: 10_000 }).toBeTruthy();
  });

  test('downloads trimmed 3s-7s Short with exact libx264 re-encode at 1080x1920', async ({ page, downloadDir, logs }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(YT_SHORT_URL)}&start=3&end=7`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const saved = await waitForFile(downloadDir);
    const info = probe(path.join(downloadDir, saved.name));
    console.log('[YT Short Trimmed 3-7s]', saved, { duration: info.duration, resolution: info.resolution, hasVideo: info.hasVideo, hasAudio: info.hasAudio });

    expect(info.hasVideo).toBe(true);
    expect(info.hasAudio).toBe(true);
    expect(info.resolution).toBe('1080x1920');
    expect(info.duration).toBeGreaterThan(3.4);
    expect(info.duration).toBeLessThan(4.8);

    await expect.poll(() => logs.find((l) => l.status === 'completed' && l.output === 'mp4'), { timeout: 10_000 }).toBeTruthy();
  });
});

test.describe('YouTube https://youtu.be/iah-z0uYtOs (3s MP4, 3s MP3, 20s default English subtitles)', () => {
  test('downloads 3s MP4 clip via the editor', async ({ page, downloadDir, logs }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(YT_TEST_URL)}&start=10&end=13`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const saved = await waitForFile(downloadDir);
    const info = probe(path.join(downloadDir, saved.name));
    console.log('[YT 3s MP4]', saved, { duration: info.duration, hasVideo: info.hasVideo, hasAudio: info.hasAudio });

    expect(info.hasVideo).toBe(true);
    expect(info.hasAudio).toBe(true);
    expect(info.duration).toBeGreaterThan(2.4);
    expect(info.duration).toBeLessThan(4.0);

    await expect.poll(() => logs.find((l) => l.status === 'completed' && l.output === 'mp4'), { timeout: 10_000 }).toBeTruthy();
    const log = logs.find((l) => l.status === 'completed' && l.output === 'mp4')!;
    expect(log).toMatchObject({ platform: 'youtube', action: 'video', output: 'mp4', clipSec: 3, __valid: true });
  });

  test('downloads 3s MP3 clip via the editor', async ({ page, downloadDir, logs }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(YT_TEST_URL)}&start=10&end=13`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await page.getByRole('button', { name: 'MP3 Audio' }).click();
    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const saved = await waitForFile(downloadDir);
    const info = probe(path.join(downloadDir, saved.name));
    console.log('[YT 3s MP3]', saved, { duration: info.duration, isMp3: info.isMp3 });

    expect(info.isMp3).toBe(true);
    expect(info.hasVideo).toBe(false);
    expect(info.duration).toBeGreaterThan(2.4);
    expect(info.duration).toBeLessThan(4.0);

    await expect.poll(() => logs.find((l) => l.status === 'completed' && l.output === 'mp3'), { timeout: 10_000 }).toBeTruthy();
    const log = logs.find((l) => l.status === 'completed' && l.output === 'mp3')!;
    expect(log).toMatchObject({ platform: 'youtube', action: 'audio', output: 'mp3', clipSec: 3, __valid: true });
  });

  test('downloads 20s English subtitles by default without changing language', async ({ page, logs }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(YT_TEST_URL)}&start=0&end=20`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await page.getByRole('button', { name: 'Subtitles' }).click();
    // Verify English ('en') is selected by default!
    const langSelect = page.locator('select').first();
    await expect(langSelect).toHaveValue('en');

    const dlPromise = page.waitForEvent('download', { timeout: 90_000 });
    await dlBtn.click();
    const download = await dlPromise;
    const text = fs.readFileSync((await download.path())!, 'utf8');
    console.log('[YT 20s Default English SRT]:\n' + text.slice(0, 300));

    expect(text).toContain('-->');
    expect(text.trim().startsWith('1')).toBe(true);
    expect(text.toLowerCase()).toContain('dad');

    await expect.poll(() => logs.find((l) => l.action === 'captions'), { timeout: 10_000 }).toBeTruthy();
    const log = logs.find((l) => l.action === 'captions')!;
    expect(log).toMatchObject({ platform: 'youtube', action: 'captions', captionLang: 'en', clipSec: 20, __valid: true });
  });
});

test.describe('Facebook clipping (video + reel, preview + 3s MP4 + 3s MP3)', () => {
  test('previews Facebook video in editor and downloads 3s MP4 clip', async ({ page, downloadDir, logs }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(FB_VIDEO_URL)}&start=5&end=8`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    // Verify HTML5 <video> preview actually loads stream metadata/frames in the editor
    const video = page.locator('video').first();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 45_000 }).toBeGreaterThanOrEqual(1);

    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const saved = await waitForFile(downloadDir);
    const info = probe(path.join(downloadDir, saved.name));
    console.log('[FB 3s MP4]', saved, { duration: info.duration, hasVideo: info.hasVideo, hasAudio: info.hasAudio });

    expect(info.hasVideo).toBe(true);
    expect(info.hasAudio).toBe(true);
    expect(info.duration).toBeGreaterThan(2.4);
    expect(info.duration).toBeLessThan(4.0);

    await expect.poll(() => logs.find((l) => l.status === 'completed' && l.output === 'mp4'), { timeout: 10_000 }).toBeTruthy();
    const log = logs.find((l) => l.status === 'completed' && l.output === 'mp4')!;
    expect(log).toMatchObject({ platform: 'facebook', action: 'video', output: 'mp4', clipSec: 3, __valid: true });
  });

  test('downloads 3s MP3 from Facebook Reel via the editor', async ({ page, downloadDir, logs }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(FB_REEL_URL)}&start=1&end=4`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await page.getByRole('button', { name: 'MP3 Audio' }).click();
    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const saved = await waitForFile(downloadDir);
    const info = probe(path.join(downloadDir, saved.name));
    console.log('[FB Reel 3s MP3]', saved, { duration: info.duration, isMp3: info.isMp3 });

    expect(info.isMp3).toBe(true);
    expect(info.duration).toBeGreaterThan(2.4);
    expect(info.duration).toBeLessThan(4.0);

    await expect.poll(() => logs.find((l) => l.status === 'completed' && l.output === 'mp3'), { timeout: 10_000 }).toBeTruthy();
    const log = logs.find((l) => l.status === 'completed' && l.output === 'mp3')!;
    expect(log).toMatchObject({ platform: 'facebook', kind: 'reel', action: 'audio', output: 'mp3', clipSec: 3, __valid: true });
  });

  test('X / Twitter regression: downloads 3s MP4 clip cleanly', async ({ page, downloadDir, logs }) => {
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(X_VIDEO_URL)}&start=1&end=4`);
    const dlBtn = page.getByRole('button', { name: /Download Clip/ }).first();
    await expect(dlBtn).toBeEnabled({ timeout: 60_000 });

    await dlBtn.click();
    await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
    const saved = await waitForFile(downloadDir);
    const info = probe(path.join(downloadDir, saved.name));
    console.log('[X 3s MP4]', saved, { duration: info.duration, hasVideo: info.hasVideo });

    expect(info.hasVideo).toBe(true);
    expect(info.duration).toBeGreaterThan(2.2);
    expect(info.duration).toBeLessThan(4.5);

    await expect.poll(() => logs.find((l) => l.status === 'completed' && l.output === 'mp4'), { timeout: 10_000 }).toBeTruthy();
  });
});
