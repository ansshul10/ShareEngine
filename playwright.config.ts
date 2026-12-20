import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 180_000,
  expect: {
    timeout: 20_000,
  },
  fullyParallel: false,
  workers: 1,
  use: {
    headless: true,
    launchOptions: {
      channel: "chrome",
      args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
    },
  },
});

