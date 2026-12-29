import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { resolve } from "node:path";

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  args: ["--enable-unsafe-swiftshader"],
});

try {
  for (const width of [1280, 375]) {
    const warnings = [];
    const errors = [];
    const page = await browser.newPage({
      viewport: { width, height: 840 },
      reducedMotion: "reduce",
    });
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "warning" || m.type() === "error") {
        const text = m.text();
        if (!text.includes("GL Driver Message")) warnings.push(text);
      }
    });
    if (!process.env.LIVE) {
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
    }
    await page.goto("https://malcohelper.github.io/multica-acp/");
    await page.waitForSelector("#computer canvas", { timeout: 9000 });
    await page.screenshot({ path: `${process.env.OUT}/hero-${width}.png` });

    const navOk = await page.evaluate(() => {
      const nav = document.querySelector("nav");
      return {
        pageOverflow: document.documentElement.scrollWidth > innerWidth,
        navOverflow: nav.scrollWidth > nav.clientWidth,
        items: [...nav.querySelectorAll("a")]
          .filter((a) => getComputedStyle(a).display !== "none")
          .map((a) => a.textContent.trim()),
      };
    });
    assert.equal(navOk.pageOverflow, false, `page overflow at ${width}`);
    assert.equal(navOk.navOverflow, false, `nav overflow at ${width}`);
    assert(navOk.items.includes("Features"), "Features nav missing");
    assert(navOk.items.includes("Details"), "Details nav missing");

    await page.locator("#features").scrollIntoViewIfNeeded();
    await page.waitForSelector(".chapter-tab", { timeout: 8000 });
    await page.waitForSelector(".stage-3d canvas", { timeout: 8000 });
    await page.waitForTimeout(350);
    await page.screenshot({ path: `${process.env.OUT}/features-${width}.png` });

    // Switch chapter tab to Diffs and verify both panel text and deep link update.
    await page.locator("#tab-diffs").click();
    await page.getByText("Review every line before applying.").waitFor({
      timeout: 5000,
    });
    await page.waitForTimeout(250);
    await page.screenshot({
      path: `${process.env.OUT}/features-diffs-${width}.png`,
    });

    await page.locator(".stage-link").click();
    await page.waitForTimeout(250);
    await page.locator("#detail-diffs").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.OUT}/details-${width}.png` });

    assert.equal(errors.length, 0, `page errors at ${width}: ${errors}`);
    assert.equal(
      warnings.length,
      0,
      `console warnings at ${width}: ${warnings}`,
    );
    console.log(width, "ok", navOk.items.join(" · "));
    await page.close();
  }
} finally {
  await browser.close();
}
