// Editor preview check: opens the editor for each link and reports the <video> state (ready=4 means playing
// fine; err=4 means the browser couldn't load the source). Twitch live should show the full DVR duration.
import { test } from './fixtures';
for (const [name, url] of [['x', 'https://x.com/Adamk0_o/status/2112573567443374460?s=20'], ['twitch-live', 'https://www.twitch.tv/sasavot']]) {
  test(`preview ${name}`, async ({ page }) => {
    page.on('console', (m) => { const t = m.text(); if (/Twitch|twitch|DVR|error|Error/.test(t) && !/401|DevTools/.test(t)) console.log('   ', t.slice(0, 200)); });
    page.on('response', (r) => { if (/twimg|ttvnw|usher|cloudfront/.test(r.url())) console.log('    RESP', r.status(), r.request().resourceType(), r.url().slice(0, 80), 'referer=', r.request().headers()['referer']); });
    await page.goto(`http://localhost:5173/editor/studio?url=${encodeURIComponent(url)}`);
    await page.waitForTimeout(25000);
    const st = await page.evaluate(() => [...document.querySelectorAll('video')].map((v) => ({ src: (v.currentSrc || v.src).slice(0, 90), ready: v.readyState, err: v.error?.code, msg: v.error?.message, dur: v.duration })));
    console.log(`PREVIEW ${name}:`, JSON.stringify(st));
  });
}
