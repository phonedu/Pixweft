import { readFileSync } from "node:fs";
import * as harness from "./harness.mjs";
import { readPngTextPairs } from "../../src/web/publish.js";

const {
  assert, passed, runStep, openMore, newCanvas, clickCanvasPixel,
  setForegroundHex, readStoredZip,
} = harness;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pngSize(bytes) {
  assert(bytes.subarray(0, 8).equals(PNG_SIGNATURE), "expected PNG signature");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function assertPngSize(bytes, width, height, label) {
  const size = pngSize(bytes);
  assert(size.width === width && size.height === height,
    `${label}: expected ${width}×${height}, got ${size.width}×${size.height}`);
}

async function imageProbe(page, bytes, points) {
  const mime = bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : "image/png";
  return page.evaluate(async ({ base64, mime, points }) => {
    const image = new Image();
    image.src = `data:${mime};base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    return {
      width: image.width,
      height: image.height,
      pixels: points.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]),
    };
  }, { base64: bytes.toString("base64"), mime, points });
}

async function imageRegionHasAlpha(page, bytes, x0, y0, x1, y1) {
  return page.evaluate(async ({ base64, x0, y0, x1, y1 }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
    let count = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) count += 1;
    return count;
  }, { base64: bytes.toString("base64"), x0, y0, x1, y1 });
}

async function openExport(page) {
  await openMore(page);
  await page.locator("#btn-export").click();
  await page.waitForSelector("#export-dialog:not([hidden])");
}

async function exportDownload(page) {
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 45000 }),
    page.locator("#export-run").click(),
  ]);
  return download;
}

export async function run(ctx) {
  const { page, pageErrors } = ctx;
  const previousViewport = page.viewportSize();
  const originalPrefs = await page.evaluate(() => localStorage.getItem("pixeltool:export"));
  const originalAuthor = await page.evaluate(() => localStorage.getItem("pixeltool:author"));
  await runStep("publish preprocessing exports multi-platform ZIP with report, metadata and pixels", async () => {
    const previousPrefs = await page.evaluate(() => localStorage.getItem("pixeltool:export"));
    const previousAuthor = await page.evaluate(() => localStorage.getItem("pixeltool:author"));
    const profile = {
      name: "Pix作者",
      handle: "@pix",
      homepage: "https://example.test/pix",
      license: "CC BY 4.0",
      copyright: "© 2026 Pix",
      signature: "",
    };
    await page.evaluate((value) => localStorage.setItem("pixeltool:author", JSON.stringify(value)), profile);
    try {
      await newCanvas(page, 8, 8, "publish-e2e");
      await page.waitForFunction(() => window.__pt.session().canvas_width() === 8, undefined, { timeout: 15000 });
      await setForegroundHex(page, "#ff0000");
      for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        await clickCanvasPixel(page, x, y);
      }
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 7, 7);
      const beforeHash = await page.evaluate(() => window.__pt.session().content_hash());

      await openExport(page);
      await page.locator("#export-format").selectOption("publish");
      assert(await page.locator("#export-publish-section").isVisible(), "publish presets should be visible");
      assert(await page.locator("#export-scale-field").isHidden(), "publish should hide scale");
      assert(await page.locator("#export-range-row").isHidden(), "publish should hide frame range");
      assert(await page.locator("#export-background-row").isHidden(), "publish should hide normal background row");
      assert(await page.locator("#export-package-row").isHidden(), "publish should hide delivery package option");
      assert(await page.locator("#export-trace-group").isHidden(), "publish should hide trace group");
      assert(await page.locator('[data-publish-preset="xiaohongshu"]').isChecked(), "xiaohongshu should be the default preset");
      assert((await page.locator("#export-info").textContent()).includes("发布包 ZIP"), "publish summary missing");
      await page.locator('[data-publish-preset="wechat-cover"]').check();
      await page.locator('[data-publish-preset="moments-grid"]').check();
      await page.locator('[data-publish-preset="bilibili"]').check();
      await page.locator("#export-publish-alt").fill("红色像素块与小蓝点");
      await page.locator("#export-name").fill("pubtest");
      await page.locator("#export-watermark").uncheck();
      assert(await page.locator("#export-metadata").isChecked(), "metadata should stay enabled");
      const download = await exportDownload(page);
      assert(download.suggestedFilename() === "pubtest_publish.zip",
        `unexpected publish package name: ${download.suggestedFilename()}`);
      const entries = readStoredZip(readFileSync(await download.path()));
      assert(entries.every((entry) => entry.method === 0), "publish ZIP should use stored entries");
      const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
      const names = entries.map((entry) => entry.name);
      const expectedNames = [
        "xiaohongshu_3x4.png",
        "wechat_cover_safe.png",
        "moments_9grid_full.png",
        ...Array.from({ length: 9 }, (_, i) => `moments_9grid_${String(i + 1).padStart(2, "0")}.png`),
        "bilibili_ge420.png",
        "publish-report.md",
      ];
      assert(names.join(",") === expectedNames.join(","), `publish entries: ${names.join(",")}`);
      const report = byName.get("publish-report.md").toString("utf8");
      assert(report.includes("# Pixweft 发布预处理报告"), "report heading missing");
      assert(report.includes("工程：publish-e2e"), "report project name missing");
      assert(report.includes("8×8px"), "report source size missing");
      assert(report.includes("红色像素块与小蓝点"), "report alt text missing");
      assert(report.includes("已写入 PNG iTXt"), "report should state metadata embedding");
      assert(report.includes("xiaohongshu_3x4.png") && report.includes("1242×1660"), "report xiaohongshu row missing");
      assert(report.includes("155×"), "report integer scale missing");
      assert(report.includes("wechat_cover_safe.png") && report.includes("安全区"), "report wechat safe area missing");
      assert(report.includes("bilibili_ge420.png") && report.includes("424×424"), "report bilibili row missing");
      assert(report.includes("moments_9grid_01.png") && report.includes("moments_9grid_09.png"), "report grid files missing");
      assert(report.includes("发布后检查清单") && report.includes("官方最新说明或实测校准"), "report checklist/caveat missing");

      const xhs = byName.get("xiaohongshu_3x4.png");
      assertPngSize(xhs, 1242, 1660, "xiaohongshu");
      const xhsProbe = await imageProbe(page, xhs, [[0, 0], [50, 250], [1100, 1350]]);
      assert(xhsProbe.width === 1242 && xhsProbe.height === 1660, "xiaohongshu decoded size mismatch");
      assert(JSON.stringify(xhsProbe.pixels[0]) === "[255,0,0,255]",
        `dominant red background expected, got ${JSON.stringify(xhsProbe.pixels[0])}`);
      assert(JSON.stringify(xhsProbe.pixels[1]) === "[255,0,0,255]", "integer-scaled red block missing");
      assert(JSON.stringify(xhsProbe.pixels[2]) === "[0,0,255,255]", "integer-scaled blue pixel missing");
      const xhsText = new Map(readPngTextPairs(xhs));
      assert(xhsText.get("Author") === "Pix作者", `PNG Author metadata mismatch: ${xhsText.get("Author")}`);
      assert(xhsText.get("License") === "CC BY 4.0", "PNG License metadata missing");
      assert(xhsText.get("Description") === "红色像素块与小蓝点", "PNG Description alt text missing");
      assert(xhsText.get("Software") === "Pixweft", "PNG Software metadata missing");

      const wechat = byName.get("wechat_cover_safe.png");
      assertPngSize(wechat, 900, 383, "wechat cover");
      const wechatProbe = await imageProbe(page, wechat, [[0, 0], [270, 20], [600, 350]]);
      assert(JSON.stringify(wechatProbe.pixels[0]) === "[255,0,0,255]",
        `wechat didn't force opaque red background: ${JSON.stringify(wechatProbe.pixels[0])}`);
      assert(JSON.stringify(wechatProbe.pixels[1]) === "[255,0,0,255]", "wechat red block missing");
      assert(JSON.stringify(wechatProbe.pixels[2]) === "[0,0,255,255]", "wechat blue pixel missing");

      const bili = byName.get("bilibili_ge420.png");
      assertPngSize(bili, 424, 424, "bilibili");
      const biliProbe = await imageProbe(page, bili, [[10, 10], [400, 400]]);
      assert(JSON.stringify(biliProbe.pixels[0]) === "[255,0,0,255]", "bilibili red missing");
      assert(JSON.stringify(biliProbe.pixels[1]) === "[0,0,255,255]", "bilibili blue missing");

      const gridFull = byName.get("moments_9grid_full.png");
      assertPngSize(gridFull, 1080, 1080, "moments grid full");
      for (let i = 1; i <= 9; i += 1) {
        const name = `moments_9grid_${String(i).padStart(2, "0")}.png`;
        const tile = byName.get(name);
        assert(tile, `missing grid tile ${name}`);
        assertPngSize(tile, 360, 360, name);
        const probe = await imageProbe(page, tile, [[10, 10]]);
        assert(probe.pixels[0][3] === 255, `grid tile ${name} became transparent`);
      }
      const firstTile = await imageProbe(page, byName.get("moments_9grid_01.png"), [[10, 10]]);
      const lastTile = await imageProbe(page, byName.get("moments_9grid_09.png"), [[300, 300]]);
      assert(JSON.stringify(firstTile.pixels[0]) === "[255,0,0,255]", "first grid tile pixel mismatch");
      assert(JSON.stringify(lastTile.pixels[0]) === "[0,0,255,255]", "last grid tile pixel mismatch");
      assert((await page.evaluate(() => window.__pt.session().content_hash())) === beforeHash,
        "publish export changed the document hash");

      await openExport(page);
      assert((await page.locator("#export-format").inputValue()) === "publish",
        "publish format was not remembered");
      assert(await page.locator('[data-publish-preset="wechat-cover"]').isChecked(),
        "publish preset selection was not remembered");
      assert(await page.locator('[data-publish-preset="bilibili"]').isChecked(),
        "bilibili selection was not remembered");
      assert((await page.locator("#export-publish-alt").inputValue()) === "红色像素块与小蓝点",
        "alt text was not remembered");
      await page.locator("#export-cancel").click();
    } finally {
      await page.evaluate(([prefs, author]) => {
        if (prefs === null) localStorage.removeItem("pixeltool:export");
        else localStorage.setItem("pixeltool:export", prefs);
        if (author === null) localStorage.removeItem("pixeltool:author");
        else localStorage.setItem("pixeltool:author", author);
      }, [previousPrefs, previousAuthor]);
    }
  });

  await runStep("publish validation, forced opaque backgrounds and JPEG fallback are explicit", async () => {
    await openExport(page);
    await page.locator("#export-format").selectOption("publish");
    for (const input of await page.locator("[data-publish-preset]").all()) await input.uncheck();
    await page.locator("#export-run").click();
    await page.waitForFunction(
      () => document.querySelector("#toast")?.textContent.includes("请至少勾选一个发布平台"),
      undefined,
      { timeout: 10000 }
    );
    assert(await page.locator("#export-dialog").isVisible(), "validation should keep export dialog open");

    await page.locator('[data-publish-preset="wechat-cover"]').check();
    await page.locator('[data-publish-preset="heybox"]').check();
    await page.locator("#export-publish-background").selectOption("transparent");
    await page.locator("#export-publish-format").selectOption("png");
    await page.locator("#export-watermark").uncheck();
    await page.locator("#export-name").fill("forced");
    const forcedDownload = await exportDownload(page);
    const forcedEntries = readStoredZip(readFileSync(await forcedDownload.path()));
    const forcedByName = new Map(forcedEntries.map((entry) => [entry.name, entry.data]));
    assert(forcedEntries.map((entry) => entry.name).join(",") ===
      "wechat_cover_safe.png,heybox_cover_1x1.png,publish-report.md",
      `forced-background entries: ${forcedEntries.map((entry) => entry.name).join(",")}`);
    const forcedReport = forcedByName.get("publish-report.md").toString("utf8");
    assert(forcedReport.includes("不接受透明底"), "forced-background warning missing from report");
    assert(forcedReport.includes("安全区"), "safe-area warning missing from report");
    for (const name of ["wechat_cover_safe.png", "heybox_cover_1x1.png"]) {
      const probe = await imageProbe(page, forcedByName.get(name), [[0, 0]]);
      assert(probe.pixels[0][3] === 255, `${name} should not contain transparency`);
      assert(probe.pixels[0][0] === 255 && probe.pixels[0][1] === 0 && probe.pixels[0][2] === 0,
        `${name} should use dominant red fill, got ${JSON.stringify(probe.pixels[0])}`);
    }

    await openExport(page);
    for (const input of await page.locator("[data-publish-preset]").all()) await input.uncheck();
    await page.locator('[data-publish-preset="xiaohongshu"]').check();
    await page.locator("#export-publish-background").selectOption("transparent");
    await page.locator("#export-publish-format").selectOption("jpeg");
    await page.locator("#export-publish-alt").fill("JPEG 透明测试");
    await page.locator("#export-name").fill("jpegtest");
    const jpegDownload = await exportDownload(page);
    const jpegEntries = readStoredZip(readFileSync(await jpegDownload.path()));
    const jpegByName = new Map(jpegEntries.map((entry) => [entry.name, entry.data]));
    assert(jpegEntries.map((entry) => entry.name).join(",") === "xiaohongshu_3x4.jpg,publish-report.md",
      `jpeg entries: ${jpegEntries.map((entry) => entry.name).join(",")}`);
    const jpegBytes = jpegByName.get("xiaohongshu_3x4.jpg");
    assert(jpegBytes[0] === 0xff && jpegBytes[1] === 0xd8, "JPEG signature missing");
    const jpegProbe = await imageProbe(page, jpegBytes, [[0, 0], [1100, 1350]]);
    assert(jpegProbe.width === 1242 && jpegProbe.height === 1660, "JPEG dimensions mismatch");
    assert(jpegProbe.pixels[0][3] === 255, "JPEG corner should be opaque");
    assert(jpegProbe.pixels[0][0] > 240 && jpegProbe.pixels[0][1] > 240 && jpegProbe.pixels[0][2] > 240,
      `JPEG transparent fallback should be white, got ${JSON.stringify(jpegProbe.pixels[0])}`);
    assert(jpegProbe.pixels[1][2] > 180 && jpegProbe.pixels[1][0] < 80,
      `JPEG blue region missing: ${JSON.stringify(jpegProbe.pixels[1])}`);
    const jpegReport = jpegByName.get("publish-report.md").toString("utf8");
    assert(jpegReport.includes("JPEG") && jpegReport.includes("未内嵌 alt text"),
      "JPEG alt text manual-fill reminder missing");
    assert(jpegReport.includes("JPEG 透明测试"), "JPEG report alt text missing");
    assert(pageErrors.length === 0, `page errors during publish export: ${pageErrors.join("; ")}`);
  });

  await runStep("publish transparent mode preserves alpha and applies per-target watermark", async () => {
    const profile = {
      name: "Pix作者",
      handle: "@pix",
      homepage: "https://example.test/pix",
      license: "CC BY 4.0",
      copyright: "© 2026 Pix",
      signature: "",
    };
    await page.evaluate((value) => localStorage.setItem("pixeltool:author", JSON.stringify(value)), profile);
    await openExport(page);
    await page.locator("#export-format").selectOption("publish");
    for (const input of await page.locator("[data-publish-preset]").all()) await input.uncheck();
    await page.locator('[data-publish-preset="moments"]').check();
    await page.locator("#export-publish-background").selectOption("transparent");
    await page.locator("#export-publish-format").selectOption("png");
    await page.locator("#export-credit").check();
    await page.locator("#export-watermark").check();
    await page.locator("#export-watermark-kind").selectOption("text");
    await page.locator("#export-watermark-pos").selectOption("bl");
    await page.locator("#export-watermark-opacity").evaluate((el) => {
      el.value = "100";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.locator("#export-name").fill("water");
    const download = await exportDownload(page);
    const entries = readStoredZip(readFileSync(await download.path()));
    const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
    assert(entries.map((entry) => entry.name).join(",") === "moments_1x1.png,publish-report.md",
      `transparent entries: ${entries.map((entry) => entry.name).join(",")}`);
    const png = byName.get("moments_1x1.png");
    assertPngSize(png, 1080, 1080, "moments transparent");
    const probe = await imageProbe(page, png, [[500, 500], [10, 10]]);
    assert(probe.pixels[0][3] === 0, `transparent pixel was filled: ${JSON.stringify(probe.pixels[0])}`);
    assert(JSON.stringify(probe.pixels[1]) === "[255,0,0,255]", "red pixel missing in transparent export");
    const alphaPixels = await imageRegionHasAlpha(page, png, 0, 900, 600, 1080);
    assert(alphaPixels > 20, `watermark not visible in bottom-left transparent area (${alphaPixels})`);
    const report = byName.get("publish-report.md").toString("utf8");
    assert(report.includes("保留透明通道"), "transparent note missing from publish report");
  });

  await runStep("publish dialog fits a 390px viewport", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-format").selectOption("publish");
      assert(await page.locator("#export-publish-section").isVisible(), "publish section hidden at 390px");
      await page.locator('[data-publish-preset="wechat-cover"]').check();
      const layout = await page.evaluate(() => {
        const dialog = document.querySelector("#export-dialog .dialog");
        const section = document.querySelector("#export-publish-section");
        const presets = [...document.querySelectorAll("#export-publish-section .publish-preset")];
        const rect = dialog.getBoundingClientRect();
        return {
          viewport: innerWidth,
          docOverflow: document.documentElement.scrollWidth - innerWidth,
          dialogLeft: rect.left,
          dialogRight: rect.right,
          dialogOverflow: dialog.scrollWidth - dialog.clientWidth,
          sectionOverflow: section.scrollWidth - section.clientWidth,
          options: presets.length,
          sectionWidth: section.clientWidth,
          controls: ["#export-publish-background", "#export-publish-format", "#export-publish-alt"]
            .map((sel) => Math.round(document.querySelector(sel).getBoundingClientRect().width)),
          clipped: presets.filter((el) => {
            const r = el.getBoundingClientRect();
            return r.left < rect.left - 1 || r.right > rect.right + 1;
          }).length,
        };
      });
      assert(layout.docOverflow <= 1 && layout.dialogLeft >= -1 && layout.dialogRight <= layout.viewport + 1,
        `390px dialog overflows horizontally: ${JSON.stringify(layout)}`);
      assert(layout.dialogOverflow <= 1 && layout.sectionOverflow <= 1,
        `390px publish content overflows: ${JSON.stringify(layout)}`);
      assert(layout.options === 7 && layout.clipped === 0,
        `390px preset cards clipped: ${JSON.stringify(layout)}`);
      assert(layout.controls.every((width) => width >= layout.sectionWidth - 2),
        `390px publish controls should each take a full row: ${JSON.stringify(layout)}`);
      assert((await page.locator("#export-info").textContent()).includes("2 个平台"),
        "390px publish summary did not update");
      await page.locator("#export-cancel").click();
    } finally {
      await page.setViewportSize(previousViewport || { width: 1280, height: 800 });
    }
  });
  await page.evaluate(([prefs, author]) => {
    if (prefs === null) localStorage.removeItem("pixeltool:export");
    else localStorage.setItem("pixeltool:export", prefs);
    if (author === null) localStorage.removeItem("pixeltool:author");
    else localStorage.setItem("pixeltool:author", author);
  }, [originalPrefs, originalAuthor]);
}