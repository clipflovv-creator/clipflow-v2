// The real editor flow: open /editor/studio with a YouTube link and a 10s range, click "Download Clip",
// and get a file. Proves the bytes come from the user's IP via the extension (no Cloudflare / server relay),
// that only the requested range is fetched, and that the download is logged without a login.
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { test, expect, waitForFile } from './fixtures';

const FFMPEG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../backend/node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe');
const VIDEO = process.env.E2E_EDITOR_YOUTUBE_URL || 'https://youtu.be/VQKMZ1rpziQ';

/** Duration + stream kinds from `ffmpeg -i` output (test-only use of the native binary). */
function probe(file: string) {
  const out = spawnSync(FFMPEG, ['-hide_banner', '-i', file], { encoding: 'utf8' }).stderr;
  const m = out.match(/Duration: (\d+):(\d+):([\d.]+)/);
  return {
    duration: m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0,
    hasVideo: /Stream #.*Video:/.test(out),
    hasAudio: /Stream #.*Audio:/.test(out),
  };
}

test('@live editor: Download Clip saves a 10s YouTube clip via the extension', async ({ page, logs, downloadDir }) => {
  const relayed: string[] = [];
  let mediaBytesViaServer = 0;
  page.on('request', (req) => {
    const u = req.url();
    if (u.includes('workers.dev') || u.includes('/api/video/proxy-stream') || u.includes('/api/video/stream-range') || u.includes('/api/video/metadata')) {
      relayed.push(u);
    }
  });
  page.on('response', async (res) => {
    if (res.url().includes('/api/video/proxy-stream')) mediaBytesViaServer += Number(res.headers()['content-length'] || 0);
  });

  await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(VIDEO)}&start=30&end=40`);

  const button = page.getByRole('button', { name: /Download Clip/ }).first();
  await expect(button).toBeEnabled({ timeout: 60_000 });

  await button.click();
  // The extension saves through Chrome's downloads; the editor then shows "Saved <file> ...".
  await expect(page.getByText(/Saved .* to your Downloads folder/)).toBeVisible({ timeout: 150_000 });
  const saved = await waitForFile(downloadDir);
  const file = path.join(downloadDir, saved.name);

  const info = probe(file);
  expect(info.hasVideo).toBe(true);
  expect(info.hasAudio).toBe(true);
  expect(info.duration).toBeGreaterThan(9);
  expect(info.duration).toBeLessThan(11.5);

  // Every byte came through the extension, from this browser's IP.
  expect(relayed, `server/edge relay was used: ${relayed.join(', ')}`).toEqual([]);
  expect(mediaBytesViaServer).toBe(0);

  // Logged for analytics without any login.
  await expect.poll(() => logs.find((l) => l.status === 'completed'), { timeout: 10_000 }).toBeTruthy();
  const log = logs.find((l) => l.status === 'completed')!;
  expect(log).toMatchObject({ platform: 'youtube', kind: 'clip', __valid: true });
  expect(log.anonId).toBeTruthy();
});
