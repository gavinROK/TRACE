import { defineConfig } from "@playwright/test";

const WEB_PORT = 3210;
const API_PORT = 4210;

/**
 * The application in a real browser, against a real API and a real
 * (throwaway) PostgreSQL holding the demonstration network — see
 * apps/api/prisma/seed-demo.ts.
 *
 * Needs TRACE_E2E_DATABASE_URL: a local database whose name ends in
 * _test. deploy/test/run-on-mac.command (step "browser") provides one.
 *
 *   TRACE_E2E_DATABASE_URL=postgresql://…/trace_e2e_test npm run test:e2e:app --workspace apps/web
 *
 * What this proves: the built interface, the API and the database work
 * together in a browser. What it does not: discovery against real
 * devices, signing in to a device, or anything on a real network.
 */
export default defineConfig({
  testDir: "./e2e-app",
  outputDir: "./test-results/app-artifacts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "line",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
    trace: "retain-on-failure",
    // Set to "chrome" to drive the Chrome already installed, instead of Playwright's own browser.
    channel: process.env.TRACE_E2E_CHANNEL || undefined,
  },
  webServer: [
    {
      command: "node e2e-app/start-api.mjs",
      url: `http://localhost:${API_PORT}/health`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: { TRACE_E2E_API_PORT: String(API_PORT), TRACE_E2E_WEB_ORIGIN: `http://localhost:${WEB_PORT}` },
    },
    {
      command: `npm run dev -- -p ${WEB_PORT}`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: { NEXT_PUBLIC_TRACE_API_BASE_URL: `http://localhost:${API_PORT}`, TRACE_API_BASE_URL: "", TRACE_API_KEY: "" },
    },
  ],
  projects: [{ name: "app" }],
});
