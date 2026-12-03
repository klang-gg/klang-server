import { defineConfig, devices } from '@playwright/test';

const WEB = process.env['E2E_WEB_URL'] ?? 'http://localhost:5173';

/**
 * The e2e runs against the real app: the API, Postgres, Valkey and MinIO have to be
 * up (`docker compose -f infra/docker-compose.yml up -d`). Testing the phase's
 * acceptance criteria against doubles would prove nothing.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  reporter: process.env['CI'] ? 'github' : 'list',
  use: {
    // Another stack with `E2E_WEB_URL` (e2e/utils/users.ts).
    baseURL: WEB,
    trace: 'retain-on-failure',
    // The app follows the device's language, and Playwright's browser is in English unless
    // told otherwise. The tests read the texts in Spanish (it was the source language when
    // they were written; since 0.0.21 it's English, but the tests stay in Spanish); the
    // language tests (languages.spec.ts) set their own in each context.
    locale: 'es-ES',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm run dev',
    url: WEB,
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
