// Run against the built Worker, with no API, socket or WASM mocks.
import assert from "node:assert/strict";
import { chromium, webkit, expect } from "@playwright/test";
const [base, engine = "chromium"] = process.argv.slice(2);
if (!base || !["chromium", "webkit"].includes(engine))
  throw Error("Pass URL and chromium or webkit");
const browser = await (engine === "webkit" ? webkit : chromium).launch();
try {
  for (const [level, first] of [
    ["super", false],
    ["normal", true],
    ["easy", false],
  ]) {
    const page = await browser.newPage({ locale: "en-US" });
    const errors = [],
      sent = [],
      resources = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("websocket", (socket) =>
      socket.on("framesent", (m) => sent.push(JSON.parse(m.payload).type)),
    );
    page.on("response", (r) => {
      if (/\.wasm$|reply-table.*\.bin$/.test(r.url()) && r.ok())
        resources.push(r.url());
    });
    await page.goto(base);
    const play = page.locator(".ai-card .btn.primary");
    await expect(play).toBeEnabled({ timeout: 20000 });
    assert.deepEqual(resources, []);
    await play.click();
    await page
      .locator(".picker-level")
      .filter({ has: page.locator('input[value="' + level + '"]') })
      .click();
    if (first)
      await page.locator(".picker-seg").first().locator("label").last().click();
    await page.locator(".ai-picker button[type=submit]").click();
    const board = page.locator(".board.is-interactive");
    const tokens = page.locator(".grid .token:not(.ghost)");
    await board.waitFor({ timeout: 25000 });
    if (!first) await page.locator(".col-target").nth(3).click();
    await expect(tokens).toHaveCount(first ? 1 : 2, { timeout: 20000 });
    await board.waitFor();
    assert.ok(
      resources.some((r) => r.endsWith(".wasm")),
      "WASM was not loaded",
    );
    assert.ok(
      resources.some((r) => r.endsWith(".bin")),
      "Reply table was not loaded",
    );
    await page.reload();
    await board.waitFor();
    await expect(tokens).toHaveCount(first ? 1 : 2);
    assert.deepEqual(
      sent.filter((t) => t.startsWith("game.")),
      [],
    );
    assert.deepEqual(errors, []);
    await page.close();
    console.log(
      engine,
      level,
      "local response, tab recovery and zero AI WebSocket messages OK",
    );
  }
} finally {
  await browser.close();
}
