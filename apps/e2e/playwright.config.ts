import { defineConfig } from "@playwright/test";

const bin = (name: string) =>
  process.platform === "win32"
    ? `../../dist/e2e/venv/Scripts/${name}.exe`
    : `../../dist/e2e/venv/bin/${name}`;

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // Every test owns its notebook and kernel.
  fullyParallel: true,
  workers: 4,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  outputDir: "../../dist/e2e/results",
  reporter: [["list"], ["json", { outputFile: "../../dist/e2e/report.json" }]],
  use: { browserName: "chromium", trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: [
    {
      command: `${bin("python")} serve.py`,
      env: { BUNDLE_E2E_VITE: "http://127.0.0.1:27355" },
      url: "http://127.0.0.1:27354/lab",
      timeout: 60_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    },
    {
      command: `${bin("marimo")} run marimo_app.py --headless --no-token --host 127.0.0.1 --port 27356`,
      url: "http://127.0.0.1:27356/health",
      timeout: 60_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    },
    {
      command: "node dev-server.mjs",
      url: "http://127.0.0.1:27355/@anywidget-bundle/entry",
      timeout: 30_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    },
  ],
});
