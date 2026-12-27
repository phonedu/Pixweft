import * as harness from "./harness.mjs";

const { assert, runStep } = harness;

const ALLOWED_LINKS = [
  "https://github.com/phonedu/Pixweft",
  "https://github.com/phonedu/Pixweft/blob/main/docs/USER-GUIDE.md",
  "https://github.com/phonedu/Pixweft/blob/main/docs/FAQ.md",
  "https://github.com/phonedu/Pixweft/blob/main/docs/LIMITS.md",
  "https://github.com/phonedu/Pixweft/blob/main/CHANGELOG.md",
  "https://github.com/phonedu/Pixweft/blob/main/SECURITY.md",
  "https://github.com/phonedu/Pixweft/issues",
  "https://github.com/phonedu/Pixweft/issues/new",
  "https://phonedu.github.io/Pixweft/",
];

async function openHelpPage(page, base, mobile = false) {
  if (mobile) {
    await page.goto(`${base}/`);
    await page.waitForSelector("#projects-dialog:not([hidden])");
    await page.waitForFunction(() => Boolean(document.querySelector('#home-nav [data-home-tab="settings"]')));
    await page.locator('#home-nav [data-home-tab="settings"]').click();
    await page.waitForSelector("#settings-dialog:not([hidden])");
  } else {
    await page.goto(`${base}/?debug=1`);
    await page.waitForFunction(() => typeof window.__openSettings === "function");
    await page.evaluate(() => window.__openSettings("help"));
    await page.waitForSelector(".settings-panel.on[data-settings-panel=\"help\"]");
    await page.waitForFunction(() => document.querySelectorAll("#help-shortcut-list .help-shortcut-row").length > 0);
  }
}

async function stubWindowOpen(page) {
  await page.evaluate(() => {
    window.__opened = [];
    window.open = (url, target, features) => {
      window.__opened.push({ url, target, features });
      return null;
    };
  });
}

export async function run(ctx) {
  const { browser, base, pageErrors } = ctx;
  const desktop = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: "block",
  });
  const dp = await desktop.newPage();
  dp.on("pageerror", (error) => pageErrors.push(String(error)));
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
  });
  const mp = await mobile.newPage();
  mp.on("pageerror", (error) => pageErrors.push(String(error)));
  try {
    await runStep("desktop help page shows guide links, registry shortcuts, troubleshooting and feedback", async () => {
      await openHelpPage(dp, base);
      const info = await dp.evaluate(() => {
        const panel = document.querySelector(".settings-panel.on");
        const content = document.querySelector(".settings-content");
        const links = [...panel.querySelectorAll("a[data-external]")].map((a) => ({
          href: a.getAttribute("href"),
          target: a.getAttribute("target"),
          rel: a.getAttribute("rel") || "",
        }));
        const rows = [...document.querySelectorAll("#help-shortcut-list .help-shortcut-row")].map((row) => ({
          name: row.querySelector("span")?.textContent?.trim(),
          keys: row.querySelector("kbd")?.textContent?.trim(),
        }));
        return {
          cat: panel.dataset.settingsPanel,
          sections: [...panel.querySelectorAll(".settings-section")].map((el) => el.textContent.trim()),
          text: panel.textContent || "",
          links,
          rows,
          groups: document.querySelectorAll("#help-shortcut-list .help-shortcut-block").length,
          shortcuts: document.querySelectorAll("#help-shortcut-list .help-shortcut-row").length,
          overflow: content.scrollWidth - content.clientWidth,
          hasAboutExternal: [...document.querySelectorAll('[data-settings-panel="about"] a[href^="https://"]')]
            .every((a) => a.hasAttribute("data-external")),
        };
      });
      assert(info.cat === "help", `help panel did not open: ${info.cat}`);
      assert(info.sections.join(",") === "快速上手,文档与链接,快捷键速查,故障排查,本机诊断记录,反馈与支持",
        `help sections mismatch: ${JSON.stringify(info.sections)}`);
      for (const heading of ["快速上手", "故障排查", "反馈与支持", "提交问题或建议", "安全漏洞（私密报告）"]) {
        assert(info.text.includes(heading), `help content missing: ${heading}`);
      }
      assert(info.links.length >= ALLOWED_LINKS.length, `help external links missing: ${info.links.length}`);
      const hrefs = new Set(info.links.map((link) => link.href));
      for (const expected of ALLOWED_LINKS) assert(hrefs.has(expected), `help link missing: ${expected}`);
      assert(info.links.every((link) => link.target === "_blank" && link.rel.includes("noopener")),
        `external links lost target/rel: ${JSON.stringify(info.links)}`);
      assert(info.hasAboutExternal, "about page links must use the shared external-link handler too");
      assert(info.groups >= 5 && info.shortcuts >= 20,
        `shortcut list did not render from command registry: ${JSON.stringify({ groups: info.groups, shortcuts: info.shortcuts })}`);
      const save = info.rows.find((row) => row.name === "保存");
      const palette = info.rows.find((row) => row.name === "命令面板");
      const helpRow = info.rows.find((row) => row.name === "帮助与反馈");
      assert(save && /Ctrl\+S$/.test(save.keys), `save shortcut missing or wrong: ${JSON.stringify(save)}`);
      assert(palette && /Ctrl\+Shift\+P$/.test(palette.keys), `palette shortcut missing or wrong: ${JSON.stringify(palette)}`);
      assert(!helpRow, "commands without key bindings must not enter the shortcut table");
      assert(info.overflow <= 1, `desktop help has horizontal overflow: ${info.overflow}`);

      await stubWindowOpen(dp);
      const clicked = await dp.evaluate(() => {
        const link = document.querySelector('.settings-panel.on a[href*="USER-GUIDE.md"]');
        link.click();
        return { opened: window.__opened, url: location.href };
      });
      assert(clicked.opened.length === 1 && clicked.opened[0].target === "_blank"
        && clicked.opened[0].url.endsWith("/docs/USER-GUIDE.md")
        && clicked.opened[0].features.includes("noopener"),
        `guide link did not open a new tab: ${JSON.stringify(clicked)}`);
      assert(clicked.url.startsWith(`${base}/`), `external link navigated the app page: ${clicked.url}`);
    });

    await runStep("narrow help page keeps push-page layout, readable shortcuts and external links", async () => {
      await openHelpPage(mp, base, true);
      const list = await mp.evaluate(() => ({
        hasHelp: Boolean(document.querySelector('#settings-nav-list [data-settings-cat="help"]')),
        visible: [...document.querySelectorAll("#settings-nav-list [data-settings-cat]")]
          .filter((button) => !button.hidden).length,
      }));
      assert(list.hasHelp && list.visible === 7, `mobile help category missing: ${JSON.stringify(list)}`);
      await mp.locator('#settings-nav-list [data-settings-cat="help"]').click();
      await mp.waitForFunction(() => document.querySelector("#settings-shell").dataset.detail === "1");
      await mp.waitForFunction(() => document.querySelectorAll("#help-shortcut-list .help-shortcut-row").length > 0);
      await mp.waitForTimeout(360);
      const detail = await mp.evaluate(() => {
        const shell = document.querySelector("#settings-shell");
        const content = document.querySelector(".settings-content");
        const panel = document.querySelector(".settings-panel.on");
        const back = document.querySelector("#settings-back").getBoundingClientRect();
        const shortcut = document.querySelector("#help-shortcut-list .help-shortcut-row");
        const kbd = shortcut?.querySelector("kbd");
        return {
          detail: shell.dataset.detail,
          title: document.querySelector("#settings-title").textContent.trim(),
          backVisible: getComputedStyle(document.querySelector("#settings-back")).display !== "none" && back.width >= 44,
          overflow: content.scrollWidth - content.clientWidth,
          panelOverflow: panel.scrollWidth - panel.clientWidth,
          shortcuts: document.querySelectorAll("#help-shortcut-list .help-shortcut-row").length,
          shortcutHeight: shortcut ? shortcut.getBoundingClientRect().height : 0,
          kbdRight: kbd ? kbd.getBoundingClientRect().right : 0,
          contentRight: content.getBoundingClientRect().right,
          fontSize: shortcut ? parseFloat(getComputedStyle(shortcut).fontSize) : 0,
        };
      });
      assert(detail.detail === "1" && detail.title === "帮助与反馈" && detail.backVisible,
        `narrow help detail header wrong: ${JSON.stringify(detail)}`);
      assert(detail.overflow <= 1 && detail.panelOverflow <= 1,
        `narrow help overflows horizontally: ${JSON.stringify(detail)}`);
      assert(detail.shortcuts >= 20 && detail.shortcutHeight >= 20 && detail.fontSize >= 15
        && detail.kbdRight <= detail.contentRight + 1,
        `narrow shortcut rows are cramped or clipped: ${JSON.stringify(detail)}`);

      await stubWindowOpen(mp);
      const clicked = await mp.evaluate(() => {
        const link = document.querySelector('.settings-panel.on a[href$="/issues/new"]');
        link.click();
        return { opened: window.__opened };
      });
      assert(clicked.opened.length === 1 && clicked.opened[0].url === "https://github.com/phonedu/Pixweft/issues/new"
        && clicked.opened[0].target === "_blank",
        `narrow feedback link did not open: ${JSON.stringify(clicked)}`);
    });

    await runStep("desktop local diagnostics records only whitelisted fields, masks errors, toggles and clears", async () => {
      await openHelpPage(dp, base);
      const seeded = await dp.evaluate(() => {
        localStorage.setItem('pixeltool:e2e-keep', 'keep-me');
        const api = window.__pt.diagnostics;
        const before = api.snapshot();
        const unknown = api.record('not.allowed', { nums: { bytes: 1 } });
        const rejected = api.record('save.failed', {
          enums: { error: 'RAW-ERROR-TEXT', phase: 'write' },
          nums: { bytes: 42, secret: 7 },
          bools: { conflict: true },
        });
        const rawErr = api.recordError('command.failed', {
          name: 'Error',
          message: 'PRIVATE-PROJECT /secret/path token=abc',
        });
        const themed = api.record('theme.failed', { enums: { op: 'save' }, nums: { status: 503 } });
        const after = api.snapshot();
        return {
          beforeCount: before.count,
          afterCount: after.count,
          unknown,
          hasRejected: Boolean(rejected),
          hasRawErr: Boolean(rawErr),
          themed: Boolean(themed),
          raw: localStorage.getItem('pixeltool:diagnostics') || '',
          status: document.querySelector('#diag-status')?.textContent || '',
          shell: document.querySelector('#diag-shell')?.textContent || '',
          privacy: document.querySelector('.settings-panel.on')?.textContent || '',
          list: [...document.querySelectorAll('#diag-recent .diag-item')].map((el) => el.textContent || ''),
          keep: localStorage.getItem('pixeltool:e2e-keep'),
          keys: Object.keys(localStorage).filter((key) => key.startsWith('pixeltool:diagnostics')).sort(),
        };
      });
      assert(seeded.beforeCount >= 1, `startup should record app.start: ${seeded.beforeCount}`);
      assert(seeded.unknown === null, "unknown diagnostic code must be rejected");
      assert(seeded.hasRejected && seeded.hasRawErr && seeded.themed, "whitelisted diagnostic records were not written");
      assert(seeded.afterCount === seeded.beforeCount + 3,
        `diagnostic count mismatch: ${JSON.stringify({ before: seeded.beforeCount, after: seeded.afterCount })}`);
      assert(seeded.raw.includes('"code":"save.failed"') && seeded.raw.includes('"code":"command.failed"')
        && seeded.raw.includes('"status":503'), "expected diagnostic codes/fields missing");
      assert(!seeded.raw.includes("RAW-ERROR-TEXT") && !seeded.raw.includes("not.allowed")
        && !seeded.raw.includes("PRIVATE-PROJECT") && !seeded.raw.includes("/secret/path")
        && !seeded.raw.includes("token=abc") && !seeded.raw.includes('"secret"'),
        "diagnostic storage leaked raw message, unknown event or non-whitelisted field");
      assert(seeded.keys.join(",") === "pixeltool:diagnostics", `unexpected diagnostic keys: ${seeded.keys.join(",")}`);
      assert(seeded.keep === "keep-me", "diagnostics touched another localStorage key");
      assert(seeded.status.includes("记录中") && seeded.status.includes("已保存"), `diag status wrong: ${seeded.status}`);
      assert(seeded.shell.includes("有界记录"), `diag shell note missing: ${seeded.shell}`);
      assert(seeded.privacy.includes("不记录作品或工程名") && seeded.privacy.includes("不会自动上传"),
        "diagnostic privacy note missing from help page");
      assert(seeded.list.some((line) => line.includes("主题操作失败") && line.includes("theme.failed") && line.includes("status=503")),
        `recent diagnostic list missing formatted entry: ${JSON.stringify(seeded.list.slice(0, 3))}`);

      await dp.evaluate(() => document.querySelector('#diag-enabled').click());
      const paused = await dp.evaluate(() => {
        const api = window.__pt.diagnostics;
        const before = api.snapshot();
        const attempt = api.record('sync.meta_synced', { enums: { provider: 'github', action: 'merged' }, bools: { merged: true } });
        const after = api.snapshot();
        return {
          attempt,
          before: before.count,
          after: after.count,
          enabled: after.enabled,
          flag: localStorage.getItem('pixeltool:diagnostics:enabled'),
          status: document.querySelector('#diag-status')?.textContent || '',
          toggle: document.querySelector('#diag-enabled').checked,
        };
      });
      assert(paused.attempt === null && paused.before === paused.after, "paused diagnostics still recorded entries");
      assert(paused.enabled === false && paused.flag === "0" && paused.toggle === false,
        `diagnostics toggle did not persist off: ${JSON.stringify(paused)}`);
      assert(paused.status.includes("已暂停") && paused.status.includes("已保留"), `paused status wrong: ${paused.status}`);

      await dp.evaluate(() => document.querySelector('#diag-enabled').click());
      const resumed = await dp.evaluate(() => {
        const entry = window.__pt.diagnostics.record('sync.meta_synced', { enums: { provider: 'github', action: 'merged' }, bools: { merged: true } });
        return {
          recorded: Boolean(entry),
          count: window.__pt.diagnostics.snapshot().count,
          flag: localStorage.getItem('pixeltool:diagnostics:enabled'),
          status: document.querySelector('#diag-status')?.textContent || '',
        };
      });
      assert(resumed.recorded && resumed.count >= 4 && resumed.flag === "1" && resumed.status.includes("记录中"),
        `diagnostics did not resume: ${JSON.stringify(resumed)}`);

      await dp.evaluate(() => document.querySelector('#diag-details').open = true);
      const armed = await dp.evaluate(() => {
        document.querySelector('#diag-clear').click();
        return {
          text: document.querySelector('#diag-clear').textContent.trim(),
          armed: document.querySelector('#diag-clear').classList.contains('armed'),
          count: window.__pt.diagnostics.snapshot().count,
          raw: localStorage.getItem('pixeltool:diagnostics'),
        };
      });
      assert(armed.armed && armed.text.includes("再次点击确认") && armed.count >= 4 && Boolean(armed.raw),
        `first clear click must only arm confirmation: ${JSON.stringify(armed)}`);

      await dp.evaluate(() => document.querySelector('#diag-clear').click());
      const cleared = await dp.evaluate(() => ({
        count: window.__pt.diagnostics.snapshot().count,
        raw: localStorage.getItem('pixeltool:diagnostics'),
        text: document.querySelector('#diag-clear').textContent.trim(),
        recent: document.querySelector('#diag-recent')?.textContent || '',
        keep: localStorage.getItem('pixeltool:e2e-keep'),
      }));
      assert(cleared.count === 0 && cleared.raw === null, `clear did not empty diagnostics: ${JSON.stringify(cleared)}`);
      assert(cleared.text === "清除本机诊断记录" && cleared.recent.includes("暂无诊断记录"),
        `clear did not reset UI: ${JSON.stringify(cleared)}`);
      assert(cleared.keep === "keep-me", "clear removed another localStorage key");
    });

    await runStep("narrow help diagnostics fits 390px, records online/offline and clears with confirmation", async () => {
      await mp.evaluate(() => {
        localStorage.setItem('pixeltool:e2e-keep', 'keep-me');
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
        document.querySelector('#diag-details').open = true;
      });
      await mp.waitForFunction(() => document.querySelectorAll('#diag-recent .diag-item').length >= 2);
      const narrow = await mp.evaluate(() => {
        const content = document.querySelector(".settings-content");
        const panel = document.querySelector(".settings-panel.on");
        const toggle = document.querySelector('#diag-enabled');
        const clear = document.querySelector('#diag-clear');
        const list = document.querySelector('#diag-recent');
        const raw = localStorage.getItem('pixeltool:diagnostics') || '';
        return {
          overflow: content.scrollWidth - content.clientWidth,
          panelOverflow: panel.scrollWidth - panel.clientWidth,
          listOverflow: list.scrollWidth - list.clientWidth,
          toggleBox: toggle.getBoundingClientRect().toJSON(),
          clearBox: clear.getBoundingClientRect().toJSON(),
          contentBox: content.getBoundingClientRect().toJSON(),
          status: document.querySelector('#diag-status')?.textContent || '',
          raw,
          list: [...document.querySelectorAll('#diag-recent .diag-item')].map((el) => el.textContent || ''),
        };
      });
      assert(narrow.overflow <= 1 && narrow.panelOverflow <= 1 && narrow.listOverflow <= 1,
        `narrow diagnostics overflows horizontally: ${JSON.stringify(narrow)}`);
      assert(narrow.toggleBox.width > 0 && narrow.toggleBox.right <= narrow.contentBox.right + 1,
        `narrow diagnostics toggle clipped: ${JSON.stringify(narrow.toggleBox)}`);
      assert(narrow.clearBox.height >= 44 && narrow.clearBox.right <= narrow.contentBox.right + 1,
        `narrow diagnostics clear button clipped/tiny: ${JSON.stringify(narrow.clearBox)}`);
      assert(narrow.raw.includes('"code":"app.offline"') && narrow.raw.includes('"code":"app.online"'),
        "online/offline events were not recorded");
      assert(narrow.status.includes("记录中") && narrow.status.includes("已保存"), `narrow status wrong: ${narrow.status}`);
      assert(narrow.list.some((line) => line.includes("已离线") && line.includes("app.offline")),
        `narrow recent list missing offline entry: ${JSON.stringify(narrow.list.slice(0, 2))}`);

      await mp.evaluate(() => document.querySelector('#diag-enabled').click());
      const paused = await mp.evaluate(() => {
        window.dispatchEvent(new Event('offline'));
        return {
          flag: localStorage.getItem('pixeltool:diagnostics:enabled'),
          status: document.querySelector('#diag-status')?.textContent || '',
          raw: localStorage.getItem('pixeltool:diagnostics') || '',
        };
      });
      assert(paused.flag === "0" && paused.status.includes("已暂停"), `narrow toggle off failed: ${JSON.stringify(paused)}`);
      const offlineCount = (paused.raw.match(/"code":"app\.offline"/g) || []).length;
      assert(offlineCount === 1, `narrow diagnostics recorded while paused: ${offlineCount}`);

      const armed = await mp.evaluate(() => {
        document.querySelector('#diag-clear').click();
        return {
          text: document.querySelector('#diag-clear').textContent.trim(),
          count: JSON.parse(localStorage.getItem('pixeltool:diagnostics') || "[]").length,
          keep: localStorage.getItem('pixeltool:e2e-keep'),
        };
      });
      assert(armed.text.includes("再次点击确认") && armed.count >= 3 && armed.keep === "keep-me",
        `narrow first clear click wrong: ${JSON.stringify(armed)}`);
      await mp.evaluate(() => document.querySelector('#diag-clear').click());
      const cleared = await mp.evaluate(() => ({
        count: JSON.parse(localStorage.getItem('pixeltool:diagnostics') || "[]").length,
        raw: localStorage.getItem('pixeltool:diagnostics'),
        recent: document.querySelector('#diag-recent')?.textContent || '',
        keep: localStorage.getItem('pixeltool:e2e-keep'),
      }));
      assert(cleared.count === 0 && cleared.raw === null && cleared.recent.includes("暂无诊断记录")
        && cleared.keep === "keep-me", `narrow clear failed: ${JSON.stringify(cleared)}`);
    });
  } finally {
    await desktop.close();
    await mobile.close();
  }
}