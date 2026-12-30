// UI regression checks: Home rename targets, menu Esc handling, modal
// focus scopes, panel inert/focus, card semantics and coarse touch targets.
import * as harness from "./harness.mjs";

const { assert, runStep, waitSession, newCanvas, saveNow, selectToolMode, dragPixels } = harness;

async function freshPage(browser, base, viewport, options = {}) {
  const context = await browser.newContext({
    viewport,
    hasTouch: Boolean(options.touch),
    isMobile: Boolean(options.mobile),
    deviceScaleFactor: options.touch ? 2 : 1,
    serviceWorkers: "block",
  });
  await context.route("https://raw.githubusercontent.com/**", (route) => route.abort());
  const errors = [];
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`pageerror: ${String(error)}`));
  await page.goto(`${base}/?debug=1`);
  await waitSession(page);
  return { context, page, errors };
}

async function waitForState(page, check, label, arg = undefined, timeout = 10000) {
  try {
    await page.waitForFunction(check, arg, { timeout });
  } catch {
    throw new Error(`timed out waiting for ${label}`);
  }
}

async function openHome(page) {
  if (await page.evaluate(() => !document.querySelector("#projects-dialog").hidden)) return;
  await page.locator("#btn-home").click();
  await page.waitForSelector("#projects-dialog:not([hidden])");
  await waitForState(page, () => {
    const dialog = document.querySelector("#projects-dialog");
    return Boolean(dialog && !dialog.hidden && dialog.contains(document.activeElement));
  }, "home gallery open with focus");
}

async function cardMenu(page, selector) {
  const card = page.locator(".project-item").filter({ hasText: selector });
  await card.locator(".project-menu-btn").click();
  await page.waitForSelector("#projects-list .project-menu:not([hidden])");
  return card;
}

export async function run(ctx) {
  const { browser, base } = ctx;

  await runStep("home fixes: rename hits its own tab, Esc/focus/chip/card semantics and radio move dialog", async () => {
    const { context, page, errors } = await freshPage(browser, base, { width: 1280, height: 800 });
    try {
      await newCanvas(page, 8, 8, "ui-alpha");
      await saveNow(page);
      await newCanvas(page, 8, 8, "ui-beta");
      await saveNow(page);
      // Open alpha in a second tab, then switch back to beta so alpha is a
      // background tab when Home renames it.
      await openHome(page);
      const betaId = await page.locator(".project-item").filter({ hasText: "ui-beta" }).getAttribute("data-id");
      const alphaId = await page.locator(".project-item").filter({ hasText: "ui-alpha" }).getAttribute("data-id");
      await page.locator(".project-item").filter({ hasText: "ui-alpha" }).locator(".project-card").click();
      await page.waitForFunction((id) => window.__pt.session()?.project_id() === id && window.__pt.docs().length === 2, alphaId);
      await openHome(page);
      await page.locator(".project-item").filter({ hasText: "ui-beta" }).locator(".project-card").click();
      await page.waitForFunction((id) => window.__pt.session()?.project_id() === id, betaId);
      await openHome(page);
      const alpha = page.locator(".project-item").filter({ hasText: "ui-alpha" });
      assert(alphaId, "alpha card id missing");
      // Cards are no longer role=button; the title is the real open button.
      assert(await alpha.locator(".project-card").getAttribute("role") === null,
        "project card should not expose a nested role=button");
      assert((await alpha.locator("button.project-name").count()) === 1,
        "project title is not a native button");

      // U2: Esc in the card menu closes only the menu, keeps Home open and
      // returns focus to the trigger.
      await cardMenu(page, "ui-beta");
      await page.keyboard.press("Escape");
      await waitForState(page, () => !document.querySelector("#projects-list .project-menu:not([hidden])"),
        "card menu closed by Esc");
      assert(await page.locator("#projects-dialog").isVisible(), "Esc closed Home with the card menu");
      await waitForState(page, () => Boolean(document.activeElement?.matches(".project-item .project-menu-btn")),
        "card menu Esc restored focus to trigger");
      assert(await page.locator(".project-item").filter({ hasText: "ui-beta" })
        .locator(".project-menu-btn").evaluate((el) => el === document.activeElement), "Esc did not restore menu focus");

      // U1: renaming a background project tab must not rename the active tab.
      await cardMenu(page, "ui-alpha");
      await alpha.locator('.project-menu:not([hidden]) .project-action').filter({ hasText: "改名" }).click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-name").fill("ui-alpha-renamed");
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(
        (id) => [...document.querySelectorAll(".project-item")]
          .some((item) => item.dataset.id === id && item.textContent.includes("ui-alpha-renamed")),
        alphaId,
        { timeout: 10000 }
      );
      const names = await page.evaluate(() => window.__pt.docs().map((doc) => doc.name));
      assert(names.includes("ui-alpha-renamed"), `renamed doc missing: ${JSON.stringify(names)}`);
      assert(names.includes("ui-beta"), `active background tab was renamed: ${JSON.stringify(names)}`);

      // U6: checkbox toggle keeps keyboard focus; the check button remains.
      const check = page.locator(".project-item").filter({ hasText: "ui-beta" }).locator(".hc-check");
      await check.focus();
      await check.click();
      await waitForState(page, () => document.activeElement?.classList.contains("hc-check") === true,
        "checkbox toggle kept focus");
      assert(await page.evaluate(() => document.activeElement?.classList.contains("hc-check")),
        "checkbox toggle dropped focus to body");
      await page.locator("#selDone").click();

      // U6: category navigation re-render keeps focus on the selected entry.
      const navArchive = page.locator('#home-sidebar .home-nav-item[data-folder="archive"]');
      await navArchive.click();
      await waitForState(page, () =>
        document.querySelector('#home-sidebar .home-nav-item[data-folder="archive"]') === document.activeElement,
      "sidebar folder click kept focus");
      assert(await page.locator('#home-sidebar .home-nav-item[data-folder="archive"]')
        .evaluate((el) => el === document.activeElement), "sidebar folder click dropped focus");
      await page.locator('#home-sidebar .home-nav-item[data-folder="all"]').click();

      // U8/U3: category move dialog is a real modal radiogroup; arrows move
      // focus, Esc closes the dialog without closing Home or clearing focus.
      await cardMenu(page, "ui-beta");
      await page.locator('#projects-list .project-menu:not([hidden]) .project-action').filter({ hasText: "分类标签" }).click();
      await page.waitForSelector("#library-move-dialog:not([hidden])");
      await waitForState(page, () => {
        const dialog = document.querySelector("#library-move-dialog");
        return Boolean(dialog && !dialog.hidden
          && document.querySelectorAll("#library-move-list [role='radio']").length >= 1
          && dialog.contains(document.activeElement));
      }, "category move dialog open with focus");
      const radio = await page.evaluate(() => {
        const list = document.querySelector("#library-move-list");
        const items = [...list.querySelectorAll('[role="radio"]')];
        return {
          role: list.getAttribute("role"),
          count: items.length,
          checked: items.filter((item) => item.getAttribute("aria-checked") === "true").length,
          tabbable: items.filter((item) => item.tabIndex === 0).length,
          appInert: document.querySelector("#app").inert,
          modal: document.querySelector("#library-move-dialog").contains(document.activeElement),
          focusTabbable: document.activeElement?.tabIndex === 0,
        };
      });
      assert(radio.role === "radiogroup" && radio.count >= 1 && radio.checked === 1 && radio.tabbable === 1,
        `move dialog radio semantics wrong: ${JSON.stringify(radio)}`);
      assert(radio.appInert && radio.modal && radio.focusTabbable,
        `move dialog modal state wrong: ${JSON.stringify(radio)}`);
      // Add a second category so arrow-key roving has somewhere to move.
      await page.locator("#library-move-new").click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await waitForState(page, () => document.activeElement?.id === "project-action-name",
        "new-category dialog kept focus");
      assert(await page.evaluate(() => document.activeElement?.id === "project-action-name"),
        "new-category dialog lost focus to the closing move dialog");
      await page.locator("#project-action-name").fill("测试分类");
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(() => document.querySelector("#project-action-dialog").hidden);
      await cardMenu(page, "ui-beta");
      await page.locator('#projects-list .project-menu:not([hidden]) .project-action').filter({ hasText: "分类标签" }).click();
      await page.waitForSelector("#library-move-dialog:not([hidden])");
      await waitForState(page, () => Boolean(document.activeElement?.dataset?.cat),
        "move dialog focused a category radio");
      const beforeArrow = await page.evaluate(() => document.activeElement?.dataset?.cat || "");
      await page.keyboard.press("ArrowDown");
      await waitForState(page, (previous) => document.activeElement?.dataset?.cat
        && document.activeElement.dataset.cat !== previous, "arrow key moved radio focus", beforeArrow);
      const afterArrow = await page.evaluate(() => document.activeElement?.dataset?.cat || "");
      assert(afterArrow && afterArrow !== beforeArrow, "arrow keys did not move radio focus");
      await page.keyboard.press("Escape");
      await waitForState(page, () => {
        const dialog = document.querySelector("#library-move-dialog");
        const home = document.querySelector("#projects-dialog");
        return Boolean(dialog && dialog.hidden && home && !home.hidden);
      }, "move dialog closed with Home open");
      assert(await page.locator("#library-move-dialog").isHidden(), "Esc did not close move dialog");
      assert(await page.locator("#projects-dialog").isVisible(), "Esc on move dialog closed Home");
      assert(errors.length === 0, `home fixes produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });

  await runStep("editor fixes: panels inert, layer menu Esc, project info modal focus and menu Esc keeps selection", async () => {
    const { context, page, errors } = await freshPage(browser, base, { width: 1280, height: 800 });
    try {
      await newCanvas(page, 16, 16, "ui-editor");
      await saveNow(page);
      await page.evaluate(() => window.__setTimelineOpen(false));
      await waitForState(page, () => !document.querySelector("#timeline").classList.contains("open"),
        "timeline collapsed");

      // U5: collapsing the desktop drawer removes it from tab order and returns
      // focus to the menu button.
      assert(!(await page.evaluate(() => document.querySelector("#panels").inert)),
        "open panels should not be inert");
      await page.locator("#btn-menu").click();
      await waitForState(page, () => {
        const panels = document.querySelector("#panels");
        return Boolean(panels && panels.inert && panels.getAttribute("aria-hidden") === "true");
      }, "panels collapsed and inert");
      const closed = await page.evaluate(() => ({
        inert: document.querySelector("#panels").inert,
        ariaHidden: document.querySelector("#panels").getAttribute("aria-hidden"),
      }));
      assert(closed.inert && closed.ariaHidden === "true",
        `collapsed panels state wrong: ${JSON.stringify(closed)}`);
      await page.locator("#btn-menu").click();
      await waitForState(page, () => !document.querySelector("#panels").inert, "panels reopened");
      assert(!(await page.evaluate(() => document.querySelector("#panels").inert)), "reopened panels stayed inert");

      // U7: layer menu Escape closes the menu and returns focus; it must not
      // fall through to the selection-clearing path.
      await page.locator(".layer-row .more").first().click();
      await page.waitForSelector(".layer-menu");
      await page.keyboard.press("Escape");
      await waitForState(page, () => !document.querySelector(".layer-menu")
        && document.activeElement === document.querySelector(".layer-row .more"),
      "layer menu closed and focus restored");
      assert((await page.locator(".layer-menu").count()) === 0, "Esc did not close layer menu");
      assert(await page.locator(".layer-row .more").first().evaluate((el) => el === document.activeElement),
        "layer menu Esc did not restore focus to trigger");

      // U7: panel tabs menu Escape is captured before the editor handler.
      await selectToolMode(page, "select-ellipse", "new");
      await dragPixels(page, 2, 2, 4, 4);
      assert(await page.evaluate(() => Boolean(window.__pt.ui.selection)), "test selection was not created");
      await page.locator("#panel-tabs-manage").click();
      await page.waitForSelector("#panel-tabs-menu:not([hidden])");
      await page.keyboard.press("Escape");
      await waitForState(page, () => {
        const menu = document.querySelector("#panel-tabs-menu");
        return !menu || menu.hidden;
      }, "panel tabs menu closed");
      assert((await page.locator("#panel-tabs-menu").count()) === 0 || await page.locator("#panel-tabs-menu").isHidden(),
        "Esc did not close panel tabs menu");
      assert(await page.evaluate(() => Boolean(window.__pt.ui.selection)),
        "panel tabs menu Esc fell through and cleared the selection");

      // U8: project info dialog joins the modal stack (inert + trap + restore).
      await page.locator("#btn-more").click();
      await page.locator("#btn-project-info").click();
      await page.waitForSelector("#project-info-dialog:not([hidden])");
      await waitForState(page, () => {
        const dialog = document.querySelector("#project-info-dialog");
        return Boolean(dialog && !dialog.hidden && document.querySelector("#app").inert
          && dialog.contains(document.activeElement));
      }, "project info modal open with focus");
      const info = await page.evaluate(() => ({
        appInert: document.querySelector("#app").inert,
        inside: document.querySelector("#project-info-dialog").contains(document.activeElement),
      }));
      assert(info.appInert && info.inside, `project info modal state wrong: ${JSON.stringify(info)}`);
      for (let i = 0; i < 6; i += 1) await page.keyboard.press("Tab");
      assert(await page.evaluate(() => document.querySelector("#project-info-dialog").contains(document.activeElement)),
        "Tab escaped the project info dialog");
      await page.keyboard.press("Escape");
      await waitForState(page, () => {
        const dialog = document.querySelector("#project-info-dialog");
        return Boolean(dialog && dialog.hidden && !document.querySelector("#app").inert);
      }, "project info closed and app no longer inert");
      assert(await page.locator("#project-info-dialog").isHidden(), "Esc did not close project info dialog");
      await waitForState(page, () => document.activeElement?.id === "btn-more",
        "project info close restored focus to more button");
      const afterInfo = await page.evaluate(() => ({
        appInert: document.querySelector("#app").inert,
        focus: document.activeElement?.id || "",
      }));
      assert(!afterInfo.appInert, "editor stayed inert after project info closed");
      assert(afterInfo.focus === "btn-more", `project info close did not restore focus: ${JSON.stringify(afterInfo)}`);
      assert(errors.length === 0, `editor fixes produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });

  await runStep("mobile fixes: capsule joins modal focus scope and props/reference controls meet 44px", async () => {
    const { context, page, errors } = await freshPage(browser, base, { width: 390, height: 844 }, { touch: true, mobile: true });
    try {
      await newCanvas(page, 16, 16, "ui-mobile");
      await page.evaluate(() => window.__setTimelineOpen(false));
      await page.locator("#btn-menu").click();
      await page.waitForSelector("#panels.open");
      await page.locator("#panels-close").focus();
      await page.locator("#panels-close").click();
      await waitForState(page, () => document.activeElement?.id === "btn-menu",
        "phone drawer close restored focus to panel toggle");
      assert(await page.evaluate(() => document.activeElement?.id === "btn-menu"),
        "closing the phone drawer did not return focus to the panel toggle");
      await page.locator("#btn-menu").click();
      await page.waitForSelector("#panels.open");
      await page.locator('#panel-tab-props').click();
      const propsHeights = await page.evaluate(() => [
        ...document.querySelectorAll("#panel-props select, #panel-props input[type=range]"),
      ].filter((el) => el.offsetParent !== null).map((el) => el.getBoundingClientRect().height));
      assert(propsHeights.length >= 3 && propsHeights.every((h) => h >= 44),
        `props touch targets below 44: ${JSON.stringify(propsHeights)}`);
      await page.locator('#panel-tab-reference').click();
      const refHeights = await page.evaluate(() => [
        ...document.querySelectorAll("#panel-reference button, #panel-reference input[type=range]"),
      ].filter((el) => el.offsetParent !== null).map((el) => el.getBoundingClientRect().height));
      assert(refHeights.length >= 3 && refHeights.every((h) => h >= 44),
        `reference touch targets below 44: ${JSON.stringify(refHeights)}`);
      await page.locator("#panels-close").click();
      await openHome(page);
      const home = await page.evaluate(() => ({
        navInert: document.querySelector("#home-nav").inert,
        modal: document.querySelector("#projects-dialog").getAttribute("aria-modal"),
      }));
      assert(!home.navInert && home.modal === "false", `narrow Home modal/capsule wrong: ${JSON.stringify(home)}`);
      let reachedNav = false;
      for (let i = 0; i < 40 && !reachedNav; i += 1) {
        await page.keyboard.press("Tab");
        reachedNav = await page.evaluate(() => document.querySelector("#home-nav").contains(document.activeElement));
      }
      assert(reachedNav, "Tab never reached the mobile capsule inside Home");
      await page.locator('#home-nav [data-home-tab="settings"]').click();
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await waitForState(page, () => {
        const dialog = document.querySelector("#settings-dialog");
        return Boolean(dialog && !dialog.hidden && dialog.contains(document.activeElement));
      }, "settings opened with focus");
      const settings = await page.evaluate(() => ({
        navInert: document.querySelector("#home-nav").inert,
        modal: document.querySelector("#settings-dialog").getAttribute("aria-modal"),
      }));
      assert(!settings.navInert && settings.modal === "false",
        `narrow Settings modal/capsule wrong: ${JSON.stringify(settings)}`);
      // Keyboard-only close via the capsule Home entry.
      await page.locator('#home-nav [data-home-tab="home"]').focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector("#settings-dialog").hidden);
      assert(await page.locator("#projects-dialog").isVisible(), "capsule Home did not close Settings");
      assert(errors.length === 0, `mobile fixes produced page errors: ${errors.join(" | ")}`);
    } finally {
      await context.close();
    }
  });
}
