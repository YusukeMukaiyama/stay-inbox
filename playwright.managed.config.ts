import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './test-managed-browser', fullyParallel: true, workers: 2, retries: 0,
  forbidOnly: Boolean(process.env.CI), timeout: 20_000,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:8794', browserName: 'chromium', serviceWorkers: 'block', trace: 'off', screenshot: 'only-on-failure' },
  webServer: {
    command: 'npm run check:managed:config && npm run dev:managed -- --local --port 8794 --env-file test-managed-browser/empty.env', url: 'http://127.0.0.1:8794/health',
    reuseExistingServer: false, timeout: 30_000,
    env: { WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: process.env.WRANGLER_LOG_PATH || '.wrangler/logs', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false', CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false' },
  },
})
