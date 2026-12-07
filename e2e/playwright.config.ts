import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  timeout: 180_000,
  workers: 1,               // one persistent Chromium profile with the extension
  retries: 0,
  reporter: [['list']],
  globalSetup: './global-setup.ts',
  webServer: {
    // Content script only runs on the origins listed in extension/build.mjs; 5173 is one.
    command: 'npm run dev -- --port 5173 --strictPort',
    cwd: '../frontend',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
