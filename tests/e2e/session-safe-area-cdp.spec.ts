import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";
import { setup } from "./session-composer-v2-fixture";

test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
});
test("nonzero browser safe-area reserves bottom controls without clipping or focusing input", async ({
  page,
}, info) => {
  await installSessionUxFixture(page, 1);
  await page.goto("/?mode=session");
  const composer = page.locator(".session-codex-composer");
  const workbench = page.locator(".session-mode .session-workbench");
  await composer.locator("[contenteditable=true]").first().waitFor();
  await seedSessionUx(page, 1);
  const session = await page.context().newCDPSession(page);
  // Chromium platform override, not a claim about a physical phone/notch.
  await session.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: 44, bottom: 34, left: 0, right: 0 },
  });
  await page.screenshot({
    path: info.outputPath("nonzero-safe-area-before-validation.png"),
    fullPage: true,
  });
  await expect
    .poll(() =>
      workbench.evaluate((el) =>
        parseFloat(getComputedStyle(el).paddingBottom),
      ),
    )
    .toBe(34);
  expect(
    await workbench.evaluate((el) =>
      parseFloat(getComputedStyle(el).paddingTop),
    ),
  ).toBe(44);
  const send = composer.getByRole("button", { name: "发送消息", exact: true });
  const box = (await send.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(844 - 34);
  const branch = (await page
    .getByRole("button", { name: /^Git 分支：/ })
    .first()
    .boundingBox())!;
  expect(branch.y + branch.height).toBeLessThanOrEqual(844 - 34);
  expect(
    (await page.locator(".session-mode nav").first().boundingBox())!.y,
  ).toBeGreaterThanOrEqual(44);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  expect(
    await composer
      .locator("[contenteditable=true]")
      .first()
      .evaluate((el) => document.activeElement === el),
  ).toBe(false);
  await page.screenshot({
    path: info.outputPath("nonzero-safe-area-34.png"),
    fullPage: true,
  });
  await info.attach("safe-area-receipt", {
    body: JSON.stringify({
      insets: { top: 44, bottom: 34 },
      send: box,
      padding: await workbench.evaluate(
        (el) => getComputedStyle(el).paddingBottom,
      ),
    }),
    contentType: "application/json",
  });
  await session.detach();
});

test("the mobile composer gives its header space back to chat and follows the safe viewport bottom", async ({ page }, info) => {
  const fixture = await setup(page, true);
  try {
    const check = expect.configure({ soft: true, timeout: 900 });
    const frame = page.locator(".session-native-composer .session-compact-frame");
    const geometry = () => frame.evaluate((surface) => {
      const frame = surface.getBoundingClientRect();
      const composer = surface.closest(".session-native-composer")!.getBoundingClientRect();
      const viewport = window.visualViewport!;
      return {
        frameHeight: frame.height,
        composerHeight: composer.height,
        aboveFrame: Math.round(frame.top - composer.top),
        belowFrame: Math.round(viewport.height + viewport.offsetTop - frame.bottom),
        transcriptHeight: Math.round(document.querySelector(".session-window-body")!.getBoundingClientRect().height),
      };
    });
    const measures = [];
    const cdp = await page.context().newCDPSession(page);
    for (const [width, height, bottom] of [[320, 700, 0], [393, 852, 34], [752, 700, 0], [844, 390, 0]]) {
      await page.setViewportSize({ width, height });
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom } });
      await check.poll(async () => (await geometry()).aboveFrame).toBeLessThanOrEqual(6);
      const measured = await geometry();
      expect.soft(measured.belowFrame).toBeGreaterThanOrEqual(bottom);
      expect.soft(measured.belowFrame).toBeLessThanOrEqual(bottom + 6);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const stop = frame.getByRole("button", { name: "停止生成", exact: true });
      const hit = await stop.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return { width: box.width, height: box.height, tappable: el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) };
      });
      expect(hit.width).toBeGreaterThanOrEqual(44);
      expect(hit.height).toBeGreaterThanOrEqual(44);
      expect(hit.tappable).toBe(true);
      measures.push({ width, height, bottom, ...measured });
      await page.screenshot({ path: info.outputPath(`composer-${width}.png`) });
    }

    await page.setViewportSize({ width: 393, height: 852 });
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34 } });
    const editor = frame.locator("[contenteditable=true]");
    await editor.tap();
    await expect(editor).toBeFocused();
    // Simulate the keyboard reducing and panning the visual viewport while the layout viewport stays full height.
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Object.defineProperties(viewport, {
        height: { configurable: true, value: 470 },
        offsetTop: { configurable: true, value: 115 },
      });
      viewport.dispatchEvent(new Event("resize"));
    });
    await check.poll(async () => (await geometry()).belowFrame).toBeLessThanOrEqual(6);
    const keyboard = await geometry();
    expect.soft(keyboard.belowFrame).toBeGreaterThanOrEqual(0);
    await expect(editor).toBeFocused();
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Reflect.deleteProperty(viewport, "height");
      Reflect.deleteProperty(viewport, "offsetTop");
      viewport.dispatchEvent(new Event("resize"));
    });
    await check.poll(async () => (await geometry()).belowFrame).toBeLessThanOrEqual(40);
    const receipt = info.outputPath("composer-geometry.json");
    await writeFile(receipt, JSON.stringify({ measures, keyboard }, null, 2));
    await info.attach("composer-geometry", { path: receipt, contentType: "application/json" });
    await cdp.detach();
    expect(fixture.calls).toEqual([]);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
});
