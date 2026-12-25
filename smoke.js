import { chromium } from "playwright";
import assert from "node:assert/strict";
const browser = await chromium.launch({ channel: "chrome" });
try {
  const p = await browser.newPage();
  p.on("pageerror", (e) => console.error(e));
  p.setDefaultTimeout(4000);
  await p.goto("http://127.0.0.1:8787");
  await p.waitForSelector("circle");
  assert.equal(await p.locator("circle").count(), 14);
  await p.getByText("Model Gamma", { exact: true }).first().click();
  assert.equal(await p.locator("circle").count(), 9);
  await p.locator("tr[data-id] button").nth(2).click();
  await p.locator("#detail").click();
  await p.waitForSelector("dialog table");
  assert.equal(await p.locator("dialog tr").count(), 10);
  await p.locator("#close").click();
  await p.locator("#tabs button").first().click();
  await p.locator("#focus").selectOption("Model Alpha");
  await p.locator("#manage").click();
  await p.locator("input[type=password]").fill("demo");
  await p.locator("form button").click();
  await p.locator("#manual").click();
  await p.waitForSelector("#ids:not(:empty)");
  await p.locator("[name=label]").fill("测试订阅");
  await p.locator("[name=start]").fill("2025-12-01T01:00");
  await p.locator("[name=end]").fill("2025-12-01T02:00");
  await p.locator("[name=score]").fill("92");
  await p.locator("[type=checkbox]").check();
  await p.route("**/import", async (route) => {
    assert.equal(route.request().postDataJSON().samples.length, 50);
    await route.fulfill({ json: {} });
  });
  await p.locator("form button").click();
  await p.locator("dialog").waitFor({ state: "hidden" });
  console.log("UI OK");
} finally {
  await browser.close();
}
