import * as harness from "./harness.mjs";

const { assert, runStep, waitSession, newCanvas, saveNow, dragPixels } = harness;

async function freshPage(browser, base, viewport, options = {}) {
  const context = await browser.newContext({
    viewport,
    hasTouch: Boolean(options.touch),
    isMobile: Boolean(options.mobile),
    deviceScaleFactor: options.touch ? 2 : 1,
    serviceWorkers: "block",
  });
  await context.route("https://raw.githubusercontent.com/**", (route) => route.abort());
  const prefs = {};
  if (options.theme) prefs["pixeltool:theme"] = options.theme;
  if (options.hand) prefs["pixeltool:hand"] = options.hand;
  if (Object.keys(prefs).length) {
    await context.addInitScript((entries) => {
      try {
        for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
      } catch { /* storage blocked */ }
    }, prefs);
  }
  const errors = [];
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`pageerror: ${String(error)}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  await page.goto(`${base}/?debug=1`);
  await waitSession(page);
  await newCanvas(page, 16, 16, "Panel Capabilities");
  await page.evaluate(() => window.__setTimelineOpen(false));
  await page.waitForTimeout(180);
  return { context, page, errors };
}

function panelMetrics(page) {
  return page.evaluate(() => {
    const q = (selector) => document.querySelector(selector);
    const box = (selector) => {
      const el = typeof selector === "string" ? q(selector) : selector;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return {
        x: +rect.x.toFixed(1),
        y: +rect.y.toFixed(1),
        w: +rect.width.toFixed(1),
        h: +rect.height.toFixed(1),
        right: +rect.right.toFixed(1),
        bottom: +rect.bottom.toFixed(1),
      };
    };
    const panels = q("#panels");
    const tabs = q("#panels .panel-tabs");
    const tablist = q("#panel-tablist");
    const actions = q(".panel-tab-actions");
    const handle = q("#panel-resize");
    const canvas = window.__pt.canvasRect();
    return {
      width: innerWidth,
      height: innerHeight,
      panel: box(panels),
      tabsOverflow: tabs.scrollWidth - tabs.clientWidth,
      listOverflow: tablist.scrollWidth - tablist.clientWidth,
      actions: box(actions),
      compact: panels.dataset.compactTabs,
      activeTab: panels.dataset.activeTab,
      selected: panels.querySelector('[data-panel-tab][aria-selected="true"]')?.dataset.panelTab || null,
      visibleTabs: [...panels.querySelectorAll("[data-panel-tab]")].filter((tab) => !tab.hidden)
        .map((tab) => tab.dataset.panelTab),
      visiblePanes: [...panels.querySelectorAll("[data-panel-pane]")].filter((pane) => !pane.hidden)
        .map((pane) => pane.dataset.panelPane),
      handleDisplay: handle ? getComputedStyle(handle).display : null,
      handle: box(handle),
      handleNow: handle?.getAttribute("aria-valuenow"),
      handleMin: handle?.getAttribute("aria-valuemin"),
      handleMax: handle?.getAttribute("aria-valuemax"),
      handleOrientation: handle?.getAttribute("aria-orientation"),
      canvas: { x: +canvas.x.toFixed(1), y: +canvas.y.toFixed(1), w: +canvas.w.toFixed(1), h: +canvas.h.toFixed(1) },
      canvasLeft: +canvas.x.toFixed(1),
      canvasRight: +(canvas.x + canvas.w).toFixed(1),
      canvasCenterX: +((canvas.x + canvas.x + canvas.w) / 2).toFixed(1),
      status: box(q("#statusbar")),
      colorPin: q("#color-pin")?.getAttribute("aria-expanded"),
      resizing: document.body.classList.contains("panel-resizing"),
      panelVar: getComputedStyle(document.documentElement).getPropertyValue("--panels-w").trim(),
    };
  });
}

async function dragHandleBy(page, deltaX) {
  const box = await page.locator("#panel-resize").boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + Math.min(box.height / 2, 120);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + deltaX, y, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(60);
}

function storedHidden(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("pixeltool:panels:hidden") || "null"));
}

export async function run(ctx) {
  const { browser, base, pageErrors } = ctx;

  await runStep("panel tabs manage visibility, keep one tab, and follow fallback state", async () => {
    const { context, page, errors } = await freshPage(browser, base, { width: 1280, height: 800 }, { theme: "light" });
    try {
      const initial = await panelMetrics(page);
      assert(initial.width === 1280 && initial.panel.w === 264, `default desktop panel width should be 264, got ${initial.panel.w}`);
      assert(initial.handleDisplay !== "none", "desktop resize handle is hidden");
      assert(initial.handleMin === "216" && initial.handleMax === "288" && initial.handleNow === "264",
        `resize handle aria values mismatch: ${JSON.stringify(initial)}`);
      assert(initial.handleOrientation === "vertical", "resize handle is not a vertical separator");
      assert(initial.tabsOverflow <= 0 && initial.listOverflow <= 0,
        `desktop panel tab row overflows: ${initial.tabsOverflow}/${initial.listOverflow}`);
      assert(initial.canvasRight <= initial.panel.x - 8,
        `desktop canvas overlaps the panel: canvas right ${initial.canvasRight}, panel left ${initial.panel.x}`);
      const statusCenter = (initial.status.x + initial.status.right) / 2;
      assert(Math.abs(statusCenter - initial.canvasCenterX) <= 1.5,
        `desktop status bar is not centered with the stage/canvas: status ${statusCenter}, canvas ${initial.canvasCenterX}`);
      assert(initial.status.right <= initial.panel.x && initial.status.x >= initial.canvasLeft - 40,
        `desktop status bar crowds the panel/tool rail: ${JSON.stringify(initial.status)}`);
      assert(initial.compact === "1" && initial.activeTab === "layers" && initial.selected === "layers",
        "default desktop tab state mismatch");
      assert(initial.visibleTabs.join(",") === "layers,props,color,reference,notes",
        `default desktop tabs mismatch: ${JSON.stringify(initial.visibleTabs)}`);

      const trigger = page.locator("#panel-tabs-manage");
      await trigger.click();
      await page.waitForSelector("#panel-tabs-menu:not([hidden])");
      assert((await trigger.getAttribute("aria-expanded")) === "true", "panel tab menu trigger did not expand");
      assert(await page.locator('#panel-tabs-menu [data-panel-toggle]').count() === 5, "panel tab menu should list all registry tabs");
      const menuBox = await page.locator("#panel-tabs-menu").boundingBox();
      assert(menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= 1280 && menuBox.y + menuBox.height <= 800,
        `panel tab menu left the viewport: ${JSON.stringify(menuBox)}`);
      for (const id of ["layers", "props", "color", "reference", "notes"]) {
        assert((await page.locator(`#panel-tabs-menu [data-panel-toggle="${id}"]`).getAttribute("aria-checked")) === "true",
          `${id} tab should start checked`);
      }

      await page.locator('#panel-tabs-menu [data-panel-toggle="color"]').click();
      await page.waitForTimeout(50);
      let state = await panelMetrics(page);
      assert(!state.visibleTabs.includes("color") && state.visibleTabs.includes("layers") && state.visibleTabs.includes("reference"),
        `hiding color tab did not update tabs: ${JSON.stringify(state.visibleTabs)}`);
      assert(await page.locator("#panel-tab-color").isHidden(), "hidden color tab is still visible");
      assert(await page.locator("#panel-color").isHidden(), "hidden color pane is still visible");
      assert(state.activeTab === "layers", "hiding a background tab should keep the active tab");
      assert((await page.locator('#panel-tabs-menu [data-panel-toggle="color"]').getAttribute("aria-checked")) === "false",
        "color menu item stayed checked after hiding");
      assert((await page.locator("#panel-tabs-menu").isVisible()), "tab menu should stay open while toggling tabs");
      assert(JSON.stringify(await storedHidden(page)) === '["color"]', "hidden tab preference was not stored");

      await page.locator('#panel-tabs-menu [data-panel-toggle="layers"]').click();
      await page.waitForTimeout(50);
      await page.locator('#panel-tabs-menu [data-panel-toggle="props"]').click();
      await page.waitForTimeout(50);
      await page.locator('#panel-tabs-menu [data-panel-toggle="notes"]').click();
      await page.waitForTimeout(50);
      state = await panelMetrics(page);
      assert(state.activeTab === "reference" && state.selected === "reference",
        `hiding the active tab did not fall back to the first visible tab: ${JSON.stringify(state)}`);
      assert(await page.locator("#panel-reference").isVisible(), "fallback reference pane is not visible");
      assert(await page.locator("#panel-layers").isHidden(), "hidden layer pane is still visible");
      assert(state.visiblePanes.join(",") === "reference", `unexpected visible panes: ${state.visiblePanes}`);
      assert(state.colorPin === "false", "color pin stayed expanded after leaving the color tab");
      const lastItem = page.locator('#panel-tabs-menu [data-panel-toggle="reference"]');
      assert((await lastItem.getAttribute("aria-checked")) === "true" && (await lastItem.getAttribute("aria-disabled")) === "true",
        "last visible tab should be checked and locked");
      await lastItem.click({ force: true });
      await page.waitForTimeout(40);
      state = await panelMetrics(page);
      assert(state.visibleTabs.join(",") === "reference", `last visible tab was hidden: ${state.visibleTabs}`);
      assert(JSON.stringify(await storedHidden(page)) === '["color","layers","props","notes"]', "last-tab click mutated stored tabs");

      await page.keyboard.press("Escape");
      await page.waitForSelector("#panel-tabs-menu", { state: "hidden" });
      assert((await page.locator("#panel-tabs-manage").getAttribute("aria-expanded")) === "false", "menu trigger stayed expanded after Escape");
      assert(await page.evaluate(() => document.activeElement?.id) === "panel-tabs-manage", "Escape did not restore focus to the manage trigger");

      // Re-show color from the menu, make it active, then hide it again.
      await page.locator("#panel-tabs-manage").click();
      await page.locator('#panel-tabs-menu [data-panel-toggle="color"]').click();
      await page.keyboard.press("Escape");
      await page.locator("#panel-tab-color").click();
      await page.waitForTimeout(60);
      state = await panelMetrics(page);
      assert(state.activeTab === "color" && state.visiblePanes.join(",") === "color", "re-shown color tab did not activate");
      assert(state.colorPin === "true", "color pin should be expanded on the color tab");
      await page.locator("#panel-tabs-manage").click();
      await page.locator('#panel-tabs-menu [data-panel-toggle="color"]').click();
      await page.keyboard.press("Escape");
      state = await panelMetrics(page);
      assert(state.activeTab === "reference" && state.visibleTabs.join(",") === "reference",
        `hiding active color tab did not fall back: ${JSON.stringify(state)}`);
      assert(state.colorPin === "false", "color pin should collapse after hiding color tab");

      // The color pin must remain a working shortcut even when the color tab is hidden.
      await page.locator("#color-pin").click();
      await page.waitForTimeout(80);
      state = await panelMetrics(page);
      assert(state.visibleTabs.includes("color") && state.activeTab === "color" && state.visiblePanes.join(",") === "color",
        `color pin did not re-show/open hidden color tab: ${JSON.stringify(state)}`);
      assert(state.colorPin === "true", "color pin shortcut did not keep expanded state");
      assert(!(await storedHidden(page)).includes("color"), "color pin shortcut did not persist color tab visibility");
      assert(errors.length === 0, `panel tab menu produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });

  await runStep("panel drag snaps 216/264/288, supports keyboard, and resets on double click", async () => {
    const { context, page, errors } = await freshPage(browser, base, { width: 1280, height: 800 }, { theme: "light" });
    try {
      const initial = await panelMetrics(page);
      assert(initial.panel.w === 264, "drag baseline should be 264");

      await dragHandleBy(page, 100);
      let state = await panelMetrics(page);
      assert(state.panel.w === 216, `dragging smaller past the floor should clamp to 216, got ${state.panel.w}`);
      assert(state.handleNow === "216" && (await page.evaluate(() => localStorage.getItem("pixeltool:panels:width"))) === "216",
        "216 width was not surfaced in aria/localStorage");
      assert(state.compact === "1" && state.tabsOverflow <= 0 && state.listOverflow <= 0,
        `compact 216px panel still overflows tabs: ${JSON.stringify(state)}`);
      assert(state.canvasRight <= state.panel.x - 8, `canvas overlaps panel at 216: ${JSON.stringify(state)}`);
      assert(!state.resizing, "drag did not clear panel-resizing body class");

      await dragHandleBy(page, -34);
      state = await panelMetrics(page);
      assert(state.panel.w === 264, `dragging to 250 should snap to 264, got ${state.panel.w}`);
      assert(state.handleNow === "264" && (await page.evaluate(() => localStorage.getItem("pixeltool:panels:width"))) === "264",
        "264 snap did not persist");

      await dragHandleBy(page, -17);
      state = await panelMetrics(page);
      assert(state.panel.w === 288, `dragging to 281 should snap to 288, got ${state.panel.w}`);
      assert(state.handleNow === "288" && (await page.evaluate(() => localStorage.getItem("pixeltool:panels:width"))) === "288",
        "288 snap did not persist");
      assert(state.tabsOverflow <= 0 && state.listOverflow <= 0, "tabs overflow at 288");
      assert(state.compact === "1", "288 panel should stay compact while four tabs and layer actions are visible");

      await dragHandleBy(page, 14);
      state = await panelMetrics(page);
      assert(state.panel.w === 264, `dragging to 274 should snap back to 264, got ${state.panel.w}`);

      const handle = page.locator("#panel-resize");
      await handle.focus();
      await page.keyboard.press("ArrowLeft");
      assert((await panelMetrics(page)).panel.w === 288, "ArrowLeft on right-hand panel should widen to 288");
      await page.keyboard.press("ArrowLeft");
      assert((await panelMetrics(page)).panel.w === 288, "ArrowLeft should clamp at 288");
      await page.keyboard.press("ArrowRight");
      assert((await panelMetrics(page)).panel.w === 264, "ArrowRight should narrow to 264");
      await page.keyboard.press("ArrowRight");
      assert((await panelMetrics(page)).panel.w === 216, "ArrowRight should narrow to 216");
      await page.keyboard.press("ArrowRight");
      assert((await panelMetrics(page)).panel.w === 216, "ArrowRight should clamp at 216");
      await page.keyboard.press("End");
      state = await panelMetrics(page);
      assert(state.panel.w === 288 && state.handleNow === "288", "End should jump to 288");
      await page.keyboard.press("Home");
      state = await panelMetrics(page);
      assert(state.panel.w === 216 && state.handleNow === "216", "Home should jump to 216");
      assert((await page.evaluate(() => localStorage.getItem("pixeltool:panels:width"))) === "216", "keyboard width was not persisted");

      await handle.dblclick();
      state = await panelMetrics(page);
      assert(state.panel.w === 264 && state.handleNow === "264", "double-click did not reset width to 264");
      assert((await page.evaluate(() => localStorage.getItem("pixeltool:panels:width"))) === "264",
        "double-click reset was not persisted");
      assert(state.canvasRight <= state.panel.x - 8, `canvas overlaps panel after reset: ${JSON.stringify(state)}`);
      assert(state.panel.right <= 1280 - 16, "panel escaped the 16px right viewport margin");
      assert(errors.length === 0, `panel resize produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });

  await runStep("panel tab visibility and width survive a reload", async () => {
    const { context, page, errors } = await freshPage(browser, base, { width: 1280, height: 800 }, { theme: "light" });
    try {
      await page.locator("#panel-tabs-manage").click();
      await page.locator('#panel-tabs-menu [data-panel-toggle="color"]').click();
      await page.keyboard.press("Escape");
      const handle = page.locator("#panel-resize");
      await handle.focus();
      await page.keyboard.press("ArrowLeft");
      assert((await panelMetrics(page)).panel.w === 288, "setup width did not reach 288");
      await saveNow(page);
      await page.reload();
      await waitSession(page);
      await page.waitForTimeout(220);
      const state = await panelMetrics(page);
      assert(state.panel.w === 288, `panel width did not survive reload: ${state.panel.w}`);
      assert(state.handleNow === "288" && state.panelVar === "288px", "reloaded width aria/CSS var mismatch");
      assert(!state.visibleTabs.includes("color") && state.visibleTabs.includes("layers"),
        `hidden color tab did not survive reload: ${state.visibleTabs}`);
      assert(state.activeTab === "layers" && state.visiblePanes.join(",") === "layers",
        `reload should land on visible layers tab: ${JSON.stringify(state)}`);
      assert(state.tabsOverflow <= 0 && state.listOverflow <= 0, "reloaded tab row overflows");
      // Restore color so the shared preference baseline stays clean if reloaded again.
      await page.locator("#panel-tabs-manage").click();
      await page.locator('#panel-tabs-menu [data-panel-toggle="color"]').click();
      await page.keyboard.press("Escape");
      assert(JSON.stringify(await storedHidden(page)) === "[]", "re-shown tab did not clear stored hidden list");
      assert(errors.length === 0, `reload state produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });

  await runStep("left-hand desktop mirrors panel resize edge and key directions", async () => {
    const { context, page, errors } = await freshPage(browser, base, { width: 1280, height: 800 }, { theme: "light", hand: "left" });
    try {
      let state = await panelMetrics(page);
      assert(state.panel.x < 640 && state.panel.w === 264, `left-hand panel should sit on the left: ${JSON.stringify(state.panel)}`);
      const handleCenter = state.handle.x + state.handle.w / 2;
      assert(Math.abs(handleCenter - state.panel.right) <= 2,
        `left-hand resize handle is not on the panel's inner edge: center ${handleCenter}, panel right ${state.panel.right}`);
      assert(state.handleDisplay !== "none", "left-hand desktop resize handle is hidden");
      assert(state.canvasLeft >= state.panel.right + 8,
        `left-hand canvas overlaps panel: canvas left ${state.canvasLeft}, panel right ${state.panel.right}`);
      assert(Math.abs((state.status.x + state.status.right) / 2 - state.canvasCenterX) <= 1.5,
        "left-hand status bar is not centered with the stage/canvas");
      assert(state.status.x >= state.panel.right, "left-hand status bar overlaps the panel");

      await page.locator("#panel-tabs-manage").click();
      const menuBox = await page.locator("#panel-tabs-menu").boundingBox();
      assert(menuBox.x >= 0 && menuBox.x + menuBox.width <= 1280, `left-hand panel tab menu left viewport: ${JSON.stringify(menuBox)}`);
      await page.keyboard.press("Escape");

      await dragHandleBy(page, 24);
      state = await panelMetrics(page);
      assert(state.panel.w === 288, `left-hand dragging outward should widen to 288, got ${state.panel.w}`);
      assert(state.canvasLeft >= state.panel.right + 8,
        `left-hand canvas overlaps widened panel: canvas left ${state.canvasLeft}, panel right ${state.panel.right}`);

      const handle = page.locator("#panel-resize");
      await handle.focus();
      await page.keyboard.press("ArrowRight");
      assert((await panelMetrics(page)).panel.w === 288, "ArrowRight at 288 should clamp");
      await page.keyboard.press("ArrowLeft");
      assert((await panelMetrics(page)).panel.w === 264, "left-hand ArrowLeft should narrow to 264");
      await page.keyboard.press("ArrowLeft");
      assert((await panelMetrics(page)).panel.w === 216, "left-hand ArrowLeft should narrow to 216");
      await page.keyboard.press("ArrowRight");
      assert((await panelMetrics(page)).panel.w === 264, "left-hand ArrowRight should widen to 264");
      assert(errors.length === 0, `left-hand panel interaction produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });

  await runStep("phone drawer and fold keep panel tabs usable without a resize handle", async () => {
    {
      const { context, page, errors } = await freshPage(browser, base, { width: 390, height: 844 }, {
        touch: true, mobile: true, theme: "light",
      });
      try {
        await page.locator("#btn-menu").click();
        await page.waitForTimeout(280);
        let state = await panelMetrics(page);
        assert(state.handleDisplay === "none", "phone drawer should not expose the desktop resize handle");
        assert(state.panel.w === 312 && state.panel.x >= 0 && state.panel.right <= 390,
          `phone drawer geometry mismatch: ${JSON.stringify(state.panel)}`);
        assert(state.tabsOverflow <= 0 && state.listOverflow <= 0,
          `phone tab row overflows: ${state.tabsOverflow}/${state.listOverflow}`);
        assert(state.actions.right <= state.panel.right, "phone tab actions escaped the panel");

        await page.locator("#panel-tabs-manage").click();
        const menuBox = await page.locator("#panel-tabs-menu").boundingBox();
        assert(menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= 390 && menuBox.y + menuBox.height <= 844,
          `phone tab menu left the viewport: ${JSON.stringify(menuBox)}`);
        await page.locator('#panel-tabs-menu [data-panel-toggle="color"]').click();
        await page.locator('#panel-tabs-menu [data-panel-toggle="layers"]').click();
        await page.waitForTimeout(70);
        state = await panelMetrics(page);
        assert(state.visibleTabs.join(",") === "props,reference,notes" && state.activeTab === "props" && state.visiblePanes.join(",") === "props",
          `phone tab visibility fallback failed: ${JSON.stringify(state)}`);
        assert(await page.locator("#panel-tabs-menu").isVisible(), "phone tab menu closed while toggling");
        await page.locator("#panel-tabs-manage").click();
        assert(await page.locator("#panel-tabs-menu").isHidden(), "phone menu trigger did not close the menu");

        await page.locator("#panels-close").click();
        await page.waitForTimeout(280);
        await page.locator("#color-pin").click();
        await page.waitForTimeout(280);
        state = await panelMetrics(page);
        assert(state.visibleTabs.includes("color") && state.activeTab === "color" && state.visiblePanes.join(",") === "color",
          `phone color pin could not reopen hidden color tab: ${JSON.stringify(state)}`);
        assert(state.panel.x >= 0 && state.panel.right <= 390, "phone drawer escaped the viewport after pin reopen");
        assert(state.tabsOverflow <= 0 && state.listOverflow <= 0, "phone color tab row overflows");
        assert(errors.length === 0, `phone drawer produced page errors: ${errors.join(" | ")}`);
      } finally {
        await context.close();
      }
    }
    {
      const { context, page, errors } = await freshPage(browser, base, { width: 344, height: 820 }, {
        touch: true, mobile: true, theme: "light",
      });
      try {
        await page.locator("#btn-menu").click();
        await page.waitForTimeout(280);
        const state = await panelMetrics(page);
        assert(state.handleDisplay === "none", "fold drawer should not expose the desktop resize handle");
        assert(state.panel.w === 268, `fold drawer width changed: ${state.panel.w}`);
        assert(state.compact === "1", "fold drawer should use compact icon tabs");
        assert(state.tabsOverflow <= 0 && state.listOverflow <= 0,
          `fold tab row overflows: ${state.tabsOverflow}/${state.listOverflow}`);
        assert(state.actions.right <= state.panel.right, "fold tab actions escaped the panel");
        const labelDisplay = await page.evaluate(() => getComputedStyle(document.querySelector("#panel-tab-layers span")).display);
        assert(labelDisplay === "none", "fold compact tabs still render label text");
        const labelled = await page.locator("#panel-tab-layers").getAttribute("aria-label");
        assert(labelled === "图层", `fold compact tab lost its accessible name: ${labelled}`);
        await page.locator("#panel-tabs-manage").click();
        const menuBox = await page.locator("#panel-tabs-menu").boundingBox();
        assert(menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= 344 && menuBox.y + menuBox.height <= 820,
          `fold tab menu left the viewport: ${JSON.stringify(menuBox)}`);
        await page.keyboard.press("Escape");
        assert(errors.length === 0, `fold drawer produced page errors: ${errors.join(" | ")}`);
      } finally {
        await context.close();
      }
    }
  });

  await runStep("layer create actions sit in the layers pane footer with distinct icons", async () => {
    const { context, page, errors } = await freshPage(browser, base, { width: 1280, height: 800 }, { theme: "light" });
    try {
      const layout = await page.evaluate(() => {
        const box = (el) => {
          const rect = el.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right };
        };
        const header = document.querySelector(".panel-tab-actions");
        const footer = document.querySelector("#panel-layers .layer-list-actions");
        const manage = document.querySelector("#panel-tabs-manage");
        const add = document.querySelector("#layer-add");
        const group = document.querySelector("#layer-group-add");
        return {
          addInHeader: !!header?.querySelector("#layer-add"),
          groupInHeader: !!header?.querySelector("#layer-group-add"),
          footerOwnsActions: !!footer && footer.contains(add) && footer.contains(group),
          manageText: manage.textContent.trim(),
          manageIcon: !!manage.querySelector("svg"),
          manageLabel: manage.getAttribute("aria-label"),
          manageTitle: manage.title,
          addLabel: add.getAttribute("aria-label"),
          groupLabel: group.getAttribute("aria-label"),
          addBox: box(add),
          groupBox: box(group),
          footerBox: box(footer),
          paneBox: box(document.querySelector("#panel-layers")),
          paneBottom: document.querySelector("#panel-layers").getBoundingClientRect().bottom,
          rows: document.querySelectorAll("#layer-list .layer-row").length,
        };
      });
      assert(!layout.addInHeader && !layout.groupInHeader, "layer create actions should leave the tab header");
      assert(layout.footerOwnsActions, "layer create actions are not in the layers pane footer");
      assert(layout.manageText === "" && layout.manageIcon, "panel tab manage trigger should use an icon, not text");
      assert(layout.manageLabel === "管理面板页签" && layout.manageTitle === "管理面板页签", "manage trigger lost its accessible name");
      assert(layout.addLabel === "新增图层" && layout.groupLabel === "新建组", `layer action labels mismatch: ${layout.addLabel}/${layout.groupLabel}`);
      assert(layout.addBox.x >= layout.paneBox.x && layout.groupBox.right <= layout.paneBox.right
        && layout.groupBox.x > layout.addBox.x && layout.groupBox.y >= layout.addBox.y,
        `layer action buttons misplaced: ${JSON.stringify({ add: layout.addBox, group: layout.groupBox, pane: layout.paneBox })}`);
      assert(layout.addBox.y >= layout.footerBox.y && layout.groupBox.y >= layout.footerBox.y
        && layout.footerBox.y <= layout.paneBottom,
        "layer action bar escaped the layers pane");
      await page.locator("#layer-add").click();
      await page.waitForTimeout(60);
      assert(await page.locator("#layer-list .layer-row").count() === layout.rows + 1, "new layer icon did not add a layer");
      await page.locator("#layer-group-add").click();
      await page.waitForTimeout(60);
      assert(await page.locator("#layer-list .layer-row.group").count() === 1, "new group icon did not add a group");
      await page.locator("#panel-tab-color").click();
      assert(await page.locator("#layer-add").isHidden(), "layer actions should hide with the layers pane");
      assert(await page.locator("#panel-tabs-manage").isVisible(), "panel tab manage trigger disappeared on color tab");
      assert(errors.length === 0, `layer action layout produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });

  await runStep("props tab owns layer controls and shows live selection readout", async () => {
    const { context, page, errors } = await freshPage(browser, base, { width: 1280, height: 800 }, { theme: "light" });
    try {
      assert(await page.locator("#panel-tab-props").isVisible(), "props tab is not visible");
      assert(await page.locator("#panel-props").isHidden(), "props pane should start hidden");
      assert(await page.locator("#layer-opacity").isHidden(), "layer opacity should start in the hidden props pane");
      assert(await page.locator(".layer-reference").count() === 0, "reference footer should be removed from the layers tab");
      assert(await page.locator("#panel-tab-reference").isVisible(), "reference tab should be visible in the panel");

      await page.locator("#panel-tab-props").click();
      assert(await page.locator("#panel-props").isVisible(), "props pane did not open");
      assert(await page.locator("#layer-layers").count() === 0, "unexpected duplicate layer pane");
      assert(await page.locator("#layer-opacity").isVisible(), "opacity control is not visible in props tab");
      assert(await page.locator("#layer-parent").isVisible(), "parent control is not visible in props tab");
      assert(await page.locator("#layer-blend").isVisible(), "blend control is not visible in props tab");
      assert((await page.locator("#prop-layer-kind").textContent()) === "像素图层", "pixel layer kind missing");
      assert((await page.locator("#prop-layer-name").textContent()) === (await page.evaluate(() => JSON.parse(window.__pt.session().layers_json()).slice(-1)[0].name)),
        "props layer name does not match active layer");

      await page.locator("#layer-opacity").evaluate((el) => {
        el.value = "120";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const activeOpacity = await page.evaluate(() => {
        const layers = JSON.parse(window.__pt.session().layers_json());
        return layers.find((layer) => layer.id === window.__pt.ui.layerId)?.opacity;
      });
      assert(activeOpacity === 120, `opacity control in props tab did not update layer: ${activeOpacity}`);
      assert((await page.locator("#layer-opacity-value").textContent()) === "120", "opacity value readout did not follow slider");

      await page.locator("#panel-tab-layers").click();
      await page.locator("#layer-group-add").click();
      await page.locator("#panel-tab-props").click();
      assert((await page.locator("#prop-layer-kind").textContent()) === "图层组", "group kind missing in props tab");
      const groupName = await page.evaluate(() => JSON.parse(window.__pt.session().layers_json()).slice(-1)[0].name);
      assert((await page.locator("#prop-layer-name").textContent()) === groupName, "group name missing in props tab");

      await page.locator('[data-tool="select"]').click();
      await dragPixels(page, 2, 3, 7, 8);
      await page.waitForTimeout(60);
      assert(await page.locator("#panel-props").isVisible(), "selection switched away from props tab");
      assert(await page.locator("#prop-selection").isVisible(), "selection grid stayed hidden after selecting");
      assert(await page.locator("#prop-selection-empty").isHidden(), "empty selection hint stayed visible");
      assert((await page.locator("#prop-selection-state").textContent()) === "只读", "selection state badge mismatch");
      assert((await page.locator("#prop-sel-pos").textContent()) === "x 2 · y 3", "selection position text mismatch");
      assert((await page.locator("#prop-sel-size").textContent()) !== "—", "selection size text missing");
      const rangeText = await page.locator("#prop-sel-range").textContent();
      assert(/^x \d+–\d+ · y \d+–\d+$/.test(rangeText), `selection range text malformed: ${rangeText}`);
      assert(errors.length === 0, `props tab produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });

  await runStep("project info dialog shows read-only document facts and fits desktop and phone", async () => {
    {
      const { context, page, errors } = await freshPage(browser, base, { width: 1280, height: 800 }, { theme: "light" });
      try {
        await page.locator("#layer-group-add").click();
        await saveNow(page);
        await page.locator("#btn-more").click();
        assert((await page.locator("#more-menu .menu-label").allTextContents()).includes("工程"), "more menu is missing the 工程 group");
        await page.locator("#btn-project-info").click();
        await page.waitForTimeout(120);
        const info = page.locator("#project-info-dialog");
        assert(await info.isVisible(), "project info dialog did not open");
        const box = await page.locator("#project-info-dialog .dialog").boundingBox();
        assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= 1280 && box.y + box.height <= 800,
          `project info dialog left the viewport: ${JSON.stringify(box)}`);
        assert(box.height <= 800 * 0.86 + 2, `project info dialog is too tall: ${box.height}`);
        const text = async (selector) => (await page.locator(selector).textContent()).trim();
        assert((await text("#project-info-name")) === "Panel Capabilities", "project info name mismatch");
        assert((await text("#project-info-canvas")) === "16 × 16 px", "project info canvas mismatch");
        assert((await text("#project-info-frames")).startsWith("1 帧 · "), "project info frame line missing");
        assert((await text("#project-info-palette")) === "16 色 · RGBA（非索引色）", "project info palette mismatch");
        assert((await text("#project-info-layers")) === "2（含 1 组）", "project info layer count mismatch");
        assert((await text("#project-info-file")) === "本机工程库 · .pxproj", "project info file line mismatch");
        const modified = await text("#project-info-modified");
        assert(modified !== "—" && modified !== "尚未保存", `project info modified time missing: ${modified}`);
        assert((await text("#project-info-notes")) === "被 0 篇笔记引用 ›", "project info notes row should show a zero reference count");
        assert((await page.locator("#project-info-notes").getAttribute("aria-disabled")) === null, "notes reference row should be clickable");
        assert((await text("#project-info-autosave")).includes("自动保存"), "project info autosave policy missing");
        assert(await page.locator("#project-info-close").evaluate((el) => el === document.activeElement), "dialog did not focus close button");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(60);
        assert(await info.isHidden(), "Escape did not close project info dialog");
        await page.locator("#btn-more").click();
        await page.locator("#btn-project-info").click();
        await page.waitForTimeout(80);
        await page.mouse.click(30, 400);
        await page.waitForTimeout(60);
        assert(await info.isHidden(), "backdrop click did not close project info dialog");
        assert(errors.length === 0, `project info produced page errors: ${errors.join(" | ")}`);
      } finally {
        await context.close();
      }
    }
    {
      const { context, page, errors } = await freshPage(browser, base, { width: 390, height: 844 }, {
        touch: true, mobile: true, theme: "dark",
      });
      try {
        await page.locator("#btn-more").click();
        await page.locator("#btn-project-info").click();
        await page.waitForTimeout(140);
        const dialog = page.locator("#project-info-dialog .dialog");
        assert(await dialog.isVisible(), "phone project info dialog did not open");
        const box = await dialog.boundingBox();
        assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844,
          `phone project info dialog escaped viewport: ${JSON.stringify(box)}`);
        const overflow = await page.locator("#project-info-dialog .dialog").evaluate((el) => el.scrollWidth - el.clientWidth);
        assert(overflow <= 0, `phone project info dialog overflows horizontally: ${overflow}`);
        await page.locator("#project-info-close").click();
        await page.waitForTimeout(60);
        assert(await page.locator("#project-info-dialog").isHidden(), "phone close button did not close project info dialog");
        assert(errors.length === 0, `phone project info produced page errors: ${errors.join(" | ")}`);
      } finally {
        await context.close();
      }
    }
  });

  // Keep the shared page error collection in sync with any unexpected failures above.
  assert(pageErrors.length === 0, `shared page errors: ${pageErrors.join(" | ")}`);
}