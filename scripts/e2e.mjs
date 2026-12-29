#!/usr/bin/env node
// Browser acceptance entry: starts the static app, wires one Playwright page and
// runs the domain scenario modules in order. Harness lives in scripts/e2e/.
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import * as harness from "./e2e/harness.mjs";
import * as coreEditor from "./e2e/core-editor.mjs";
import * as selectionTools from "./e2e/selection-tools.mjs";
import * as homeProjects from "./e2e/home-projects.mjs";
import * as homeWide from "./e2e/home-wide.mjs";
import * as timelineAnimation from "./e2e/timeline-animation.mjs";
import * as layers from "./e2e/layers.mjs";
import * as interactionGuards from "./e2e/interaction-guards.mjs";
import * as toolsSettings from "./e2e/tools-settings.mjs";
import * as settingsMobile from "./e2e/settings-mobile.mjs";
import * as typography from "./e2e/typography.mjs";
import * as helpFeedback from "./e2e/help-feedback.mjs";
import * as themesBackgrounds from "./e2e/themes-backgrounds.mjs";
import * as canvasTools from "./e2e/canvas-tools.mjs";
import * as panelCapabilities from "./e2e/panel-capabilities.mjs";
import * as metadataPerformance from "./e2e/metadata-performance.mjs";
import * as notes from "./e2e/notes.mjs";
import * as publishExport from "./e2e/publish.mjs";
import * as uiFixes from "./e2e/ui-fixes.mjs";

const { WEB, serve, assert, passed } = harness;

const MODULES = {
  coreEditor,
  selectionTools,
  homeProjects,
  homeWide,
  timelineAnimation,
  layers,
  interactionGuards,
  toolsSettings,
  settingsMobile,
  typography,
  helpFeedback,
  themesBackgrounds,
  canvasTools,
  panelCapabilities,
  publishExport,
  notes,
  uiFixes,
  metadataPerformance,
};

// CI runs two shards in parallel with E2E_SHARD=1/2 or 2/2. A local run with
// no E2E_SHARD executes every module in the original order.
const SHARDS = {
  "1/2": [
    "coreEditor", "selectionTools", "interactionGuards", "timelineAnimation",
    "layers", "toolsSettings", "canvasTools", "metadataPerformance",
  ],
  "2/2": [
    "homeProjects", "homeWide", "themesBackgrounds", "settingsMobile", "typography",
    "helpFeedback", "panelCapabilities", "publishExport", "notes", "uiFixes",
  ],
};

function selectModules() {
  const shard = process.env.E2E_SHARD;
  if (!shard) return { names: Object.keys(MODULES), shard: "" };
  const names = SHARDS[shard];
  if (!names) throw new Error(`unknown E2E_SHARD=${shard} (expected ${Object.keys(SHARDS).join(" or ")})`);
  return { names, shard };
}

async function main() {
  const { names, shard } = selectModules();
  if (!existsSync(path.join(WEB, "pkg/pixel_wasm.js"))) {
    throw new Error("web/pkg missing: run npm run build:web first");
  }
  const server = await serve();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  // E2E_CHANNEL=msedge runs the same checks in the installed Edge .
  const browser = await chromium.launch(
    process.env.E2E_CHANNEL ? { channel: process.env.E2E_CHANNEL } : {}
  );
  const context = await browser.newContext({
    acceptDownloads: true,
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  const pageErrors = [];
  // Theme repository requests are mocked; default mode aborts quickly so other
  // steps never touch the real GitHub raw host.
  const repoMock = {
    mode: "fail",
    requests: [],
    index: null,
    themes: {},
    preview: null,
    delayMs: 0,
  };
  const externalRequests = [];
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith(base)) {
      await route.continue();
      return;
    }
    const prefix = "https://raw.githubusercontent.com/phonedu/Pixweft-themes/main/";
    if (!url.startsWith(prefix)) {
      externalRequests.push(url);
      await route.abort();
      return;
    }
    const path = url.slice(prefix.length);
    repoMock.requests.push(path);
    try {
      if (repoMock.delayMs) await new Promise((resolve) => setTimeout(resolve, repoMock.delayMs));
      if (repoMock.mode !== "ok") {
        await route.abort();
        return;
      }
      if (path === "index.json") {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(repoMock.index) });
        return;
      }
      if (Object.prototype.hasOwnProperty.call(repoMock.themes, path)) {
        const entry = repoMock.themes[path];
        await route.fulfill({
          status: entry.status || 200,
          contentType: "application/json",
          body: typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body),
        });
        return;
      }
      if (path.endsWith("/preview.png")) {
        await route.fulfill({ status: 200, contentType: "image/png", body: repoMock.preview });
        return;
      }
      await route.abort();
    } catch {
      // The page may close while a background preview request is in flight.
    }
  });
  page.on("pageerror", (error) => {
    pageErrors.push(String(error));
    console.error("pageerror:", error.stack || String(error));
  });
  page.on("console", (message) => {
    if (message.type() === "error") console.error("console:", message.text());
  });

  const ctx = {
    page, browser, context, base, repoMock, externalRequests, pageErrors,
    projectPath: undefined, exportedHash: undefined, pngPath: undefined,
  };

  try {
    // Modules outside coreEditor share the runner page and expect the app to
    // be mounted with a wasm session; boot it once before a non-core shard.
    if (shard && names[0] !== "coreEditor") {
      await page.goto(`${base}/?debug=1`);
      await harness.waitSession(page);
    }
    for (const name of names) {
      await MODULES[name].run(ctx);
    }

    assert(externalRequests.length === 0, `unexpected external requests: ${externalRequests.join(" | ")}`);
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(" | ")}`);
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }

  console.log(`
${passed.length} browser checks passed${shard ? ` (shard ${shard})` : ""}`);
}

main().catch((error) => {
  console.error(`e2e failed: ${error.message}`);
  process.exit(1);
});
