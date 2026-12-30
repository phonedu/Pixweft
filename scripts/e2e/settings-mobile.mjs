import * as harness from "./harness.mjs";

const { assert, runStep } = harness;

const KEYS = {
  title: "#settings-title",
  shell: "#settings-shell",
  nav: "#settings-dialog .settings-nav",
  content: "#settings-dialog .settings-content",
};

function openCapsuleSettings(page) {
  return page.locator('#home-nav [data-home-tab="settings"]').click();
}

export async function run(ctx) {
  const { browser, base, pageErrors } = ctx;
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
  });
  const mp = await mctx.newPage();
  mp.on("pageerror", (error) => pageErrors.push(String(error)));
  await mctx.route("https://raw.githubusercontent.com/**", (route) => route.abort());

  try {
    await runStep("mobile settings list matches the push-page hierarchy and filters categories", async () => {
      await mp.goto(`${base}/`);
      await mp.waitForSelector("#projects-dialog:not([hidden])");
      await openCapsuleSettings(mp);
      await mp.waitForSelector("#settings-dialog:not([hidden])");
      await mp.waitForTimeout(80);
      const list = await mp.evaluate(() => {
        const shell = document.querySelector("#settings-shell");
        const title = document.querySelector("#settings-title");
        const head = document.querySelector("#settings-dialog .settings-head").getBoundingClientRect();
        const titleCs = getComputedStyle(title);
        const nav = document.querySelector("#settings-dialog .settings-nav");
        const navCs = getComputedStyle(nav);
        const card = document.querySelector('#settings-nav-list [data-settings-cat="appearance"]');
        const cardRect = card.getBoundingClientRect();
        const icon = card.querySelector(".settings-nav-icon").getBoundingClientRect();
        const iconCs = getComputedStyle(card.querySelector(".settings-nav-icon"));
        return {
          detail: shell.dataset.detail,
          layout: shell.dataset.layout,
          title: title.textContent.trim(),
          titleSize: parseFloat(titleCs.fontSize),
          titleWeight: Number(titleCs.fontWeight),
          titleAlign: titleCs.textAlign,
          headHeight: head.height,
          close: getComputedStyle(document.querySelector("#settings-close")).display,
          back: getComputedStyle(document.querySelector("#settings-back")).display,
          navPad: parseFloat(navCs.paddingBottom),
          contentInert: document.querySelector("#settings-dialog .settings-content").inert,
          navInert: nav.inert,
          cardHeight: cardRect.height,
          icon: { w: icon.width, h: icon.height, bg: iconCs.backgroundColor },
          cardWidth: cardRect.width,
          groups: document.querySelectorAll("#settings-nav-list .settings-nav-group").length,
          sectionIcons: [...document.querySelectorAll("#settings-dialog .settings-section-row")]
            .every((row) => Boolean(row.querySelector(":scope > .settings-section-icon"))),
          setopen: document.documentElement.dataset.setopen,
          active: document.querySelector("#home-nav").dataset.active,
        };
      });
      assert(list.detail === "0" && list.layout === "narrow" && list.title === "设置",
        `mobile settings list state wrong: ${JSON.stringify(list)}`);
      assert(list.titleSize === 20 && list.titleWeight === 600 && list.titleAlign === "start" && Math.abs(list.headHeight - 60) <= 1,
        `mobile list title/head mismatch: ${JSON.stringify(list)}`);
      assert(list.close === "none" && list.back === "none", `mobile list still shows close/back: ${JSON.stringify(list)}`);
      assert(list.navPad >= 104 && list.contentInert === true && list.navInert === false,
        `mobile list clearance/inert wrong: ${JSON.stringify(list)}`);
      assert(list.groups === 3 && list.cardHeight >= 56 && list.icon.w === 28 && list.icon.h === 28
        && list.icon.bg !== "rgba(0, 0, 0, 0)", `mobile category card/icon mismatch: ${JSON.stringify(list)}`);
      assert(list.sectionIcons, "settings section headings lost their icons");
      assert(list.setopen === "1" && list.active === "settings" && list.cardWidth > 0,
        `capsule not bound to settings: ${JSON.stringify(list)}`);

      // Row-label and category-name filtering both reduce the category list;
      // Enter enters the first remaining category.
      await mp.locator("#settings-search").fill("追踪台账");
      await mp.waitForFunction(() => {
        const author = document.querySelector('#settings-nav-list [data-settings-cat="author"]');
        const appearance = document.querySelector('#settings-nav-list [data-settings-cat="appearance"]');
        return author && !author.hidden && appearance && appearance.hidden;
      });
      const filtered = await mp.evaluate(() => ({
        appearance: getComputedStyle(document.querySelector('#settings-nav-list [data-settings-cat="appearance"]')).display,
        groups: [...document.querySelectorAll("#settings-nav-list .settings-nav-group")]
          .filter((group) => getComputedStyle(group).display !== "none").length,
      }));
      assert(filtered.appearance === "none" && filtered.groups === 1,
        `search filter did not hide non-matching groups: ${JSON.stringify(filtered)}`);
      await mp.locator("#settings-search").press("Enter");
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "1");
      const rowHit = await mp.evaluate(() => ({
        title: document.querySelector("#settings-title").textContent.trim(),
        panel: document.querySelector(".settings-panel.on")?.dataset.settingsPanel,
        back: getComputedStyle(document.querySelector("#settings-back")).display,
      }));
      assert(rowHit.title === "作者" && rowHit.panel === "author" && rowHit.back !== "none",
        `row-label search Enter did not open author: ${JSON.stringify(rowHit)}`);
      await mp.locator("#settings-back").click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "0");
      await mp.waitForFunction(() => Boolean(document.activeElement?.dataset?.settingsCat));
      const focused = await mp.evaluate(() => document.activeElement?.dataset?.settingsCat || null);
      assert(focused === "author", `back did not restore focus to the matched category: ${focused}`);

      await mp.locator("#settings-search").fill("导入与存储");
      await mp.waitForFunction(() => {
        const storage = document.querySelector('#settings-nav-list [data-settings-cat="storage"]');
        const author = document.querySelector('#settings-nav-list [data-settings-cat="author"]');
        return storage && !storage.hidden && author && author.hidden;
      });
      await mp.locator("#settings-search").fill("不存在的设置项");
      await mp.waitForFunction(() => !document.querySelector("#settings-search-empty").hidden);
      const emptyVisible = await mp.evaluate(() => ({
        visibleCats: [...document.querySelectorAll("#settings-nav-list [data-settings-cat]")]
          .filter((button) => !button.hidden).length,
        empty: !document.querySelector("#settings-search-empty").hidden,
      }));
      assert(emptyVisible.visibleCats === 0 && emptyVisible.empty,
        `empty search state wrong: ${JSON.stringify(emptyVisible)}`);
      await mp.locator("#settings-search").fill("");
      await mp.waitForFunction(() => document.querySelectorAll("#settings-nav-list [data-settings-cat]:not([hidden])").length === 7);
    });

    await runStep("mobile settings detail uses a 52px back bar and full-row forms/actions", async () => {
      await mp.locator('#settings-nav-list [data-settings-cat="sync"]').click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "1");
      await mp.waitForTimeout(360);
      // Let the push transition finish so the transform check is not sensitive
      // to a sub-pixel residual under CI timer jitter.
      await mp.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
      const detail = await mp.evaluate(() => {
        const shell = document.querySelector("#settings-shell");
        const headEl = document.querySelector("#settings-dialog .settings-head");
        const head = headEl.getBoundingClientRect();
        const titleCs = getComputedStyle(document.querySelector("#settings-title"));
        const back = document.querySelector("#settings-back").getBoundingClientRect();
        const content = document.querySelector("#settings-dialog .settings-content");
        const inner = content.getBoundingClientRect();
        const row = document.querySelector("#sync-repo").closest(".settings-row");
        const input = document.querySelector("#sync-repo").getBoundingClientRect();
        const label = row.querySelector("span").getBoundingClientRect();
        const rowCs = getComputedStyle(row);
        const rowInner = row.clientWidth - parseFloat(rowCs.paddingLeft) - parseFloat(rowCs.paddingRight);
        const actions = [...document.querySelectorAll('[data-settings-panel="sync"] .settings-actions button')]
          .map((button) => {
            const r = button.getBoundingClientRect();
            return { id: button.id, w: r.width, h: r.height, top: r.top, bottom: r.bottom };
          }).filter((button) => button.w > 0);
        const syncSwitch = document.querySelector("#sync-mobile-switch");
        const switchRect = syncSwitch.getBoundingClientRect();
        const rulesBtn = document.querySelector("#sync-rules-btn");
        const rulesPop = document.querySelector("#sync-rules-popover");
        const detailEl = document.querySelector("#sync-status-detail");
        return {
          detail: shell.dataset.detail,
          title: document.querySelector("#settings-title").textContent.trim(),
          headHeight: head.height,
          headRight: head.right,
          titleSize: parseFloat(titleCs.fontSize),
          titleAlign: titleCs.textAlign,
          back: {
            display: getComputedStyle(document.querySelector("#settings-back")).display,
            w: back.width,
            h: back.height,
          },
          close: getComputedStyle(document.querySelector("#settings-close")).display,
          contentInert: content.inert,
          navInert: document.querySelector("#settings-dialog .settings-nav").inert,
          contentPad: parseFloat(getComputedStyle(content).paddingBottom),
          transform: getComputedStyle(content).transform,
          overflow: content.scrollWidth - content.clientWidth,
          innerWidth: inner.width,
          rowInner,
          input: { w: input.width, h: input.height, left: input.left, right: input.right },
          labelBottom: label.bottom,
          inputTop: input.top,
          actions,
          contentRight: inner.right - parseFloat(getComputedStyle(content).paddingRight),
          contentLeft: inner.left + parseFloat(getComputedStyle(content).paddingLeft),
          statusText: document.querySelector("#sync-status").textContent.trim(),
          statusDetailHidden: detailEl.hidden,
          statusDetailText: detailEl.textContent.trim(),
          syncSwitch: {
            hidden: syncSwitch.hidden,
            display: getComputedStyle(syncSwitch).display,
            w: switchRect.width,
            h: switchRect.height,
            top: switchRect.top,
            bottom: switchRect.bottom,
            rightGap: head.right - switchRect.right,
            expanded: syncSwitch.getAttribute("aria-expanded"),
            label: syncSwitch.getAttribute("aria-label"),
          },
          menuHidden: document.querySelector("#sync-provider-menu").hidden,
          rulesExpanded: rulesBtn.getAttribute("aria-expanded"),
          rulesHidden: rulesPop.hidden,
        };
      });
      assert(detail.detail === "1" && detail.title === "Gitee 同步" && Math.abs(detail.headHeight - 52) <= 1
        && detail.titleSize === 20 && detail.titleAlign === "center", `mobile detail header mismatch: ${JSON.stringify(detail)}`);
      assert(detail.back.display !== "none" && detail.back.w === 48 && detail.back.h === 48
        && detail.close === "none", `mobile detail back/close mismatch: ${JSON.stringify(detail)}`);
      assert(detail.syncSwitch.hidden === false && detail.syncSwitch.display !== "none"
        && detail.syncSwitch.w === 48 && detail.syncSwitch.h === 48
        && detail.syncSwitch.top >= 0 && detail.syncSwitch.bottom <= detail.headHeight + 1
        && detail.syncSwitch.rightGap >= 3 && detail.syncSwitch.rightGap <= 8
        && detail.syncSwitch.expanded === "false"
        && (detail.syncSwitch.label || "").includes("Gitee"), `mobile sync provider switch mismatch: ${JSON.stringify(detail.syncSwitch)}`);
      assert(detail.contentInert === false && detail.navInert === true && detail.contentPad >= 104
        && detail.transform === "matrix(1, 0, 0, 1, 0, 0)", `mobile detail push state wrong: ${JSON.stringify(detail)}`);
      assert(detail.overflow <= 1, `mobile sync detail overflows by ${detail.overflow}px`);
      assert(detail.input.h >= 44 && detail.input.w >= detail.rowInner - 1
        && detail.input.left >= detail.contentLeft - 1 && detail.input.right <= detail.contentRight + 1
        && detail.labelBottom <= detail.inputTop + 1, `mobile field not stacked/full width: ${JSON.stringify(detail)}`);
      assert(detail.statusText === "未配置 · Gitee 私有仓库" && detail.statusDetailHidden === false
        && detail.statusDetailText === "填写同步配置，保存后启用。",
      `sync status card copy mismatch: ${JSON.stringify({ statusText: detail.statusText, detail: detail.statusDetailText })}`);
      assert(detail.menuHidden === true && detail.rulesExpanded === "false" && detail.rulesHidden === true,
        `sync popovers should start closed: ${JSON.stringify({ menu: detail.menuHidden, rules: detail.rulesHidden })}`);
      assert(detail.actions.length >= 1 && detail.actions.some((button) => button.id === "sync-save")
        && detail.actions.every((button) => button.h >= 44
          && Math.abs(button.w - (detail.contentRight - detail.contentLeft)) <= 1),
      `mobile sync actions not full-width rows: ${JSON.stringify(detail.actions)}`);
      for (let i = 1; i < detail.actions.length; i += 1) {
        assert(detail.actions[i].top >= detail.actions[i - 1].bottom - 1,
          `mobile sync actions overlap: ${JSON.stringify(detail.actions)}`);
      }

      await mp.locator("#sync-mobile-switch").click();
      await mp.waitForFunction(() => !document.querySelector("#sync-provider-menu").hidden);
      const providerMenu = await mp.evaluate(() => {
        const trigger = document.querySelector("#sync-mobile-switch").getBoundingClientRect();
        const box = document.querySelector("#sync-provider-menu").getBoundingClientRect();
        const options = [...document.querySelectorAll("#sync-provider-menu [data-sync-provider]")]
          .filter((button) => !button.hidden && !button.disabled)
          .map((button) => {
            const r = button.getBoundingClientRect();
            return {
              id: button.dataset.syncProvider,
              w: r.width,
              h: r.height,
              left: r.left,
              right: r.right,
              on: button.classList.contains("on"),
            };
          });
        return {
          top: box.top,
          bottom: box.bottom,
          left: box.left,
          right: box.right,
          w: box.width,
          triggerBottom: trigger.bottom,
          triggerRight: trigger.right,
          viewW: innerWidth,
          viewH: innerHeight,
          expanded: document.querySelector("#sync-mobile-switch").getAttribute("aria-expanded"),
          options,
        };
      });
      assert(providerMenu.expanded === "true"
        && providerMenu.top >= providerMenu.triggerBottom - 1
        && providerMenu.top < providerMenu.viewH / 2
        && providerMenu.bottom <= providerMenu.viewH - 7
        && providerMenu.left >= 7.5 && providerMenu.right <= providerMenu.viewW - 7.5
        && Math.abs(providerMenu.right - providerMenu.triggerRight) <= 24,
      `mobile sync provider menu not anchored to header: ${JSON.stringify(providerMenu)}`);
      assert(providerMenu.options.length >= 2
        && providerMenu.options.every((option) => option.h >= 44 && option.w >= providerMenu.w - 18
          && option.left >= providerMenu.left && option.right <= providerMenu.right + 1)
        && providerMenu.options.filter((option) => option.on).length === 1,
      `mobile sync provider menu options wrong: ${JSON.stringify(providerMenu.options)}`);
      await mp.locator('#sync-provider-menu [data-sync-provider="gitee"]').click();
      await mp.waitForFunction(() => document.querySelector("#sync-provider-menu").hidden);
      const menuClosed = await mp.evaluate(() => ({
        expanded: document.querySelector("#sync-mobile-switch").getAttribute("aria-expanded"),
        focus: document.activeElement?.id || "",
      }));
      assert(menuClosed.expanded === "false" && menuClosed.focus === "sync-mobile-switch",
        `sync provider menu did not close back to trigger: ${JSON.stringify(menuClosed)}`);

      await mp.locator("#sync-rules-btn").click();
      await mp.waitForFunction(() => !document.querySelector("#sync-rules-popover").hidden);
      const rules = await mp.evaluate(() => {
        const box = document.querySelector("#sync-rules-popover").getBoundingClientRect();
        const btn = document.querySelector("#sync-rules-btn").getBoundingClientRect();
        const items = [...document.querySelectorAll("#sync-rules-popover .sync-rules-list li")]
          .filter((li) => !li.hidden)
          .map((li) => li.textContent.replace(/\s+/g, " ").trim());
        return {
          top: box.top,
          bottom: box.bottom,
          left: box.left,
          right: box.right,
          btnTop: btn.top,
          btnBottom: btn.bottom,
          btnRight: btn.right,
          viewW: innerWidth,
          viewH: innerHeight,
          expanded: document.querySelector("#sync-rules-btn").getAttribute("aria-expanded"),
          items,
          inPanel: document.querySelector('[data-settings-panel="sync"]').textContent.includes("冲突按工程记录的新旧合并"),
        };
      });
      assert(rules.expanded === "true" && rules.items.length === 3
        && rules.items[0].includes("projects/") && rules.items[1].includes("排序偏好")
        && rules.items[2].includes("删除不会传播到云端"),
      `mobile sync rules popover copy mismatch: ${JSON.stringify(rules)}`);
      assert(rules.inPanel === false, "sync rules should not stay inline in the sync panel");
      assert(rules.top >= rules.btnBottom - 1 && rules.top < rules.viewH / 2
        && rules.bottom <= rules.viewH - 11 && rules.left >= 11.5 && rules.right <= rules.viewW - 11.5
        && rules.right >= rules.btnRight - 24,
      `mobile sync rules popover not anchored near trigger: ${JSON.stringify(rules)}`);
      await mp.locator("#sync-rules-close").click();
      await mp.waitForFunction(() => document.querySelector("#sync-rules-popover").hidden);
      const rulesClosed = await mp.evaluate(() => ({
        expanded: document.querySelector("#sync-rules-btn").getAttribute("aria-expanded"),
        focus: document.activeElement?.id || "",
      }));
      assert(rulesClosed.expanded === "false" && rulesClosed.focus === "sync-rules-btn",
        `sync rules popover did not close back to trigger: ${JSON.stringify(rulesClosed)}`);

      await mp.locator("#settings-back").click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "0");
      await mp.waitForTimeout(120);

      // Fixed theme rows keep the 58x36 preview and fit the narrow column.
      await mp.locator('#settings-nav-list [data-settings-cat="appearance"]').click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "1");
      await mp.waitForTimeout(360);
      const themes = await mp.evaluate(() => {
        const previews = [...document.querySelectorAll('[data-settings-panel="appearance"] .theme-preview')]
          .map((el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height }; });
        const buttons = [...document.querySelectorAll('[data-settings-panel="appearance"] .settings-theme button')]
          .map((el) => el.getBoundingClientRect().height);
        const content = document.querySelector("#settings-dialog .settings-content");
        return { previews, minButton: Math.min(...buttons), overflow: content.scrollWidth - content.clientWidth };
      });
      assert(themes.previews.length >= 3 && themes.previews.every((preview) => preview.w === 58 && preview.h === 36)
        && themes.minButton >= 72 && themes.overflow <= 1, `mobile theme rows mismatch: ${JSON.stringify(themes)}`);
      await mp.locator("#settings-back").click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "0");
      await mp.waitForTimeout(120);

      // Multi-button rows wrap the label onto its own line and right-align the
      // buttons; primary save actions span the full width.
      await mp.locator('#settings-nav-list [data-settings-cat="author"]').click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "1");
      await mp.waitForTimeout(360);
      const author = await mp.evaluate(() => {
        const content = document.querySelector("#settings-dialog .settings-content");
        const inner = content.getBoundingClientRect();
        const left = inner.left + parseFloat(getComputedStyle(content).paddingLeft);
        const right = inner.right - parseFloat(getComputedStyle(content).paddingRight);
        const row = document.querySelector(".author-ledger-actions").closest(".settings-row");
        const label = row.querySelector(":scope > .settings-row-copy").getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        const rowCs = getComputedStyle(row);
        const rowLeft = rowRect.left + parseFloat(rowCs.paddingLeft);
        const rowRight = rowRect.right - parseFloat(rowCs.paddingRight);
        const actions = [...row.querySelectorAll(".author-ledger-actions button")].map((button) => {
          const r = button.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, h: r.height };
        });
        const save = document.querySelector("#author-save").getBoundingClientRect();
        return {
          left, right, rowLeft, rowRight, labelBottom: label.bottom, actions,
          save: { w: save.width, h: save.height }, overflow: content.scrollWidth - content.clientWidth,
        };
      });
      assert(author.overflow <= 1, `mobile author settings overflows by ${author.overflow}px`);
      assert(author.actions.length === 2 && author.actions.every((button) => button.h >= 44)
        && author.actions.every((button) => button.top >= author.labelBottom - 1)
        && author.actions.every((button) => button.left >= author.rowLeft - 1 && button.right <= author.rowRight + 1),
      `mobile multi-button row did not wrap/right-align: ${JSON.stringify(author)}`);
      assert(Math.abs(author.actions[author.actions.length - 1].right - author.rowRight) <= 1,
        `mobile multi-button row is not right-aligned: ${JSON.stringify(author)}`);
      assert(author.save.h >= 44 && Math.abs(author.save.w - (author.right - author.left)) <= 1,
        `mobile primary action is not full width: ${JSON.stringify(author)}`);
      await mp.locator("#settings-back").click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "0");
      await mp.waitForTimeout(120);
    });

    await runStep("settings opened over the editor keeps the single capsule navigation", async () => {
      // Leave settings through Home, create a document, then open Settings from
      // the command palette while the editor is showing.
      await mp.locator('#home-nav [data-home-tab="home"]').click();
      await mp.waitForSelector("#settings-dialog", { state: "hidden" });
      await mp.locator('#home-nav [data-home-tab="new"]').click();
      await mp.waitForSelector("#new-dialog:not([hidden])");
      await mp.locator("#new-create").click();
      await mp.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
      await mp.waitForFunction(() => document.querySelector("#home-nav").getBoundingClientRect().width === 0);
      await mp.keyboard.press("Control+Shift+P");
      await mp.waitForSelector("#command-palette:not([hidden])");
      await mp.locator("#command-input").fill("app.settings");
      await mp.waitForFunction(() => document.querySelector("#command-list .cmd-item .cmd-title")?.textContent === "设置");
      await mp.keyboard.press("Enter");
      await mp.waitForSelector("#settings-dialog:not([hidden])");
      await mp.waitForTimeout(80);
      const overEditor = await mp.evaluate(() => {
        const nav = document.querySelector("#home-nav");
        const rect = nav.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 10);
        return {
          homeHidden: document.querySelector("#projects-dialog").hidden,
          view: document.documentElement.dataset.view,
          setopen: document.documentElement.dataset.setopen,
          display: getComputedStyle(nav).display,
          active: nav.dataset.active,
          current: nav.querySelector('[aria-current="page"]')?.dataset.homeTab || null,
          onTop: Boolean(hit && hit.closest("#home-nav")),
        };
      });
      assert(overEditor.homeHidden && overEditor.view === "editor" && overEditor.setopen === "1"
        && overEditor.display === "grid" && overEditor.onTop && overEditor.active === "settings"
        && overEditor.current === "settings", `capsule lost over editor settings: ${JSON.stringify(overEditor)}`);

      // Home closes Settings and reveals the project library even though the
      // editor was the view behind Settings.
      await mp.locator('#home-nav [data-home-tab="home"]').click();
      await mp.waitForSelector("#settings-dialog", { state: "hidden" });
      await mp.waitForSelector("#projects-dialog:not([hidden])");
      const backHome = await mp.evaluate(() => ({
        view: document.documentElement.dataset.view,
        setopen: document.documentElement.dataset.setopen,
        active: document.querySelector("#home-nav").dataset.active,
        current: document.querySelector("#home-nav [aria-current='page']")?.dataset.homeTab || null,
      }));
      assert(backHome.view === "home" && backHome.setopen === "0" && backHome.active === "home"
        && backHome.current === "home", `capsule did not return to Home from editor settings: ${JSON.stringify(backHome)}`);
    });

    await runStep("rotating with settings open reflows between push page and desktop dialog", async () => {
      await openCapsuleSettings(mp);
      await mp.waitForSelector("#settings-dialog:not([hidden])");
      await mp.locator('#settings-nav-list [data-settings-cat="author"]').click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "1");
      await mp.setViewportSize({ width: 1280, height: 800 });
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.layout === "desktop");
      await mp.waitForTimeout(80);
      const desktop = await mp.evaluate(() => ({
        title: document.querySelector("#settings-title").textContent.trim(),
        detail: document.querySelector("#settings-shell").dataset.detail,
        catOpen: document.querySelector("#settings-shell").classList.contains("cat-open"),
        close: getComputedStyle(document.querySelector("#settings-close")).display,
        back: getComputedStyle(document.querySelector("#settings-back")).display,
        navVis: getComputedStyle(document.querySelector("#settings-dialog .settings-nav")).visibility,
        contentVis: getComputedStyle(document.querySelector("#settings-dialog .settings-content")).visibility,
        panel: document.querySelector(".settings-panel.on")?.dataset.settingsPanel,
      }));
      assert(desktop.title === "设置" && desktop.detail === "0" && !desktop.catOpen
        && desktop.close !== "none" && desktop.back === "none" && desktop.navVis === "visible"
        && desktop.contentVis === "visible" && desktop.panel === "author",
      `desktop reflow after rotation wrong: ${JSON.stringify(desktop)}`);

      await mp.setViewportSize({ width: 390, height: 844 });
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.layout === "narrow");
      await mp.waitForTimeout(80);
      const narrow = await mp.evaluate(() => ({
        title: document.querySelector("#settings-title").textContent.trim(),
        detail: document.querySelector("#settings-shell").dataset.detail,
        catOpen: document.querySelector("#settings-shell").classList.contains("cat-open"),
        back: getComputedStyle(document.querySelector("#settings-back")).display,
        close: getComputedStyle(document.querySelector("#settings-close")).display,
        panel: document.querySelector(".settings-panel.on")?.dataset.settingsPanel,
      }));
      assert(narrow.title === "作者" && narrow.detail === "1" && narrow.catOpen
        && narrow.back !== "none" && narrow.close === "none" && narrow.panel === "author",
      `narrow reflow after rotation wrong: ${JSON.stringify(narrow)}`);
      await mp.locator("#settings-back").click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "0");
    });
  } finally {
    await mctx.close();
  }
}