// Run with PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/profile-local-browser.mjs
import { rolldown } from "rolldown";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const bundle = await rolldown({ input: "scripts/local-browser-workload.ts", platform: "browser" });
const { output } = await bundle.generate({ format: "iife" });
await bundle.close();
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const url = "https://offline.invalid/";
  await page.route("**/*", route => route.request().url() === url
    ? route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" })
    : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.goto(url);
  await page.addScriptTag({ content: output[0].code });
  console.log(JSON.stringify({ chromium: browser.version(), ...await page.evaluate(() => window.localBenchmark) }));
} finally {
  await browser.close();
}
