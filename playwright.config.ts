import { defineConfig } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const data = mkdtempSync(join(process.env.RELAY_E2E_DATA_ROOT ?? tmpdir(), "relay-e2e-"));
export default defineConfig({
  testDir: "tests/e2e",
  workers: 1,
  timeout: 30000,
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:4318",
    launchOptions: {
      executablePath:
        process.env.RELAY_BROWSER_BIN ??
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    },
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm start",
    url: "http://127.0.0.1:4318",
    reuseExistingServer: false,
    // Let the owned test service close its Engine and remove its own lock.
    // Playwright ignores graceful signals on Windows; that shutdown is separate.
    gracefulShutdown: { signal: "SIGTERM", timeout: 0 },
    // This isolated service retains accounts across the complete page suite.
    // Production defaults/capacity enforcement remain covered separately.
    env: { PORT: "4318", RELAY_TEST_MODE: "1", RELAY_DATA_DIR: data, RELAY_MAX_ACCOUNTS: "100", RELAY_TEST_BOOTSTRAP_TOKEN: "E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS" },
    timeout: 15000,
  },
});
