import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/**
 * Component and unit tests for the web interface: real components
 * rendered in jsdom, with the network replaced by test/api.ts.
 *
 * These prove what the interface offers and what it sends. They do not
 * prove that anything looks right, and they are not a browser — the
 * Playwright suite (e2e/) is what runs the built application against a
 * real API.
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
  },
  test: {
    environment: "jsdom",
    environmentOptions: { jsdom: { url: "http://localhost:3000/" } },
    setupFiles: ["./test/setup.ts"],
    include: ["{app,components,lib}/**/*.test.{ts,tsx}"],
    css: false,
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
  },
});
