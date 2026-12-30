import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const production = process.env.FOLIA_E2E_PRODUCTION === '1';
const baseURL = production ? 'http://127.0.0.1:4173' : 'http://127.0.0.1:5173';

export default defineConfig({
  testDir: '../e2e',
  fullyParallel: false,
  timeout: 30_000,
  expect: {
    timeout: 5_000,
  },
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  webServer: {
    command: production
      ? 'npm run preview -- --host 127.0.0.1 --port 4173 --strictPort'
      : 'npm run dev -- --host 127.0.0.1',
    cwd: projectRoot,
    url: baseURL,
    timeout: 120_000,
    reuseExistingServer: !production && !process.env.CI,
  },
  projects: [
    {
      name: production ? 'chromium-production' : 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
