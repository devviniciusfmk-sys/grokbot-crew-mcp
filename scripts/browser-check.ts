/**
 * Clicks through the setup page in a real Chrome: sign in, add a bot, change the daily limit,
 * remove the bot, sign out. The unit tests send forms without a browser, so they can't see
 * browser rules like the Origin header. This check can.
 *
 * Needs Chrome or Chromium on the machine: CHROME_PATH=/path/to/chrome npm run check:browser
 */
import { once } from "node:events";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright-core";
import { PROFILES } from "../src/config.js";
import { createHttpServer } from "../src/http.js";
import { TaskStore } from "../src/store.js";

const PASSWORD = "browser-check-password-123";
const CANDIDATES = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe",
];

const chrome = CANDIDATES.find((path) => path && existsSync(path));
if (!chrome) {
  process.stderr.write("No Chrome found. Set CHROME_PATH.\n");
  process.exit(1);
}

const config = {
  host: "127.0.0.1",
  port: 0,
  dbPath: ":memory:",
  adminToken: "browser-check-admin-token-0000",
  bots: [],
  profile: "standard" as const,
  tools: new Set(PROFILES.standard),
  dailyDispatchLimit: 20,
  webhookTimeoutMs: 1000,
  oauth: {
    publicUrl: "",
    ownerPassword: PASSWORD,
    redirectAllow: [],
    allowDcr: false,
    staticClientId: "grokbot-crew",
  },
};
const store = new TaskStore(":memory:");
const server = createHttpServer({ config, store, audit: () => {} });
server.listen(0, "localhost");
await once(server, "listening");
const base = `http://localhost:${(server.address() as AddressInfo).port}`;
config.oauth.publicUrl = base;

const browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox"] });
const page = await browser.newPage();
let failed = false;

async function step(name: string, action: () => Promise<unknown>, expected: string) {
  const [response] = await Promise.all([page.waitForNavigation(), action()]);
  const text = await page.textContent("main");
  const ok = response?.status() === 200 && Boolean(text?.includes(expected));
  if (!ok) failed = true;
  process.stdout.write(`${ok ? "ok  " : "FAIL"} ${name} (${response?.status()})\n`);
}

try {
  await page.goto(`${base}/setup`);
  await page.fill("#password", PASSWORD);
  await step("sign in", () => page.click("button.ok"), "Your bots");
  await page.fill("#name", "dores");
  await page.fill("#webhook_url", "https://example.com/routine/hook");
  await page.fill("#webhook_key", "k".repeat(40));
  await step("add a bot", () => page.click("text=Save bot"), "Saved bot dores");
  await page.fill("#limit", "5");
  await step("change the daily limit", () => page.click("text=Save limit"), "Daily limit is now 5");
  await step(
    "remove the bot",
    () => page.click("tr:has-text('dores') >> text=Remove"),
    "Removed bot dores",
  );
  await step("sign out", () => page.click("text=Sign out"), "Owner password");
} finally {
  await browser.close();
  server.close();
  store.close();
}
process.exit(failed ? 1 : 0);
