// Shared fixture: Chromium with the built extension loaded, the frontend open,
// and backend log calls captured (and validated against the backend's own schema).
import { test as base, chromium, type BrowserContext, type Page } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { downloadLogSchema } from '../../backend/src/utils/validation.schemas';

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension/dist/full');

export interface Fixtures {
  context: BrowserContext;
  page: Page;
  downloadDir: string;
  logs: Array<Record<string, any>>;
}

export const test = base.extend<Fixtures>({
  downloadDir: async ({}, use) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipflow-dl-'));
    await use(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  },

  context: async ({ downloadDir }, use) => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'clipflow-profile-'));
    const context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      headless: !process.env.HEADED,
      // Playwright intercepts all browser downloads (including chrome.downloads) and saves them here,
      // named by GUID rather than the extension's filename.
      acceptDownloads: true,
      downloadsPath: downloadDir,
      args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
    });
    await use(context);
    await context.close();
    fs.rmSync(profile, { recursive: true, force: true });
  },

  logs: async ({}, use) => use([]),

  page: async ({ context, logs }, use, testInfo) => {
    const page = await context.newPage();
    // On failure, print what the page logged — the fastest way to see where a pipeline stopped.
    const consoleLines: string[] = [];
    page.on('console', (m) => consoleLines.push(`[${m.type()}] ${m.text().slice(0, 300)}`));
    page.on('pageerror', (e) => consoleLines.push(`[pageerror] ${e.message}`));
    const dump = () => {
      if (testInfo.status !== testInfo.expectedStatus) console.log(`\n--- page console (last 60) ---\n${consoleLines.slice(-60).join('\n')}\n---`);
    };
    await page.route('**/api/downloads/log', async (route) => {
      const body = route.request().postDataJSON();
      const parsed = downloadLogSchema.safeParse(body);
      logs.push({ ...body, __valid: parsed.success, __issues: parsed.success ? undefined : parsed.error.issues });
      await route.fulfill({ status: 204 });
    });
    await page.goto('http://localhost:5173/');
    await page.waitForFunction(() => !!(window as any).extensionBridge);
    await use(page);
    dump();
  },
});

export const expect = test.expect;

/** Runs bridge.download in the page and resolves with every event once it finishes. */
export function runDownload(page: Page, url: string, options: Record<string, unknown> = {}, stopAfterMs?: number) {
  return page.evaluate(([url, options, stopAfterMs]) => new Promise<any[]>((resolve) => {
    const bridge = (window as any).extensionBridge;
    const events: any[] = [];
    bridge.download(url, options, (e: any) => {
      events.push(e);
      if (e.event === 'started' && stopAfterMs) setTimeout(() => bridge.stop(e.jobId), stopAfterMs);
      if (e.event === 'done' || e.event === 'error') resolve(events);
    });
  }), [url, options, stopAfterMs] as const);
}

/** Waits until Chrome finishes writing the file into the download folder. */
export async function waitForFile(dir: string, timeoutMs = 60_000): Promise<{ name: string; size: number }> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const files = fs.readdirSync(dir).filter((f) => !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
    if (files.length) {
      const size = fs.statSync(path.join(dir, files[0])).size;
      if (size > 0) return { name: files[0], size };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`No finished file in ${dir}`);
}
