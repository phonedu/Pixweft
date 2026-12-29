// Wide Home layout (B3 1024–1439 / B4 ≥1440, sample v2): sidebar, preview
// inspector, local-only preferences, selection/archive/multi interactions.
import * as harness from "./harness.mjs";

const { assert, runStep, waitSession, newCanvas, saveNow } = harness;

async function freshPage(browser, base, width, height, theme = "light") {
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block" });
  await context.route("https://raw.githubusercontent.com/**", (route) => route.abort());
  await context.addInitScript((t) => {
    try { localStorage.setItem("pixeltool:theme", t); } catch { /* ignore */ }
  }, theme);
  const errors = [];
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${base}/?debug=1`);
  await waitSession(page);
  return { context, page, errors };
}

async function layoutAt(page, width, height) {
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(180);
  return page.evaluate(() => {
    const cs = (selector) => getComputedStyle(document.querySelector(selector));
    const list = document.querySelector("#projects-list");
    return {
      overflow: document.documentElement.scrollWidth - innerWidth,
      libOverflow: document.querySelector("#home-lib").scrollWidth - document.querySelector("#home-lib").clientWidth,
      sidebar: cs("#home-sidebar").display,
      inspector: cs("#home-inspector").display,
      preview: document.querySelector("#projects-dialog").dataset.preview,
      toggle: cs("#home-preview-toggle").display,
      previewButton: (() => {
        const button = document.querySelector("#home-preview-toggle");
        return {
          label: button.getAttribute("aria-label") || "",
          title: button.title,
          text: button.textContent.trim(),
          icon: Boolean(button.querySelector("svg")),
        };
      })(),
      moreButton: (() => {
        const button = document.querySelector("#libMore");
        return {
          label: button.getAttribute("aria-label") || "",
          title: button.title,
          text: button.textContent.trim(),
          icon: Boolean(button.querySelector("svg")),
        };
      })(),
      inspectorHint: Boolean(document.querySelector("#home-insp-hint")),
      title: cs("#libTitle").fontSize,
      cols: getComputedStyle(list).gridTemplateColumns.split(" ").filter((x) => x && x !== "none").length,
      cards: document.querySelectorAll("#projects-list .project-item").length,
      selected: document.querySelectorAll(".project-card.is-preview-selected").length,
      newBtn: cs("#projects-new").display,
    };
  });
}

export async function run(ctx) {
  const { browser } = ctx;

  await runStep("wide home: B3 sidebar, B4 collapsible preview, local prefs, selection and multi summary", async () => {
    const { context, page, errors } = await freshPage(browser, ctx.base, 1280, 800);
    try {
      for (const name of ["晨光小镇", "林间小路", "咖啡馆"]) {
        await newCanvas(page, 16, 16, name);
        await saveNow(page);
      }
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.waitForFunction(() => document.querySelectorAll("#projects-list .project-item").length === 3);

      const at1024 = await layoutAt(page, 1024, 768);
      assert(at1024.overflow <= 1 && at1024.libOverflow <= 1, `1024 wide home overflows: ${JSON.stringify(at1024)}`);
      assert(at1024.sidebar === "flex" && at1024.inspector === "none" && at1024.toggle === "none",
        `1024 should show sidebar only: ${JSON.stringify(at1024)}`);
      assert(at1024.title === "22px" && at1024.newBtn !== "none", `1024 header/title wrong: ${JSON.stringify(at1024)}`);

      const at1440 = await layoutAt(page, 1440, 900);
      assert(at1440.sidebar === "flex" && at1440.inspector === "none" && at1440.preview === "0" && at1440.toggle !== "none",
        `1440 should default to collapsed preview: ${JSON.stringify(at1440)}`);
      assert(at1440.overflow <= 1 && at1440.libOverflow <= 1, `1440 overflows: ${JSON.stringify(at1440)}`);
      assert(at1440.previewButton.icon && at1440.previewButton.label && at1440.previewButton.title
        && !at1440.previewButton.text,
      `preview toggle should be icon-only with label/title: ${JSON.stringify(at1440.previewButton)}`);
      assert(at1440.moreButton.icon && at1440.moreButton.label && at1440.moreButton.title
        && !at1440.moreButton.text,
      `home more menu should be icon-only with label/title: ${JSON.stringify(at1440.moreButton)}`);
      assert(!at1440.inspectorHint, "preview inspector should not keep a repeated hint line");

      const at1600 = await layoutAt(page, 1600, 900);
      assert(at1600.sidebar === "flex" && at1600.inspector === "flex" && at1600.preview === "1",
        `1600 should default to expanded preview: ${JSON.stringify(at1600)}`);
      assert(at1600.cols >= 3 && at1600.cards === 3 && at1600.selected === 1,
        `1600 grid/selection wrong: ${JSON.stringify(at1600)}`);

      const at1920 = await layoutAt(page, 1920, 1080);
      assert(at1920.overflow <= 1 && at1920.libOverflow <= 1 && at1920.inspector === "flex",
        `1920 overflows or loses inspector: ${JSON.stringify(at1920)}`);

      // Preview data comes from the selected project (metadata + palette), and
      // clicking a card selects it without opening while the preview is visible.
      const inspector = await page.evaluate(() => ({
        name: document.querySelector("#home-insp-name").textContent,
        meta: [...document.querySelectorAll("#home-insp-meta .home-meta-row")].map((row) => row.textContent),
        swatches: document.querySelectorAll("#home-insp-palette .home-swatch").length,
      }));
      assert(inspector.swatches >= 8 && inspector.meta.some((row) => /画布16 × 16 px/.test(row))
        && inspector.meta.some((row) => /本机工程库 · \.pxproj/.test(row)),
        `inspector did not use real project data: ${JSON.stringify(inspector)}`);
      await page.locator("#projects-list .project-item").nth(1).locator(".project-card").click();
      await page.waitForTimeout(80);
      const afterSelect = await page.evaluate(() => ({
        open: !document.querySelector("#projects-dialog").hidden,
        name: document.querySelector("#home-insp-name").textContent,
        selected: document.querySelectorAll(".project-card.is-preview-selected").length,
      }));
      assert(afterSelect.open && afterSelect.name === "林间小路" && afterSelect.selected === 1,
        `single click should select preview: ${JSON.stringify(afterSelect)}`);

      // Collapse/expand preference persists locally and reflows grid/inspector.
      await page.locator("#home-insp-close").click();
      await page.waitForTimeout(100);
      const closed = await page.evaluate(() => ({
        preview: document.querySelector("#projects-dialog").dataset.preview,
        inspector: getComputedStyle(document.querySelector("#home-inspector")).display,
        pref: localStorage.getItem("pixeltool:library:preview"),
        pressed: document.querySelector("#home-preview-toggle").getAttribute("aria-pressed"),
      }));
      assert(closed.preview === "0" && closed.inspector === "none" && closed.pref === "0" && closed.pressed === "false",
        `closing preview wrong: ${JSON.stringify(closed)}`);
      await page.locator("#home-preview-toggle").click();
      await page.waitForTimeout(100);
      assert(await page.evaluate(() => document.querySelector("#projects-dialog").dataset.preview === "1"
        && getComputedStyle(document.querySelector("#home-inspector")).display === "flex"
        && localStorage.getItem("pixeltool:library:preview") === "1"), "preview toggle did not reopen/persist");

      // Double click opens the project from the wide card.
      await page.locator("#projects-list .project-item").nth(1).locator(".project-card").dblclick();
      await page.waitForFunction(() => document.querySelector("#projects-dialog").hidden, undefined, { timeout: 10000 });
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.waitForTimeout(160);

      // Sidebar archive filter + empty state; multi-select inspector summary.
      await page.locator('#home-sidebar .home-nav-item[data-folder="archive"]').click();
      await page.waitForFunction(() => /归档是空的/.test(document.querySelector("#projects-list").textContent));
      await page.locator('#home-sidebar .home-nav-item[data-folder="all"]').click();
      await page.waitForFunction(() => document.querySelectorAll("#projects-list .project-item").length === 3);
      await page.locator("#libMore").click();
      await page.locator('#library-menu [data-libact="select"]').click();
      await page.locator("#projects-list .hc-check").nth(0).click();
      await page.locator("#projects-list .hc-check").nth(1).click();
      await page.waitForTimeout(100);
      const multi = await page.evaluate(() => ({
        visible: !document.querySelector("#home-insp-multi").hidden,
        title: document.querySelector("#home-multi-title").textContent,
        thumbs: document.querySelectorAll("#home-multi-thumbs .home-multi-thumb").length,
        openHidden: document.querySelector("#home-insp-open").hidden,
        selbar: getComputedStyle(document.querySelector("#selBar")).display,
        overflow: document.documentElement.scrollWidth - innerWidth,
      }));
      assert(multi.visible && multi.title === "已选 2 个工程" && multi.thumbs === 2
        && multi.openHidden && multi.selbar === "flex" && multi.overflow <= 1,
        `wide multi-select inspector wrong: ${JSON.stringify(multi)}`);
      await page.locator("#selDone").click();

      // Dark theme at B4 stays inside the viewport.
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      const dark = await layoutAt(page, 1680, 950);
      assert(dark.overflow <= 1 && dark.libOverflow <= 1 && dark.inspector === "flex",
        `dark wide home overflows: ${JSON.stringify(dark)}`);
      assert(errors.length === 0, `wide home produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });
}
