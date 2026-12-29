import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { resolve } from "node:path";
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  args: ["--enable-unsafe-swiftshader"],
});
try {
  for (const width of [1280, 375]) {
    const page = await browser.newPage({
      viewport: { width, height: 820 },
      reducedMotion: "reduce",
    });
    page.on("pageerror", (e) => console.error(e.message));
    if (!process.env.LIVE)
      await page.route("**/*", (route) =>
        route.fulfill({
          path: resolve(
            "../docs",
            new URL(route.request().url()).pathname.replace(
              /^\/multica-acp\//,
              "",
            ) || "index.html",
          ),
        }),
      );
    await page.goto("https://malcohelper.github.io/multica-acp/");
    await page.waitForSelector("canvas", { timeout: 9000 });
    if (width === 1280)
      await page
        .locator("canvas")
        .screenshot({ path: process.env.OUT + "/computer.png" });
    await page.screenshot({ path: process.env.OUT + "/" + width + ".png" });
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.locator("#demo").scrollIntoViewIfNeeded();
    await page.getByText("Share one file").waitFor({ timeout: 6000 });
    console.log(width, await page.locator("#film button").count());
    await page.locator("#film button").first().click();
    await page.getByText("Review the change").waitFor({ timeout: 8000 });
    await page.close();
  }
} finally {
  await browser.close();
}
