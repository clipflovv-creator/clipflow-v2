// Left-panel tools clicked like a user: thumbnail, current frame, subtitles, MP3 with a chosen bitrate.
// Checks the saved file and that each download is logged with valid analytics fields.
// Run: npx playwright test tools --timeout 300000
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import type { Page } from '@playwright/test';
import { test, expect, waitForFile } from './fixtures';

const FF = 'C:/Users/saich/Desktop/yt down/backend/node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe';
const YT = 'https://youtu.be/VQKMZ1rpziQ';               // user's test video
const YT_CAPTIONS = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';  // has English captions
const X = 'https://x.com/Adamk0_o/status/2112573567443374460';

/** ffmpeg -i stderr (no ffprobe shipped): duration / bitrate / streams. */
function probe(file: string): string {
  try { execFileSync(FF, ['-hide_banner', '-i', file], { stdio: 'pipe' }); return ''; }
  catch (e: any) { return String(e.stderr); }
}

async function openEditor(page: Page, url: string, start = 56, end = 64) {
  await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(url)}&start=${start}&end=${end}`);
  await page.getByRole('button', { name: 'Download Clip' }).first().waitFor({ timeout: 60_000 });
  // Let metadata (via the extension) finish so the export uses real streams.
  await page.waitForTimeout(4000);
}

const isPng = (buf: Buffer) => buf.subarray(1, 4).toString() === 'PNG';

test('thumbnail (YouTube) downloads a PNG', async ({ page, logs }) => {
  await openEditor(page, YT);
  const dl = page.waitForEvent('download');
  await page.getByTitle('Download HD Thumbnail').click();
  const file = await (await dl).path();
  const buf = fs.readFileSync(file!);
  console.log('thumbnail bytes', buf.length);
  expect(isPng(buf)).toBe(true);
  expect(buf.length).toBeGreaterThan(10_000);
  await expect.poll(() => logs.find((l) => l.action === 'thumbnail')).toBeTruthy();
  expect(logs.every((l) => l.__valid)).toBe(true);
});

test('thumbnail (X, CDN without CORS) downloads a PNG', async ({ page, logs }) => {
  await openEditor(page, X, 1, 5);
  const dl = page.waitForEvent('download', { timeout: 60_000 });
  await page.getByTitle('Download HD Thumbnail').click();
  const buf = fs.readFileSync((await (await dl).path())!);
  console.log('X thumbnail bytes', buf.length);
  expect(isPng(buf)).toBe(true);
  await expect.poll(() => logs.find((l) => l.action === 'thumbnail')).toBeTruthy();
});

test('current frame (YouTube, via extension) saves a PNG', async ({ page, downloadDir, logs }) => {
  await openEditor(page, YT);
  await page.getByTitle('Switch between Video Thumbnail and Current Frame').click();
  await page.getByRole('button', { name: 'Current Frame' }).last().click();
  await page.locator('button[title^="Download Frame at"]').click();
  const f = await waitForFile(downloadDir, 120_000);
  const buf = fs.readFileSync(path.join(downloadDir, f.name));
  console.log('frame', f, probe(path.join(downloadDir, f.name)).match(/Video: .*/)?.[0]);
  expect(isPng(buf)).toBe(true);
  await expect.poll(() => logs.find((l) => l.action === 'frame' && l.status === 'completed'), { timeout: 30_000 }).toBeTruthy();
  expect(logs.every((l) => l.__valid)).toBe(true);
});

test('subtitles (SRT) for the trimmed range', async ({ page, logs }) => {
  await openEditor(page, YT_CAPTIONS, 30, 60);
  await page.getByRole('button', { name: 'Subtitles' }).click();
  await page.getByRole('button', { name: /^srt$/i }).click();
  const dl = page.waitForEvent('download', { timeout: 90_000 });
  await page.getByRole('button', { name: 'Download Clip' }).first().click();
  const text = fs.readFileSync((await (await dl).path())!, 'utf8');
  console.log('srt head:\n' + text.slice(0, 200));
  expect(text).toContain('-->');
  expect(text.trim().startsWith('1')).toBe(true);
  await expect.poll(() => logs.find((l) => l.action === 'captions')).toBeTruthy();
  expect(logs.every((l) => l.__valid)).toBe(true);
});

test('MP3 at 128 kbps for the trimmed range', async ({ page, downloadDir, logs }) => {
  await openEditor(page, YT);
  await page.getByRole('button', { name: 'MP3 Audio' }).click();
  await page.getByRole('button', { name: '128 kbps' }).click();
  await page.getByRole('button', { name: 'Download Clip' }).first().click();
  const f = await waitForFile(downloadDir, 180_000);
  const info = probe(path.join(downloadDir, f.name));
  console.log('mp3', f, info.match(/Duration: [^,]+, start: [^,]+, bitrate: \d+ kb\/s/)?.[0], info.match(/Audio: .*/)?.[0]);
  expect(info).toMatch(/Audio: mp3/);
  expect(info).toMatch(/128 kb\/s/);
  const dur = Number(info.match(/Duration: (\d+):(\d+):([\d.]+)/)!.slice(1).reduce((a, v) => a * 60 + Number(v), 0));
  expect(Math.abs(dur - 8)).toBeLessThan(0.6);
  const done = await expect.poll(() => logs.find((l) => l.status === 'completed' && l.output === 'mp3'), { timeout: 30_000 }).toBeTruthy();
  void done;
  const log = logs.find((l) => l.status === 'completed' && l.output === 'mp3')!;
  console.log('mp3 log', JSON.stringify({ ...log, __issues: undefined }));
  expect(log).toMatchObject({ action: 'audio', audioBitrate: '128k', startSec: 56, endSec: 64, clipSec: 8, __valid: true });
});

test('trim time boxes keep exactly what is typed', async ({ page }) => {
  await openEditor(page, YT, 0, 20);
  const start = page.getByLabel('Trim Start Time');
  const end = page.getByLabel('Trim End Time');
  const type = async (box: typeof start, text: string) => { await box.click(); await box.fill(text); await box.press('Enter'); };

  // Each case: [box, typed, expected start, expected end]
  const cases: Array<[typeof start, string, string, string]> = [
    [start, '00:07', '00:07', '00:20'],
    [end, '00:08', '00:07', '00:08'],
    [start, '7', '00:07', '00:08'],
    [end, '0:09.25', '00:07', '00:09.25'],
    [start, '00:07.3', '00:07.3', '00:09.25'],
    [end, '01:07', '00:07.3', '01:07'],
    [start, '02:00', '02:00', '02:59.7'],       // start past end → end moves, clip length kept (59.7s)
    [end, '00:30', '00:00', '00:30'],            // end before start → start moves back (clamped at 0)
    [start, '00:61', '00:00', '00:30'],       // invalid (61 s) → ignored, nothing changes
    [start, '0:59.999', '00:59.999', '01:29.999'],
  ];
  for (const [box, text, s, e] of cases) {
    await type(box, text);
    await expect(start, `after typing ${text}`).toHaveValue(s);
    await expect(end, `after typing ${text}`).toHaveValue(e);
  }
});

test('loop toggle: on repeats the clip, off plays it once and stops at the end', async ({ page }) => {
  await openEditor(page, X, 1, 3);
  const video = page.locator('video').first();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
  const loopBtn = page.getByRole('button', { name: /Loop clip/ });
  const play = page.getByRole('button', { name: /^play$|^pause$/i }).first();

  const state = () => video.evaluate((v: HTMLVideoElement) => ({ paused: v.paused, t: Math.round(v.currentTime * 10) / 10 }));

  if ((await loopBtn.getAttribute('aria-pressed')) === 'false') await loopBtn.click();
  await play.click();
  const seen: number[] = [];
  // Sample until the clip has wrapped back at least once (slow networks buffer at the start of each loop).
  for (let i = 0; i < 40 && !seen.some((t, j) => j > 0 && t < seen[j - 1]); i++) { await page.waitForTimeout(500); seen.push((await state()).t); }
  const on = await state();
  console.log('loop on samples', seen.join(' '));
  expect(new Set(seen).size).toBeGreaterThanOrEqual(4);          // time keeps moving
  expect(seen.some((t, i) => i > 0 && t < seen[i - 1])).toBe(true); // and jumps back to the start (looped)
  expect(on.paused).toBe(false);                       // still playing: looped back
  expect(on.t).toBeGreaterThanOrEqual(1);
  expect(on.t).toBeLessThanOrEqual(3.2);

  await loopBtn.click();
  await expect(loopBtn).toHaveAttribute('aria-pressed', 'false');
  await page.waitForTimeout(4000);
  const off = await state();
  console.log('loop off after 4s', off);
  expect(off.paused).toBe(true);                        // played to the end once, then stopped
  expect(Math.abs(off.t - 3)).toBeLessThan(0.4);        // stopped at the clip end, not moved back

  // Play again → starts from the clip start and stops at the end once more.
  await play.click();
  await page.waitForTimeout(800);
  const again = await state();
  console.log('play again after 0.8s', again);
  expect(again.paused).toBe(false);
  expect(again.t).toBeLessThan(2.3);
  await page.waitForTimeout(3500);
  const end2 = await state();
  console.log('stopped again', end2);
  expect(end2.paused).toBe(true);
  expect(Math.abs(end2.t - 3)).toBeLessThan(0.4);

  // Change the end time to 2.5 → the preview must show the clip's last frame: the frame shown at the end
  // time is one whose timestamp is just before 2.5 (within one frame), the same frame the export ends on.
  await video.evaluate((v: any) => { v.__frame = new Promise((r) => v.requestVideoFrameCallback((_n: number, m: any) => r(m.mediaTime))); });
  const endBox = page.getByLabel('Trim End Time');
  await endBox.click(); await endBox.fill('00:02.5'); await endBox.press('Enter');
  const mediaTime = await video.evaluate((v: any) => Promise.race([v.__frame, new Promise((r) => setTimeout(() => r(-1), 5000))]));
  const shown = await state();
  console.log('end → 2.5: playhead', shown, 'frame timestamp', mediaTime);
  expect(shown.paused).toBe(true);
  expect(mediaTime).toBeLessThan(2.5);
  expect(mediaTime).toBeGreaterThan(2.5 - 0.05);          // within one frame (≤ 50 ms) of the end
  await expect(endBox).toHaveValue('00:02.5');

  // Play → restarts from the clip start (does not continue from the end), stops on the new end.
  await play.click();
  const after: number[] = [];
  for (let i = 0; i < 12; i++) { await page.waitForTimeout(100); after.push((await state()).t); }
  console.log('play after end change, samples', after.join(' '));
  expect(Math.min(...after)).toBeLessThan(1.4);             // went back to the clip start (1.0)
  await page.waitForTimeout(2500);
  const end3 = await state();
  console.log('stopped on new end', end3);
  expect(end3.paused).toBe(true);
  expect(Math.abs(end3.t - 2.5)).toBeLessThan(0.15);
});

test('YouTube, Once: stops at the end, next play restarts from the clip start (not stuck at the end)', async ({ page }) => {
  await openEditor(page, YT, 0, 6.5);
  const loopBtn = page.getByRole('button', { name: /Loop clip/ });
  if ((await loopBtn.getAttribute('aria-pressed')) === 'true') await loopBtn.click();
  const playBtn = page.locator('button[title="Play"], button[title="Pause"]').first();
  const clock = page.getByTitle('Click to edit current time');
  const read = async () => ({ playing: (await playBtn.getAttribute('title')) === 'Pause', time: (await clock.textContent())?.trim() });
  const secs = (t?: string) => { const [m, s] = (t ?? '0:0').split(':'); return Number(m) * 60 + Number(s); };

  for (let round = 1; round <= 3; round++) {
    await playBtn.click();
    // Playing from the clip start...
    await expect.poll(async () => (await read()).playing, { timeout: 15_000 }).toBe(true);
    await page.waitForTimeout(1500);
    const mid = await read();
    console.log(`round ${round}: 1.5s after play`, mid);
    expect(mid.playing).toBe(true);
    expect(secs(mid.time)).toBeLessThan(5);
    // ...then stops by itself on the clip end.
    await expect.poll(async () => (await read()).playing, { timeout: 20_000 }).toBe(false);
    const end = await read();
    console.log(`round ${round}: stopped`, end);
    expect(secs(end.time)).toBeGreaterThan(6.2);
  }
});
