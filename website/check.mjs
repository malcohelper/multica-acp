import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { resolve } from "node:path";

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  args: ["--enable-unsafe-swiftshader"],
});

try {
  for (const width of [1280, 768, 375, 320]) {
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
    page.setDefaultTimeout(5000);
    await page.waitForSelector(".desk", { timeout: 9000 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await document.querySelector(".desk").decode();
    });
    await page.screenshot({ path: `${process.env.OUT}/hero-${width}.png` });

    if (process.env.COVERS && width === 1280) {
      await page.screenshot({ path: "../overview.png" });
      await page.setViewportSize({ width: 1200, height: 630 });
      await page.screenshot({ path: "public/overview.jpg", quality: 95 });
      await page.setViewportSize({ width, height: 840 });
    }
    const version =
      "v" + JSON.parse(readFileSync("../package.json", "utf8")).version;
    assert.equal(await page.locator(".release span").innerText(), version);
    assert.ok(
      (await page.locator(".release").getAttribute("href")).endsWith(
        "/releases/tag/" + version,
      ),
    );
    assert.equal(await page.locator("#catalog .tool").count(), 30);
    assert.match(await page.locator("#matches").innerText(), /30 MCP TOOLS/i);
    for (const id of ["patch", "usage", "team"]) {
      await page.click("[data-example=" + id + "]");
      assert.equal(await page.isVisible("#" + id), true);
      assert.equal(await page.locator(".samples article:visible").count(), 1);
    }
    await page.locator("#workflows").scrollIntoViewIfNeeded();
    await page.screenshot({
      path: `${process.env.OUT}/workflows-${width}.png`,
    });
    await page.locator("#cloud-local").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.OUT}/demo-${width}.png` });
    await page.click("#no");
    assert.equal(await page.innerText("#phase"), "Request declined");
    await page.click("#reset");
    await page.click("#yes");
    await page.click("#no");
    assert.equal(await page.innerText("#phase"), "Local only");
    await page.click("#yes");
    await page.click("#yes");
    await page.click("#yes");
    assert.match(await page.innerText("#phase"), /Shared/);
    await page.click("#reset");
    await page.locator("#setup").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.OUT}/setup-${width}.png` });
    await page.fill("#slug", "dev; exit");
    assert.equal(await page.isDisabled("#mcp button"), true);
    await page.fill("#slug", "dev-42");
    assert.equal(
      await page.innerText("#mcp code[data-template]"),
      "multica-acp mcp --workspace dev-42",
    );
    await page.click("[data-mode=serve]");
    assert.equal(
      await page.innerText("#serve code[data-template]"),
      "multica-acp serve --workspace dev-42",
    );
    assert.equal(await page.isVisible("#mcp"), false);
    await page.fill("#search", "multica_doctor");
    assert.equal(await page.locator(".tool:visible").count(), 1);
    await page.fill("#search", "/mc:steer");
    assert.equal(await page.locator("tbody tr:visible").count(), 1);
    await page.fill("#search", "mc: handoff preview");
    assert.equal(await page.locator("tbody tr:visible").count(), 1);
    await page.fill("#search", "xyzzy-not-here");
    assert.equal(await page.innerText("#matches"), "No matches");
    await page.fill("#search", "");
    await page.locator(".install button").click();
    await page
      .locator(".install button")
      .filter({ hasText: /Copied|Selected/ })
      .waitFor({ timeout: 2000 });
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
    assert(navOk.items.includes("Setup"), "Setup nav missing");

    await page.locator("#features").scrollIntoViewIfNeeded();
    await page.waitForSelector(".chapter-tab", { timeout: 8000 });
    await page.waitForSelector(".stage-3d canvas", { timeout: 8000 });
    await page.waitForTimeout(350);
    await page.screenshot({ path: `${process.env.OUT}/features-${width}.png` });

    for (const id of ["stream", "context", "tracking", "resume", "handoff"]) {
      await page.locator("#tab-" + id).click();
      assert.equal(await page.locator(".example>div").count(), 4);
    }
    await page.locator(".example-bar button").click();
    await page.locator(".remotion-frame").waitFor();
    await page.locator(".example-bar button").click();
    await page.locator(".example").waitFor();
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

    assert.equal(
      await page.locator("#detail-diffs").evaluate((el) => el.open),
      true,
    );
    await page.locator('.facts a[href="#commands"]').click();
    assert.equal(
      await page.locator("#commands").evaluate((el) => el.open),
      true,
    );
    assert.equal(await page.locator("tbody tr").count(), 31);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
    );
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
