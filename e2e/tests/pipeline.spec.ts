// Full pipeline: frontend (bridge) → extension (content script → offscreen → adapters → ffmpeg.wasm
// → chrome.downloads) → backend log calls. Tests tagged @live hit the real platforms.
// Optional overrides: E2E_YOUTUBE_URL, E2E_TWITTER_URL, E2E_INSTAGRAM_URL, E2E_TWITCH_CLIP_URL, E2E_TWITCH_VOD_URL.
import { test, expect, runDownload, waitForFile } from './fixtures';

const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

async function twitchGql(query: string) {
  const res = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: { 'Client-ID': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  return (await res.json()).data;
}

/** A currently-live channel plus one of its clips and VODs, so tests don't depend on hardcoded URLs. */
async function twitchTargets() {
  const d = await twitchGql('query { streams(first: 5) { edges { node { broadcaster { login } } } } }');
  const logins: string[] = d.streams.edges.map((e: any) => e.node.broadcaster.login);
  for (const login of logins) {
    const u = await twitchGql(`query { user(login: "${login}") { clips(first: 1, criteria: { period: ALL_TIME }) { edges { node { slug } } } videos(first: 1, type: ARCHIVE) { edges { node { id } } } } }`);
    const slug = u?.user?.clips?.edges?.[0]?.node?.slug;
    const vod = u?.user?.videos?.edges?.[0]?.node?.id;
    if (slug && vod) return { live: `https://www.twitch.tv/${login}`, clip: `https://clips.twitch.tv/${slug}`, vod: `https://www.twitch.tv/videos/${vod}` };
  }
  return { live: `https://www.twitch.tv/${logins[0]}`, clip: null, vod: null };
}

/** The bridge logs asynchronously, so wait for the final status to reach the (mocked) backend. */
async function expectLogged(logs: any[], jobId: string, finalStatus: string) {
  await expect.poll(() => logs.filter((l) => l.jobId === jobId).map((l) => l.status), { timeout: 10_000 })
    .toEqual(['started', finalStatus]);
  for (const l of logs.filter((x) => x.jobId === jobId)) expect(l.__valid, JSON.stringify(l.__issues)).toBe(true);
}

test.describe('bridge ↔ extension', () => {
  test('detects the installed full build', async ({ page }) => {
    const status = await page.evaluate(() => (window as any).extensionBridge.detect());
    expect(status).toMatchObject({ build: 'full', platforms: ['youtube', 'instagram', 'twitter', 'twitch', 'facebook'] });
  });

  test('reports invalid and unsupported links', async ({ page }) => {
    const err = (url: string) => page.evaluate((u) => (window as any).extensionBridge.getInfo(u).then(() => 'ok', (e: Error) => e.message), url);
    expect(await err('not a url')).toBe('That is not a valid link');
    expect(await err('https://example.com/video/1')).toBe('This site is not supported yet');
  });

  test('a download that fails before starting is reported and not logged', async ({ page, logs }) => {
    const events = await runDownload(page, 'https://example.com/video/1');
    expect(events.at(-1)).toMatchObject({ event: 'error' });
    expect(logs).toHaveLength(0);
  });
});

test.describe('platforms @live', () => {
  test('YouTube: info + muxed download', async ({ page, logs, downloadDir }) => {
    const url = process.env.E2E_YOUTUBE_URL || 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
    const info = await page.evaluate((u) => (window as any).extensionBridge.getInfo(u), url);
    expect(info.formats.length).toBeGreaterThan(0);
    const smallest = [...info.formats].filter((f: any) => f.hasVideo).sort((a: any, b: any) => a.height - b.height)[0];

    const events = await runDownload(page, url, { formatId: smallest.id });
    const done = events.at(-1);
    expect(done, JSON.stringify(done)).toMatchObject({ event: 'done' });
    expect(events.some((e) => e.event === 'progress' && e.stage === 'muxing')).toBe(true);
    expect((await waitForFile(downloadDir)).size).toBe(done.sizeBytes);
    await expectLogged(logs, done.jobId, 'completed');
  });

  test('Twitch: clip download', async ({ page, logs, downloadDir }) => {
    const url = process.env.E2E_TWITCH_CLIP_URL || (await twitchTargets()).clip;
    test.skip(!url, 'no clip found');
    const events = await runDownload(page, url!);
    const done = events.at(-1);
    expect(done, JSON.stringify(done)).toMatchObject({ event: 'done' });
    expect((await waitForFile(downloadDir)).size).toBeGreaterThan(10_000);
    await expectLogged(logs, done.jobId, 'completed');
  });

  test('Twitch: VOD 20s range → HLS segments remuxed to mp4', async ({ page, logs, downloadDir }) => {
    const url = process.env.E2E_TWITCH_VOD_URL || (await twitchTargets()).vod;
    test.skip(!url, 'no VOD found');
    const info = await page.evaluate((u) => (window as any).extensionBridge.getInfo(u), url);
    const low = info.formats.filter((f: any) => f.hasVideo).at(-1);
    const events = await runDownload(page, url!, { formatId: low.id, startSec: 60, endSec: 80 });
    const done = events.at(-1);
    expect(done, JSON.stringify(done)).toMatchObject({ event: 'done' });
    expect(done.filename).toMatch(/\.mp4$/);
    expect(done.durationSec).toBeGreaterThanOrEqual(18);
    expect(done.durationSec).toBeLessThan(40);
    await waitForFile(downloadDir);
    await expectLogged(logs, done.jobId, 'completed');
  });

  test('Twitch: live recording stops on request and saves', async ({ page, logs, downloadDir }) => {
    const { live } = await twitchTargets();
    const info = await page.evaluate((u) => (window as any).extensionBridge.getInfo(u), live);
    expect(info.isLive).toBe(true);
    const low = info.formats.filter((f: any) => f.hasVideo).at(-1);
    const events = await runDownload(page, live, { formatId: low.id }, 50_000);
    expect(events.some((e) => e.event === 'progress' && e.stage === 'recording')).toBe(true);
    const done = events.at(-1);
    expect(done, JSON.stringify(done)).toMatchObject({ event: 'done' });
    expect(done.durationSec).toBeGreaterThan(0);
    await waitForFile(downloadDir);
    await expectLogged(logs, done.jobId, 'completed');
  });

  test('Twitch: cancel aborts and logs cancelled', async ({ page, logs }) => {
    const { live } = await twitchTargets();
    const events = await page.evaluate((u) => new Promise<any[]>((resolve) => {
      const b = (window as any).extensionBridge;
      const ev: any[] = [];
      b.download(u, {}, (e: any) => {
        ev.push(e);
        if (e.event === 'started') setTimeout(() => b.cancel(e.jobId), 4000);
        if (e.event === 'done' || e.event === 'error') resolve(ev);
      });
    }), live);
    const last = events.at(-1);
    expect(last).toMatchObject({ event: 'error', message: 'Cancelled' });
    await expectLogged(logs, last.jobId, 'cancelled');
  });

  test('Twitter/X: video download', async ({ page, logs, downloadDir }) => {
    const url = process.env.E2E_TWITTER_URL;
    test.skip(!url, 'set E2E_TWITTER_URL to a public tweet with a video');
    const events = await runDownload(page, url!);
    const done = events.at(-1);
    expect(done, JSON.stringify(done)).toMatchObject({ event: 'done' });
    await waitForFile(downloadDir);
    await expectLogged(logs, done.jobId, 'completed');
  });

  test('Instagram: reel download', async ({ page, logs, downloadDir }) => {
    const url = process.env.E2E_INSTAGRAM_URL;
    test.skip(!url, 'set E2E_INSTAGRAM_URL to a public reel');
    const events = await runDownload(page, url!);
    const done = events.at(-1);
    expect(done, JSON.stringify(done)).toMatchObject({ event: 'done' });
    await waitForFile(downloadDir);
    await expectLogged(logs, done.jobId, 'completed');
  });
});
