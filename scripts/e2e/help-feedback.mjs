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
      assert(info.sections.join(",") === "快速上手,文档与链接,快捷键速查,故障排查,反馈与支持",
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
  } finally {
    await desktop.close();
    await mobile.close();
  }
}