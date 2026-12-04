import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, devices, firefox } from "@playwright/test";

try {
  process.loadEnvFile(".env");
} catch {
  // no .env, the setup step skips the tests with the reason
}

// firefox on macos 27 finds no profile unless it starts from its real path with an empty home
const firefoxHome = join(".cache", "browser", "firefox-home");

const firefoxLaunch = () => {
  if (process.platform !== "darwin") {
    return {};
  }
  mkdirSync(firefoxHome, { recursive: true });
  return {
    executablePath: realpathSync(firefox.executablePath()),
    env: { ...process.env, CFFIXED_USER_HOME: realpathSync(firefoxHome) },
  };
};

// runs against the dev store and the local typesense through pnpm dev, see CONTRIBUTING.md
export default defineConfig({
  testDir: "tests/browser",
  globalSetup: "./tests/browser/support/setup.ts",
  outputDir: ".cache/browser/results",
  // one browser at a time keeps storefront page loads under shopify's rate limit
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: {
    baseURL: `https://${process.env.SHOPIFY_TEST_STORE || "typesense-testing.myshopify.com"}`,
    storageState: ".cache/browser/storefront.json",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], permissions: ["local-network-access"] } },
    {
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
        launchOptions: {
          ...firefoxLaunch(),
          // firefox holds a public page's requests to localhost for a local network access prompt
          firefoxUserPrefs: { "network.lna.enabled": false },
        },
      },
    },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
