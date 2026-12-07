import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { test, runDownload } from './fixtures';
const FF = 'C:/Users/saich/Desktop/yt down/backend/node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe';

function firstPts(file: string) {
  const v = spawnSync(FF, ['-hide_banner', '-i', file, '-map', '0:v:0', '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8' }).stderr.match(/pts_time:([\d.-]+)/)?.[1];
  const a = spawnSync(FF, ['-hide_banner', '-i', file, '-map', '0:a:0', '-af', 'ashowinfo', '-frames:a', '1', '-f', 'null', '-'], { encoding: 'utf8' }).stderr.match(/pts_time:([\d.-]+)/)?.[1];
  const dur = spawnSync(FF, ['-hide_banner', '-i', file], { encoding: 'utf8' }).stderr.match(/Duration: ([\d:.]+)/)?.[1];
  return `firstVideo=${v}s firstAudio=${a}s duration=${dur}`;
}

const CASES: Array<[string, string, any]> = [
  ['youtube 710-726', 'https://youtu.be/VQKMZ1rpziQ', { startSec: 710, endSec: 726, maxHeight: 1080 }],
  ['youtube kalyani 56-64', 'https://youtu.be/z5y8Clp_TdE', { startSec: 56.1, endSec: 64.5, maxHeight: 1080 }],
  ['x/twitter', 'https://x.com/Adamk0_o/status/2112573567443374460?s=20', {}],
  ['instagram reel', 'https://www.instagram.com/reel/Derx_1qTRp3/?srtk=NTc4MTIwNjQ2YQ==', {}],
  ['twitch clip', 'https://www.twitch.tv/anarabdullaev/clip/AttractiveNurturingCarrotChocolateRain-2CVPdtbZ4Q3OZCqG', {}],
  ['twitch vod 60-75', 'https://www.twitch.tv/videos/2905003529', { startSec: 60, endSec: 75, maxHeight: 480 }],
  ['twitch live 10s', 'https://www.twitch.tv/anarabdullaev', { maxLiveSec: 10, maxHeight: 480 }],
  ['twitch live DVR 3600-3610', 'https://www.twitch.tv/sasavot', { startSec: 3600, endSec: 3610, maxHeight: 480 }],
];

// Every supported link type end-to-end through the real extension. Prints file size + first video/audio
// timestamps (A/V sync check via native ffmpeg). Run: npx playwright test links --timeout 300000
for (const [name, url, opts] of CASES) {
  test(`@live ${name}`, async ({ page, downloadDir }) => {
    page.on('console', (m) => { if (m.text().includes('[ffmpeg]')) console.log('   ', m.text().slice(0, 250)); });
    const ev = await runDownload(page, url, opts).catch((e) => [{ event: 'error', message: String(e) }]);
    const logs = ev.filter((e: any) => e.event === 'log').map((e: any) => e.message);
    const last = ev.at(-1);
    let extra = '';
    if (last.event === 'done') {
      await new Promise((r) => setTimeout(r, 1500));
      const f = fs.readdirSync(downloadDir).map((n) => path.join(downloadDir, n))[0];
      if (f) extra = firstPts(f);
      if (f && process.env.KEEP_DIR) fs.copyFileSync(f, path.join(process.env.KEEP_DIR, `${name.replace(/[^a-z0-9]+/gi, '_')}.mp4`));
    }
    console.log(`CASE ${name}: ${last.event} ${last.message ?? `${(last.sizeBytes / 1048576).toFixed(1)}MB`} ${extra}`);
    if (last.event === 'error') console.log(`  logs: ${logs.slice(-3).join(' | ')}`);
  });
}
