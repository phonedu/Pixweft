import * as harness from "./harness.mjs";

const { assert, runStep, waitSession, newCanvas, saveNow } = harness;

function measure(page, selectors) {
  return page.evaluate((map) => {
    const out = {};
    for (const [key, sel] of Object.entries(map)) {
      const el = document.querySelector(sel);
      if (!el) {
        out[key] = null;
        continue;
      }
      const cs = getComputedStyle(el);
      out[key] = {
        size: parseFloat(cs.fontSize),
        weight: Number(cs.fontWeight),
        lineHeight: parseFloat(cs.lineHeight),
        tracking: cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing),
        color: cs.color,
        text: (el.textContent || "").trim().slice(0, 32),
      };
    }
    return out;
  }, selectors);
}

function tokenColor(page, token) {
  return page.evaluate((name) => {
    const probe = document.createElement("span");
    probe.style.color = `var(--${name})`;
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, token);
}

function close(actual, expected, tolerance = 0.06) {
  return Math.abs(actual - expected) <= tolerance;
}

function assertRole(actual, expected, label) {
  assert(actual !== null, `${label} is missing`);
  assert(actual.size === expected.size && actual.weight === expected.weight
    && close(actual.lineHeight, expected.lineHeight)
    && (expected.tracking === undefined || close(actual.tracking, expected.tracking, 0.011)),
  `${label} typography mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

export async function run(ctx) {
  const { browser, base, pageErrors } = ctx;
  const tctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p = await tctx.newPage();
  p.on("pageerror", (error) => pageErrors.push(String(error)));
  await tctx.route("https://raw.githubusercontent.com/**", (route) => route.abort());

  try {
    await runStep("title hierarchy matches the agreed scale on desktop light and narrow dark", async () => {
      await p.goto(`${base}/?debug=1`);
      await waitSession(p);
      await newCanvas(p, 32, 32, "Typography");
      await saveNow(p);
      await p.locator("#btn-home").click();
      await p.waitForSelector("#projects-dialog:not([hidden])");
      await p.waitForSelector(".project-item .hcard");
      await p.evaluate(() => localStorage.setItem("pixeltool:theme", "light"));
      await p.goto(`${base}/`);
      await p.waitForSelector("#projects-dialog:not([hidden])");
      await p.waitForSelector(".project-item .hcard");
      await p.waitForTimeout(100);
      const cardId = await p.locator(".project-item").first().getAttribute("data-id");

      const desktopTheme = await p.evaluate(() => document.documentElement.dataset.theme);
      assert(desktopTheme === "light", `desktop theme should resolve light: ${desktopTheme}`);
      const desktopHome = await measure(p, {
        title: "#libTitle",
        card: ".hcard .project-name",
      });
      assertRole(desktopHome.title,
        { size: 22, weight: 600, lineHeight: 22 * 1.3, tracking: 0 },
        "wide home title");
      assertRole(desktopHome.card,
        { size: 14, weight: 600, lineHeight: 14 * 1.35 },
        "desktop project card title");

      await p.locator("#gallery-settings").click();
      await p.waitForSelector("#settings-dialog:not([hidden])");
      await p.waitForTimeout(80);
      const desktopSettings = await measure(p, {
        head: "#settings-dialog .settings-panel.on .settings-page-head h1",
        headDesc: "#settings-dialog .settings-panel.on .settings-page-head p",
        section: "#settings-dialog .settings-panel.on .settings-section",
        sectionDesc: "#settings-dialog .settings-panel.on .settings-section-desc",
        theme: "#settings-dialog .theme-copy b",
        rowTitle: "#settings-dialog .settings-panel.on .settings-row-copy > span",
        rowDesc: "#settings-dialog .settings-panel.on .settings-row-copy > small",
      });
      const lightPrimary = await tokenColor(p, "text-primary");
      const lightTertiary = await tokenColor(p, "text-tertiary");
      assertRole(desktopSettings.head,
        { size: 20, weight: 600, lineHeight: 20 * 1.3 },
        "desktop settings page heading");
      assertRole(desktopSettings.section,
        { size: 13, weight: 600, lineHeight: 13 * 1.4, tracking: 13 * 0.04 },
        "desktop settings section");
      assert(desktopSettings.theme?.size === 14 && desktopSettings.theme?.weight === 600,
        `desktop theme card title should be 14px: ${JSON.stringify(desktopSettings.theme)}`);
      assertRole(desktopSettings.rowTitle,
        { size: 15, weight: 600, lineHeight: 15 * 1.3 },
        "desktop settings row title");
      assert(desktopSettings.rowTitle?.color === lightPrimary,
        `desktop settings row title must use text-primary: ${JSON.stringify(desktopSettings.rowTitle)}`);
      assertRole(desktopSettings.rowDesc,
        { size: 12, weight: 400, lineHeight: 12 * 1.4 },
        "desktop settings row description");
      assert(desktopSettings.rowDesc?.color === lightTertiary,
        `desktop settings row description must use text-tertiary: ${JSON.stringify(desktopSettings.rowDesc)}`);
      assertRole(desktopSettings.sectionDesc,
        { size: 12, weight: 400, lineHeight: 12 * 1.5 },
        "desktop settings section description");
      assert(desktopSettings.sectionDesc?.color === lightTertiary,
        `desktop settings section description must use text-tertiary: ${JSON.stringify(desktopSettings.sectionDesc)}`);
      assert(desktopSettings.headDesc?.color === lightTertiary,
        `desktop settings page heading note must use text-tertiary: ${JSON.stringify(desktopSettings.headDesc)}`);
      assert(desktopSettings.rowTitle?.color !== desktopSettings.rowDesc?.color,
        "settings row title and description must not share one text colour");
      await p.locator("#settings-close").click();
      await p.waitForFunction(() => document.querySelector("#settings-dialog").hidden);

      await p.locator("#projects-new").click();
      await p.waitForSelector("#new-dialog:not([hidden])");
      const desktopDialog = await measure(p, { title: "#new-dialog h2" });
      assertRole(desktopDialog.title,
        { size: 20, weight: 600, lineHeight: 20 * 1.3 },
        "desktop dialog title");
      await p.locator("#new-cancel").click();
      await p.waitForFunction(() => document.querySelector("#new-dialog").hidden);

      await p.locator(`.project-item[data-id="${cardId}"] .project-card`).click();
      await p.waitForFunction(
        (id) => document.querySelector("#projects-dialog").hidden
          && localStorage.getItem("pixeltool:last") === id
          && document.querySelector("#doc-name").value === "Typography",
        cardId,
        { timeout: 10000 }
      );
      await p.waitForSelector(".doc-tab.active");
      const desktopEditor = await measure(p, {
        tab: ".doc-tab.active",
        tabName: ".doc-tab.active .name",
        panel: '.panel-tab[aria-selected="true"]',
      });
      assertRole(desktopEditor.tab,
        { size: 13, weight: 400, lineHeight: 13 * 1.4 },
        "desktop editor doc tab");
      assert(desktopEditor.tabName?.weight === 600,
        `active doc tab name should be semibold: ${JSON.stringify(desktopEditor.tabName)}`);
      assertRole(desktopEditor.panel,
        { size: 12, weight: 500, lineHeight: 12 * 1.4 },
        "desktop panel tab label");

      await p.locator("#btn-home").click();
      await p.waitForSelector("#projects-dialog:not([hidden])");
      await p.waitForSelector(".project-item .hcard");
      await p.setViewportSize({ width: 390, height: 844 });
      await p.evaluate(() => {
        localStorage.setItem("pixeltool:theme", "dark");
        document.documentElement.dataset.theme = "dark";
      });
      await p.waitForSelector(".project-item .hcard");
      await p.waitForTimeout(100);

      const narrowTheme = await p.evaluate(() => document.documentElement.dataset.theme);
      assert(narrowTheme === "dark", `narrow theme should resolve dark: ${narrowTheme}`);
      const narrowHome = await measure(p, {
        title: "#libTitle",
        hero: "#home-hero-name",
        card: ".hcard .project-name",
      });
      assertRole(narrowHome.title,
        { size: 28, weight: 600, lineHeight: 28 * 1.2, tracking: 0 },
        "narrow home title");
      assertRole(narrowHome.hero,
        { size: 15, weight: 600, lineHeight: 15 * 1.3 },
        "narrow continue-drawing hero title");
      assertRole(narrowHome.card,
        { size: 14, weight: 600, lineHeight: 14 * 1.35 },
        "narrow project card title");
      const narrowOverflow = await p.evaluate(() => ({
        page: document.documentElement.scrollWidth - innerWidth,
        head: document.querySelector(".lib-head").scrollWidth - document.querySelector(".lib-head").clientWidth,
      }));
      assert(narrowOverflow.page <= 1 && narrowOverflow.head <= 1,
        `narrow home overflows horizontally: ${JSON.stringify(narrowOverflow)}`);

      await p.locator('#home-nav [data-home-tab="settings"]').click();
      await p.waitForSelector("#settings-dialog:not([hidden])");
      await p.waitForTimeout(80);
      const mobileList = await measure(p, { title: "#settings-title" });
      assertRole(mobileList.title,
        { size: 20, weight: 600, lineHeight: 20 * 1.3 },
        "mobile settings list title");
      await p.locator('#settings-nav-list [data-settings-cat="appearance"]').click();
      await p.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "1");
      await p.waitForTimeout(360);
      const mobileDetail = await measure(p, {
        title: "#settings-title",
        section: "#settings-dialog .settings-panel.on .settings-section",
        theme: "#settings-dialog .theme-copy b",
        rowTitle: "#settings-dialog .settings-panel.on .settings-row-copy > span",
        rowDesc: "#settings-dialog .settings-panel.on .settings-row-copy > small",
        sectionDesc: "#settings-dialog .settings-panel.on .settings-section-desc",
      });
      const darkTertiary = await tokenColor(p, "text-tertiary");
      assertRole(mobileDetail.title,
        { size: 20, weight: 600, lineHeight: 20 * 1.3 },
        "mobile settings detail title");
      assertRole(mobileDetail.section,
        { size: 13, weight: 600, lineHeight: 13 * 1.4, tracking: 13 * 0.04 },
        "mobile settings section");
      assert(mobileDetail.theme?.size === 14 && mobileDetail.theme?.weight === 600,
        `mobile theme card title should be 14px: ${JSON.stringify(mobileDetail.theme)}`);
      assert(mobileDetail.rowTitle?.weight === 600,
        `mobile settings row title should be semibold: ${JSON.stringify(mobileDetail.rowTitle)}`);
      assertRole(mobileDetail.rowDesc,
        { size: 12, weight: 400, lineHeight: 12 * 1.4 },
        "mobile settings row description");
      assert(mobileDetail.rowDesc?.color === darkTertiary,
        `mobile settings row description must use text-tertiary: ${JSON.stringify(mobileDetail.rowDesc)}`);
      assert(mobileDetail.sectionDesc?.size === 12 && mobileDetail.sectionDesc?.color === darkTertiary,
        `mobile settings section description must stay small and tertiary: ${JSON.stringify(mobileDetail.sectionDesc)}`);
      const detailOverflow = await p.evaluate(() => {
        const content = document.querySelector("#settings-dialog .settings-content");
        return content.scrollWidth - content.clientWidth;
      });
      assert(detailOverflow <= 1, `mobile settings detail overflows horizontally by ${detailOverflow}px`);

      await p.locator('#home-nav [data-home-tab="home"]').click();
      await p.waitForFunction(() => document.querySelector("#settings-dialog").hidden);
      await p.locator('#home-nav [data-home-tab="new"]').click();
      await p.waitForSelector("#new-dialog:not([hidden])");
      const mobileDialog = await measure(p, { title: "#new-dialog h2" });
      assertRole(mobileDialog.title,
        { size: 20, weight: 600, lineHeight: 20 * 1.3 },
        "mobile dialog title");
      await p.locator("#new-cancel").click();
      await p.waitForFunction(() => document.querySelector("#new-dialog").hidden);

      await p.locator(`.project-item[data-id="${cardId}"] .project-card`).click();
      await p.waitForFunction(
        (id) => document.querySelector("#projects-dialog").hidden
          && localStorage.getItem("pixeltool:last") === id
          && document.querySelector("#doc-name").value === "Typography",
        cardId,
        { timeout: 10000 }
      );
      await p.waitForSelector(".doc-tab.active");
      const mobileEditor = await measure(p, {
        tab: ".doc-tab.active",
        tabName: ".doc-tab.active .name",
      });
      assertRole(mobileEditor.tab,
        { size: 13, weight: 400, lineHeight: 13 * 1.4 },
        "mobile editor doc tab");
      assert(mobileEditor.tabName?.weight === 600,
        `mobile active doc tab name should be semibold: ${JSON.stringify(mobileEditor.tabName)}`);
    });
  } finally {
    await tctx.close();
  }
}