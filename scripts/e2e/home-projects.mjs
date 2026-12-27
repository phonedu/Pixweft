import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { deflateRawSync, deflateSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import * as harness from "./harness.mjs";
import { storeZip } from "../../src/web/zip.js";

const {
ROOT, WEB, DB_VERSION, MIME, serve, assert, passed, runStep, waitSession, PNG_CRC_TABLE, pngCrc32, makeTestPng, ASEPRITE_FIXTURES, asepriteFixture, openMore, openSettingsImport, closeSettings, newCanvas, drawStroke, saveNow, waitToast, frameIds, layerInfo, assertGroupBlock, frameDurations, setNumberField, samplePixel, pointForPixel, pngPixel, dragPixels, openPlaybackSettings, openTool, selectToolMode, clickCanvasPixel, rgbaAt, exportedPngBytes, setForegroundHex, readEditorDb, CRC_TABLE, crc32, buildZip, pngChunk, rgbaPng, readStoredZip, pngWithDeclaredSize, jpegWithDeclaredSize, webpWithDeclaredSize, hostileProject, importEvil,
} = harness;

function readProjectRecords(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open("pixeltool");
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(["projects"], "readonly");
      const all = tx.objectStore("projects").getAll();
      tx.oncomplete = () => resolve(all.result.map((rec) => ({
        id: rec.id,
        name: rec.name,
        bytes: Array.from(rec.bytes || []),
      })));
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  }));
}

function patchZipMethod(zip, method = 8) {
  const out = Buffer.from(zip);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let eocd = -1;
  for (let at = out.length - 22; at >= 0; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  assert(eocd >= 0, "test ZIP has no EOCD");
  const cd = view.getUint32(eocd + 16, true);
  view.setUint16(cd + 10, method, true);
  return out;
}

async function openProjectCard(page, id) {
  await page.locator(`.project-item[data-id="${id}"] .project-card`).click();
  await page.waitForFunction(
    (expected) =>
      document.querySelector("#projects-dialog").hidden &&
      window.__pt?.session()?.project_id() === expected,
    id,
    { timeout: 10000 }
  );
}

export async function run(ctx) {
  const { page, browser, context, base, repoMock, externalRequests, pageErrors } = ctx;

    await runStep("header is one 48px row with Home and inline tab rename", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await newCanvas(page, 16, 16, "header");
      const desktop = await page.evaluate(() => {
        const bar = document.querySelector("#topbar").getBoundingClientRect();
        const home = document.querySelector("#btn-home").getBoundingClientRect();
        const tabs = document.querySelector("#doc-tabs").getBoundingClientRect();
        return {
          height: bar.height,
          stageTop: parseFloat(getComputedStyle(document.querySelector("#stage")).top),
          home: { w: home.width, h: home.height },
          tabsInside: tabs.top >= bar.top && tabs.bottom <= bar.bottom,
          saveState: getComputedStyle(document.querySelector("#topbar-save-state")).display,
          palette: getComputedStyle(document.querySelector("#btn-palette-top")).display,
        };
      });
      assert(desktop.height === 48, `header height is ${desktop.height}`);
      assert(desktop.stageTop === 48, `stage starts at ${desktop.stageTop}`);
      assert(desktop.home.w >= 32 && desktop.tabsInside, "Home or tabs are not in the header row");
      assert(desktop.saveState !== "none" && desktop.palette !== "none", "header status controls missing");

      await page.locator("#btn-home").click();
      await page.waitForFunction(() => !document.querySelector("#projects-dialog").hidden);
      // Modal focus is applied on the next animation frame after the dialog unhides.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert(await page.locator("#projects-dialog").isVisible(), "Home button did not open the project library");
      const modalFocus = await page.evaluate(() => ({
        appInert: document.querySelector("#app").inert,
        inside: document.querySelector("#projects-dialog").contains(document.activeElement),
      }));
      assert(modalFocus.appInert && modalFocus.inside, "Home did not take focus or inert the editor");
      for (let i = 0; i < 20; i += 1) await page.keyboard.press("Tab");
      assert(await page.evaluate(() => document.querySelector("#projects-dialog").contains(document.activeElement)),
        "Tab escaped the Home dialog");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
      await page.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
      assert(!(await page.evaluate(() => document.querySelector("#app").inert)), "editor stayed inert after Home closed");

      const active = page.locator(".doc-tab.active .doc-tab-main");
      await active.dblclick();
      await page.locator(".doc-tab-input").fill("角色行走");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(120);
      assert((await page.locator(".doc-tab.active .name").textContent()) === "角色行走",
        "inline tab rename did not stick");

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      const phone = await page.evaluate(() => {
        const bar = document.querySelector("#topbar").getBoundingClientRect();
        const home = document.querySelector("#btn-home").getBoundingClientRect();
        const tabs = document.querySelector("#doc-tabs").getBoundingClientRect();
        return {
          height: bar.height,
          home: home.height,
          tabsInside: tabs.top >= bar.top && tabs.bottom <= bar.bottom,
          saveState: getComputedStyle(document.querySelector("#topbar-save-state")).display,
          save: getComputedStyle(document.querySelector("#btn-save")).display,
        };
      });
      assert(phone.height === 48 && phone.home >= 40, "phone header is not a 48px row");
      assert(phone.tabsInside, "phone tabs fall outside the header row");
      assert(phone.saveState === "none" && phone.save === "none", "phone header keeps desktop-only controls");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
    });
    await runStep("project gallery renders saved thumbnails", async () => {
      await newCanvas(page, 16, 16, "thumb");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 4, 4);
      await saveNow(page);
      await page.locator("#btn-home").click();
      await page.waitForFunction(() => !document.querySelector("#projects-dialog").hidden);
      await page.waitForFunction(() => document.querySelector(".project-thumb img"));
      const thumb = await page.evaluate(() => {
        const img = document.querySelector(".project-thumb img");
        return { src: img?.src.slice(0, 22), width: img?.getBoundingClientRect().width || 0 };
      });
      assert(thumb.src.startsWith("data:image/png"), `thumbnail src is ${thumb.src}`);
      assert(thumb.width > 0, "thumbnail has no rendered width");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
      await page.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
    });
    await runStep("importing a .pxproj twice creates independent identities", async () => {
      await newCanvas(page, 16, 16, "identity-export");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      await saveNow(page);
      const sourceId = await page.evaluate(() => window.__pt.session().project_id());
      assert(sourceId, "saved document has no project id");
      const bytes = await page.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      const file = path.join(os.tmpdir(), `px-identity-${process.pid}.pxproj`);
      writeFileSync(file, Buffer.from(bytes));

      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        await imported.evaluate(() => window.__openSettings("storage"));
        await imported.locator("#settings-import").click();
        await imported.locator("#import-choose-file").click();
        await imported.setInputFiles("#file-input", file);
        await closeSettings(imported);
        await imported.waitForFunction(
          (expected) => window.__pt.session().project_id() !== expected,
          sourceId,
          { timeout: 10000 }
        );
        const firstId = await imported.evaluate(() => window.__pt.session().project_id());
        assert(firstId && firstId !== sourceId, "file import reused the source identity");

        await imported.locator("#file-input").setInputFiles(file);
        await imported.waitForFunction(
          (expected) => window.__pt.session().project_id() !== expected,
          firstId,
          { timeout: 10000 }
        );
        const secondId = await imported.evaluate(() => window.__pt.session().project_id());
        assert(secondId !== firstId, "second import reused the first import's identity");

        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        assert(
          (await imported.locator(".project-card").count()) >= 2,
          "imports did not produce two local records"
        );
      } finally {
        await fresh.close();
        rmSync(file, { force: true });
      }
      assert(
        (await page.evaluate(() => window.__pt.session().project_id())) === sourceId,
        "source document identity changed"
      );
    });
    await runStep("importing a backup ZIP restores every project as copies", async () => {
      const fixtureDir = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/pxproj");
      const one = readFileSync(path.join(fixtureDir, "minimal.pxproj"));
      const two = readFileSync(path.join(fixtureDir, "frames_tags_animation.pxproj"));
      const encoder = new TextEncoder();
      const backup = Buffer.from(storeZip([
        {
          name: "backup.json",
          data: encoder.encode(JSON.stringify({
            format: "pixweft-backup",
            kind: "projects",
            version: 1,
            exportedAt: 1766534400000,
            projects: [
              { id: "old-1", name: "备份工程一", file: "one.pxproj", updatedAt: 1 },
              { id: "old-2", name: "备份工程二", file: "two.pxproj", updatedAt: 2 },
            ],
          })),
        },
        { name: "one.pxproj", data: one },
        { name: "two.pxproj", data: two },
      ]));
      const before = Buffer.from(backup);
      const zipPath = path.join(os.tmpdir(), `pixweft-backup-e2e-${process.pid}-${Date.now()}.zip`);
      writeFileSync(zipPath, backup);
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`backup import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await imported.evaluate(() => window.__openSettings("storage"));
        await imported.locator("#settings-import").click();
        await imported.locator("#import-choose-file").click();
        await imported.setInputFiles("#file-input", zipPath);
        await closeSettings(imported);
        await imported.waitForFunction(() => !document.querySelector("#loss-dialog").hidden, undefined, { timeout: 10000 });
        assert((await imported.locator("#loss-title").textContent()) === "备份导入结果",
          "backup import report missing");
        assert((await imported.locator("#loss-list li").count()) === 2,
          "backup import report should list both projects");
        assert(/已从备份导入 2 个工程/.test(await imported.locator("#loss-hint").textContent()),
          "backup import hint mismatch");
        await imported.locator("#loss-ok").click();
        await imported.waitForFunction(() => document.querySelector("#loss-dialog").hidden);
        assert((await imported.locator(".doc-tab.active .name").textContent()) === "备份工程一",
          "first restored project was not opened");
        const backupTabs = await imported.locator(".doc-tab .name").allTextContents();
        assert(backupTabs.filter((name) => name.startsWith("备份工程")).length === 1,
          "backup import should open only the first project");
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        assert((await imported.locator(".project-card").count()) >= 2,
          "backup import did not add two local records");
        const restored = await readProjectRecords(imported);
        assert(restored.length === 2 && restored.every((rec) => rec.name.startsWith("备份工程")),
          "backup import records mismatch");
        assert(readFileSync(zipPath).equals(before), "backup import mutated the source ZIP");
        rmSync(zipPath, { force: true });
        assert(!existsSync(zipPath), "source ZIP should be gone for the persistence check");
        await imported.reload();
        await waitSession(imported);
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        const afterReload = await readProjectRecords(imported);
        const restoredById = new Map(restored.map((rec) => [rec.id, rec]));
        assert(
          afterReload.length === 2 &&
            afterReload.every((rec) =>
              restoredById.get(rec.id)?.name === rec.name &&
              restoredById.get(rec.id)?.bytes.join(",") === rec.bytes.join(",")),
          "backup projects were lost or changed after deleting the source ZIP"
        );
        for (const rec of afterReload) {
          await openProjectCard(imported, rec.id);
          assert(
            (await imported.evaluate(() => window.__pt.session().project_id())) === rec.id,
            `restored project ${rec.name} did not open after reload`
          );
          await imported.locator("#btn-home").click();
          await imported.waitForSelector("#projects-dialog:not([hidden])");
        }
      } finally {
        rmSync(zipPath, { force: true });
        await fresh.close();
      }
      assert(backup.equals(before), "backup import mutated the source ZIP");
    });

    await runStep("importing a folder copies every .pxproj project", async () => {
      const fixtureDir = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/pxproj");
      const one = readFileSync(path.join(fixtureDir, "minimal.pxproj"));
      const two = readFileSync(path.join(fixtureDir, "frames_tags_animation.pxproj"));
      const folder = mkdtempSync(path.join(os.tmpdir(), "pixweft-folder-e2e-"));
      writeFileSync(path.join(folder, "folder-one.pxproj"), one);
      mkdirSync(path.join(folder, "nested"));
      writeFileSync(path.join(folder, "nested", "folder-two.pxproj"), two);
      writeFileSync(path.join(folder, "notes.txt"), "ignore");
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`folder import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await imported.evaluate(() => window.__openSettings("storage"));
        await imported.locator("#settings-import").click();
        await imported.waitForSelector("#import-dialog:not([hidden])");
        assert((await imported.locator("#import-choose-file").isVisible())
          && (await imported.locator("#import-choose-folder").isVisible()),
          "import chooser must offer file and folder sources");
        const [chooser] = await Promise.all([
          imported.waitForEvent("filechooser"),
          imported.locator("#import-choose-folder").click(),
        ]);
        await chooser.setFiles(folder);
        await closeSettings(imported);
        await imported.waitForFunction(() => !document.querySelector("#loss-dialog").hidden, undefined, { timeout: 10000 });
        assert((await imported.locator("#loss-title").textContent()) === "文件夹导入结果",
          "folder import report missing");
        assert((await imported.locator("#loss-list li").count()) === 2,
          "folder import report should list both projects");
        assert(/已从文件夹导入 2 个工程/.test(await imported.locator("#loss-hint").textContent()),
          "folder import hint mismatch");
        assert(/复制到本机工程库/.test(await imported.locator("#loss-hint").textContent()),
          "folder import hint must explain copy semantics");
        await imported.locator("#loss-ok").click();
        await imported.waitForFunction(() => document.querySelector("#loss-dialog").hidden);
        assert((await imported.locator(".doc-tab.active .name").textContent()) === "folder-one",
          "first folder project was not opened");
        const folderTabs = await imported.locator(".doc-tab .name").allTextContents();
        assert(folderTabs.filter((name) => name === "folder-one" || name === "folder-two").length === 1,
          "folder import should open only the first project");
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        assert((await imported.locator(".project-card").count()) >= 2,
          "folder import did not add two local records");
        const restored = await readProjectRecords(imported);
        assert(
          restored.length === 2 &&
            restored.map((rec) => rec.name).sort().join(",") === "folder-one,folder-two",
          "folder import records mismatch"
        );
        assert(
          readFileSync(path.join(folder, "folder-one.pxproj")).equals(one) &&
            readFileSync(path.join(folder, "nested", "folder-two.pxproj")).equals(two) &&
            readFileSync(path.join(folder, "notes.txt"), "utf8") === "ignore",
          "folder import modified source files"
        );
        rmSync(folder, { recursive: true, force: true });
        assert(!existsSync(folder), "source folder should be gone for the persistence check");
        await imported.reload();
        await waitSession(imported);
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        const afterReload = await readProjectRecords(imported);
        const restoredById = new Map(restored.map((rec) => [rec.id, rec]));
        assert(
          afterReload.length === 2 &&
            afterReload.every((rec) =>
              restoredById.get(rec.id)?.name === rec.name &&
              restoredById.get(rec.id)?.bytes.join(",") === rec.bytes.join(",")),
          "folder projects were lost or changed after deleting the source folder"
        );
        for (const rec of afterReload) {
          await openProjectCard(imported, rec.id);
          assert(
            (await imported.evaluate(() => window.__pt.session().project_id())) === rec.id,
            `folder project ${rec.name} did not open after reload`
          );
          await imported.locator("#btn-home").click();
          await imported.waitForSelector("#projects-dialog:not([hidden])");
        }
      } finally {
        await fresh.close();
        rmSync(folder, { recursive: true, force: true });
      }
    });

    await runStep("single project import survives deleting the source file", async () => {
      const fixtureDir = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/pxproj");
      const one = readFileSync(path.join(fixtureDir, "minimal.pxproj"));
      const sourcePath = path.join(os.tmpdir(), `pixweft-single-e2e-${process.pid}-${Date.now()}.pxproj`);
      const sourceName = path.basename(sourcePath, ".pxproj");
      writeFileSync(sourcePath, one);
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`single import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await openSettingsImport(imported);
        await imported.setInputFiles("#file-input", sourcePath);
        await imported.waitForFunction(
          (name) => document.querySelector(".doc-tab.active .name")?.textContent === name,
          sourceName,
          { timeout: 10000 }
        );
        const restored = await readProjectRecords(imported);
        const record = restored.find((rec) => rec.name === sourceName);
        assert(record && record.bytes.length > 0, "single import did not create a local record");
        assert(readFileSync(sourcePath).equals(one), "single import mutated the source .pxproj");
        rmSync(sourcePath, { force: true });
        assert(!existsSync(sourcePath), "source .pxproj should be gone for the persistence check");
        await imported.reload();
        await waitSession(imported);
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        const afterReload = await readProjectRecords(imported);
        const restoredAfterReload = afterReload.find((rec) => rec.id === record.id);
        assert(
          restoredAfterReload &&
            restoredAfterReload.name === sourceName &&
            restoredAfterReload.bytes.join(",") === record.bytes.join(","),
          "single project was lost or changed after deleting the source file"
        );
        await openProjectCard(imported, record.id);
        assert(
          (await imported.evaluate(() => window.__pt.session().project_id())) === record.id,
          "single project did not open after deleting the source file"
        );
      } finally {
        rmSync(sourcePath, { force: true });
        await fresh.close();
      }
    });

    await runStep("corrupt backup and folder entries are reported without clearing the library", async () => {
      const fixtureDir = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/pxproj");
      const one = readFileSync(path.join(fixtureDir, "minimal.pxproj"));
      const encoder = new TextEncoder();
      const folder = mkdtempSync(path.join(os.tmpdir(), "pixweft-corrupt-e2e-"));
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`corrupt import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await newCanvas(imported, 16, 16, "keep-me");
        await clickCanvasPixel(imported, 2, 2);
        await saveNow(imported);
        const keptBefore = await readProjectRecords(imported);
        assert(keptBefore.length === 1 && keptBefore[0].name === "keep-me",
          "pre-existing project missing");

        const badBackupVariants = [
          ["path traversal", storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({
                version: 1,
                projects: [{ file: "evil.pxproj", name: "evil" }],
              })),
            },
            { name: "evil.pxproj", data: one },
            { name: "../escape.pxproj", data: one },
          ]), /ZIP 无法读取/],
          ["compressed entries", patchZipMethod(storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({
                version: 1,
                projects: [{ file: "A.pxproj", name: "A" }],
              })),
            },
            { name: "A.pxproj", data: one },
          ])), /仅支持未压缩存储/],
          ["future version", storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({ version: 2, projects: [] })),
            },
          ]), /不支持的备份版本/],
          ["full backup", storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({
                format: "pixweft-backup",
                kind: "full",
                version: 1,
                projects: [],
              })),
            },
          ]), /全量应用备份/],
          ["unlisted file", storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({
                version: 1,
                projects: [{ file: "A.pxproj", name: "A" }],
              })),
            },
            { name: "A.pxproj", data: one },
            { name: "extra.txt", data: encoder.encode("extra") },
          ]), /未列出的文件/],
        ];
        for (const [label, buffer, pattern] of badBackupVariants) {
          await imported.evaluate(() => {
            const toast = document.querySelector("#toast");
            toast.hidden = true;
            toast.textContent = "";
          });
          await openSettingsImport(imported);
          await imported.setInputFiles("#file-input", {
            name: "bad-backup.zip",
            mimeType: "application/zip",
            buffer: Buffer.from(buffer),
          });
          await imported.waitForFunction(
            (source) => new RegExp(source).test(document.querySelector("#toast").textContent),
            pattern.source,
            { timeout: 10000 }
          );
          const after = await readProjectRecords(imported);
          assert(
            after.length === 1 &&
              after[0].id === keptBefore[0].id &&
              after[0].bytes.join(",") === keptBefore[0].bytes.join(","),
            `${label}: rejected backup changed the library`
          );
        }

        const partialBackup = Buffer.from(storeZip([
          {
            name: "backup.json",
            data: encoder.encode(JSON.stringify({
              format: "pixweft-backup",
              kind: "projects",
              version: 1,
              projects: [
                { file: "good.pxproj", name: "备份好工程" },
                { file: "bad.pxproj", name: "备份坏工程" },
              ],
            })),
          },
          { name: "good.pxproj", data: one },
          { name: "bad.pxproj", data: encoder.encode("not a project") },
        ]));
        await openSettingsImport(imported);
        await imported.setInputFiles("#file-input", {
          name: "pixweft-backup-partial.zip",
          mimeType: "application/zip",
          buffer: partialBackup,
        });
        await imported.waitForFunction(() => !document.querySelector("#loss-dialog").hidden, undefined, { timeout: 10000 });
        assert((await imported.locator("#loss-title").textContent()) === "备份导入结果",
          "partial backup report missing");
        const partialLines = await imported.locator("#loss-list li").allTextContents();
        assert(partialLines.some((line) => /^已导入：备份好工程/.test(line)),
          "good backup entry was not imported");
        assert(partialLines.some((line) => /^失败：备份坏工程（/.test(line)),
          "corrupt backup entry was not reported");
        assert(/已从备份导入 1 个工程，1 个失败/.test(await imported.locator("#loss-hint").textContent()),
          "partial backup hint mismatch");
        await imported.locator("#loss-ok").click();
        await imported.waitForFunction(() => document.querySelector("#loss-dialog").hidden);
        const withGood = await readProjectRecords(imported);
        assert(withGood.length === 2, "partial backup did not add exactly one record");
        assert(
          withGood.some((rec) =>
            rec.id === keptBefore[0].id &&
            rec.name === "keep-me" &&
            rec.bytes.join(",") === keptBefore[0].bytes.join(",")),
          "partial backup overwrote the existing project"
        );
        assert(withGood.some((rec) => rec.name === "备份好工程"), "restored good project missing");

        writeFileSync(path.join(folder, "good-folder.pxproj"), one);
        writeFileSync(path.join(folder, "bad-folder.pxproj"), "not a project");
        writeFileSync(path.join(folder, "notes.txt"), "ignore");
        await imported.evaluate(() => window.__openSettings("storage"));
        await imported.locator("#settings-import").click();
        await imported.waitForSelector("#import-dialog:not([hidden])");
        const [chooser] = await Promise.all([
          imported.waitForEvent("filechooser"),
          imported.locator("#import-choose-folder").click(),
        ]);
        await chooser.setFiles(folder);
        await closeSettings(imported);
        await imported.waitForFunction(() => !document.querySelector("#loss-dialog").hidden, undefined, { timeout: 10000 });
        assert((await imported.locator("#loss-title").textContent()) === "文件夹导入结果",
          "partial folder report missing");
        const folderLines = await imported.locator("#loss-list li").allTextContents();
        assert(folderLines.some((line) => /^已导入：.*good-folder\.pxproj$/.test(line)),
          "good folder entry was not imported");
        assert(folderLines.some((line) => /^失败：.*bad-folder\.pxproj（/.test(line)),
          "corrupt folder entry was not reported");
        assert(/已从文件夹导入 1 个工程，1 个失败/.test(await imported.locator("#loss-hint").textContent()),
          "partial folder hint mismatch");
        await imported.locator("#loss-ok").click();
        await imported.waitForFunction(() => document.querySelector("#loss-dialog").hidden);
        const withFolder = await readProjectRecords(imported);
        assert(withFolder.length === 3, "partial folder import did not add exactly one record");
        assert(withFolder.some((rec) => rec.name === "good-folder"), "restored folder project missing");
        assert(
          withFolder.some((rec) =>
            rec.name === "keep-me" &&
            rec.id === keptBefore[0].id &&
            rec.bytes.join(",") === keptBefore[0].bytes.join(",")),
          "partial folder import changed the existing project"
        );
      } finally {
        await fresh.close();
        rmSync(folder, { recursive: true, force: true });
      }
    });

    await runStep("project gallery lists, continues and creates projects", async () => {
      await newCanvas(page, 16, 16, "gallery");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      await saveNow(page);

      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      assert(
        /工程库/.test(await page.locator("#projects-title").textContent()),
        "gallery title missing"
      );
      assert((await page.locator(".project-card").count()) >= 1, "gallery has no project cards");
      // Desktop follows the prototype: the library list comes first, no continue hero.
      assert(await page.locator("#home-hero").evaluate((el) => getComputedStyle(el).display === "none"),
        "desktop home should not show the continue hero");
      await page.locator(".project-card").first().click();
      await waitSession(page);
      assert(await page.locator("#projects-dialog").isHidden(), "gallery did not close");

      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.locator("#projects-new").click();
      await page.locator("#new-width").fill("20");
      await page.locator("#new-height").fill("20");
      await page.locator("#new-create").click();
      await page.waitForFunction(() => window.__pt.session().canvas_width() === 20);
      assert(await page.locator("#projects-dialog").isHidden(), "new did not close the gallery");

      await saveNow(page);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.locator(".project-card").first().click();
      await waitSession(page);
      assert(await page.locator("#projects-dialog").isHidden(), "card did not close the gallery");

      // Phone: the gallery sheet stays on screen.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      const fit = await page.evaluate(() => {
        const sheet = document.querySelector("#projects-dialog .gallery").getBoundingClientRect();
        return { left: sheet.left, right: sheet.right, width: window.innerWidth };
      });
      assert(fit.left >= 0 && fit.right <= fit.width + 1, "gallery overflows a phone");
      assert(!(await page.locator("#projects-continue").isHidden()), "phone continue button is hidden");
      const heroLayout = await page.evaluate(() => {
        const hero = document.querySelector("#home-hero").getBoundingClientRect();
        const name = document.querySelector("#home-hero-name").getBoundingClientRect();
        const button = document.querySelector("#projects-continue").getBoundingClientRect();
        const row = document.querySelector(".home-hero-title-row");
        return {
          height: hero.height,
          buttonRightOfName: button.left >= name.right - 1,
          sameRow: Math.abs((button.top + button.bottom) / 2 - (name.top + name.bottom) / 2) <= 12,
          fits: row.scrollWidth <= row.clientWidth + 1,
        };
      });
      assert(heroLayout.height <= 132, `phone hero is ${heroLayout.height}px, expected compact <=132px`);
      assert(heroLayout.buttonRightOfName && heroLayout.sameRow,
        `continue button is not beside the project name: ${JSON.stringify(heroLayout)}`);
      assert(heroLayout.fits, `phone hero title row overflows: ${JSON.stringify(heroLayout)}`);
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
    });
    await runStep("home library follows views, sort, search, categories and archive locally", async () => {
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const p = await fresh.newPage();
        p.on("pageerror", (error) => pageErrors.push(`home-library: ${String(error)}`));
        await p.goto(`${base}/?debug=1`);
        await waitSession(p);
        await newCanvas(p, 16, 16, "Alpha");
        await saveNow(p);
        await newCanvas(p, 32, 24, "Beta");
        await saveNow(p);
        await newCanvas(p, 8, 8, "Gamma");
        await saveNow(p);
        const before = await readProjectRecords(p);
        assert(before.length === 3, "home library fixture did not save three projects");

        await p.locator("#btn-home").click();
        await p.waitForSelector("#projects-dialog:not([hidden])");
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3);
        // All projects render at once (no four-card fold) and derived metadata is present.
        const metaAlpha = await p.locator('.project-item', { hasText: "Alpha" }).locator(".project-meta").textContent();
        assert(/16 × 16/.test(metaAlpha) && /未分类/.test(metaAlpha) && /(B|KB|MB)$/.test(metaAlpha),
          `card metadata missing derived stats: ${metaAlpha}`);
        assert(await p.locator("#projects-more").isHidden(), "old expand-all button should stay hidden");
        // Legacy records without derived stats are backfilled from their bytes on Home.
        await p.evaluate(() => new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool");
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction(["projectMeta"], "readwrite");
            const os = tx.objectStore("projectMeta");
            const all = os.getAll();
            all.onsuccess = () => {
              for (const rec of all.result) {
                delete rec.width;
                delete rec.height;
                delete rec.frameCount;
                os.put(rec);
              }
            };
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          };
          req.onerror = () => reject(req.error);
        }));
        await p.evaluate(() => document.querySelector("#projects-cancel").click());
        await p.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
        await p.locator("#btn-home").click();
        await p.waitForSelector("#projects-dialog:not([hidden])");
        await p.waitForFunction(() => [...document.querySelectorAll(".project-item .project-meta")]
          .some((el) => /16 × 16/.test(el.textContent || "")));
        const backfilled = await p.evaluate(() => new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool");
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction(["projectMeta"], "readonly");
            const all = tx.objectStore("projectMeta").getAll();
            all.onsuccess = () => resolve(all.result.map((rec) => [rec.width, rec.height, rec.frameCount]));
            tx.onerror = () => reject(tx.error);
          };
          req.onerror = () => reject(req.error);
        }));
        assert(backfilled.some((stats) => stats[0] === 16 && stats[1] === 16 && stats[2] === 1),
          `legacy project stats were not backfilled: ${JSON.stringify(backfilled)}`);

        // Desktop layout follows the prototype: fixed title first, view segment in the right tools, no hero.
        const deskLayout = await p.evaluate(() => {
          const rect = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const b = el.getBoundingClientRect();
            return { left: b.left, right: b.right, display: getComputedStyle(el).display };
          };
          const seg = document.querySelector("#libView");
          const headKids = [...document.querySelector(".lib-head").children]
            .filter((el) => getComputedStyle(el).display !== "none")
            .map((el) => el.className);
          const center = (sel) => {
            const el = document.querySelector(sel);
            if (!el || getComputedStyle(el).display === "none") return null;
            const b = el.getBoundingClientRect();
            return +(b.top + b.height / 2).toFixed(1);
          };
          const titleStyle = getComputedStyle(document.querySelector("#libTitle"));
          return {
            title: document.querySelector("#libTitle").textContent.trim(),
            titleRect: rect("#libTitle"),
            viewRect: rect("#libView"),
            viewInTools: Boolean(seg.closest(".lib-tools")),
            segLabels: [...seg.querySelectorAll("button span")].map((s) => s.textContent.trim()).join(","),
            filterDisplay: getComputedStyle(document.querySelector("#libFilter")).display,
            sortDisplay: getComputedStyle(document.querySelector("#libSort")).display,
            newDisplay: getComputedStyle(document.querySelector("#projects-new")).display,
            heroDisplay: getComputedStyle(document.querySelector("#home-hero")).display,
            firstHeadKid: headKids[0] || "",
            titleFont: titleStyle.fontSize,
            titleMarginBottom: titleStyle.marginBottom,
            centers: {
              title: center("#libTitle"), count: center("#projects-count"), seg: center("#libView"),
              sort: center("#libSort"), more: center("#libMore"), newBtn: center("#projects-new"),
            },
          };
        });
        assert(deskLayout.title === "全部工程", `desktop library title should be fixed: ${JSON.stringify(deskLayout)}`);
        assert(deskLayout.titleRect.left < deskLayout.viewRect.left
          && deskLayout.firstHeadKid.includes("lib-title-wrap"),
          `library title should be the first element on the left: ${JSON.stringify(deskLayout)}`);
        assert(deskLayout.viewInTools && deskLayout.segLabels === "网格,列表,时间轴",
          `view switcher should sit in the right tools with labels: ${JSON.stringify(deskLayout)}`);
        assert(deskLayout.filterDisplay === "none" && deskLayout.sortDisplay !== "none" && deskLayout.newDisplay !== "none",
          `desktop library tools visibility wrong: ${JSON.stringify(deskLayout)}`);
        assert(deskLayout.heroDisplay === "none", `desktop home should hide the hero: ${JSON.stringify(deskLayout)}`);
        const headCenters = Object.values(deskLayout.centers).filter((value) => value !== null);
        assert(Math.max(...headCenters) - Math.min(...headCenters) <= 0.6,
          `library title, count and right tools should share one vertical center: ${JSON.stringify(deskLayout.centers)}`);
        assert(deskLayout.titleFont === "26px" && deskLayout.titleMarginBottom === "0px",
          `library title should use the 26px display heading without dialog margins: ${deskLayout.titleFont}/${deskLayout.titleMarginBottom}`);

        // Grid columns follow the prototype width tiers.
        const columnCount = () => p.evaluate(() => {
          const list = document.querySelector("#projects-list");
          return list && !list.hidden && list.dataset.lv === "grid"
            ? getComputedStyle(list).gridTemplateColumns.split(" ").filter(Boolean).length
            : 0;
        });
        for (const [width, expected] of [[1440, 5], [1280, 4], [1024, 4], [900, 3], [768, 3], [600, 3], [390, 2]]) {
          await p.setViewportSize({ width, height: width <= 390 ? 844 : 800 });
          await p.waitForTimeout(140);
          const cols = await columnCount();
          assert(cols === expected, `${width}px should show ${expected} columns, got ${cols}`);
        }
        await p.setViewportSize({ width: 1280, height: 800 });
        await p.waitForTimeout(150);

        // Search by dimension, category, and empty state with a clear button.
        await p.locator("#home-search").fill("32x24");
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 1
          && /Beta/.test(document.querySelector("#projects-list").textContent));
        await p.locator("#home-search").fill("未分类");
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3);
        await p.locator("#home-search").fill("没有这个工程");
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 0
          && Boolean(document.querySelector("#hClearQ")));
        await p.locator("#hClearQ").click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3
          && document.querySelector("#home-search").value === "");

        // List view + sort menu: three keys × two directions, one active chip.
        await p.locator('#libView [data-lv="list"]').click();
        await p.locator("#libSort").click();
        await p.waitForFunction(() => !document.querySelector("#library-menu").hidden);
        const sortMenu = await p.evaluate(() => {
          const menu = document.querySelector("#library-menu");
          const box = menu.getBoundingClientRect();
          const px = (v) => +v.toFixed(1);
          const textLeft = (el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return px(range.getBoundingClientRect().left);
          };
          const label = menu.querySelector(".menu-label");
          const note = menu.querySelector(".menu-note");
          const rows = [...menu.querySelectorAll(".menu-sort-row")].map((row) => {
            const rowBox = row.getBoundingClientRect();
            return {
              text: row.querySelector(".mi-tx").textContent,
              icon: Boolean(row.querySelector(".mi-ic svg")),
              on: row.classList.contains("is-on"),
              textLeft: px(row.querySelector(".mi-tx").getBoundingClientRect().left),
              clipped: row.scrollWidth > row.clientWidth + 0.5,
              right: px(rowBox.right),
              dirs: [...row.querySelectorAll(".menu-dir")].map((b) => ({
                text: b.textContent,
                act: b.dataset.libact,
                on: b.classList.contains("is-on"),
                checked: b.getAttribute("aria-checked"),
                bg: getComputedStyle(b).backgroundColor,
                color: getComputedStyle(b).color,
                right: px(b.getBoundingClientRect().right),
              })),
            };
          });
          return {
            width: box.width,
            labelLeading: px(textLeft(label) - box.left),
            labelColor: getComputedStyle(label).color,
            labelFont: parseFloat(getComputedStyle(label).fontSize),
            labelWeight: Number(getComputedStyle(label).fontWeight),
            firstRowTextLeft: rows[0]?.textLeft ?? 0,
            rows,
            noteFont: note ? parseFloat(getComputedStyle(note).fontSize) : 99,
            noteOpacity: note ? parseFloat(getComputedStyle(note).opacity) : 1,
          };
        });
        assert(sortMenu.width <= 300, `sort menu grew past its max width: ${sortMenu.width}`);
        assert(sortMenu.rows.map((row) => row.text).join(",") === "名称,创建时间,编辑时间",
          `sort menu should list name, created and edited time: ${JSON.stringify(sortMenu.rows.map((r) => r.text))}`);
        assert(sortMenu.rows.every((row) => row.icon && !row.clipped && row.dirs.every((d) => d.right <= row.right + 0.5)),
          `sort rows need an icon and both direction chips inside the menu: ${JSON.stringify(sortMenu.rows)}`);
        const expectedDirs = [
          [["A→Z", "lsort:name:asc"], ["Z→A", "lsort:name:desc"]],
          [["新→旧", "lsort:created:desc"], ["旧→新", "lsort:created:asc"]],
          [["新→旧", "lsort:edit:desc"], ["旧→新", "lsort:edit:asc"]],
        ];
        assert(sortMenu.rows.every((row, i) => row.dirs.map((d) => d.text).join("|") === expectedDirs[i].map((d) => d[0]).join("|")
          && row.dirs.map((d) => d.act).join("|") === expectedDirs[i].map((d) => d[1]).join("|")),
          `sort direction chips are wrong: ${JSON.stringify(sortMenu.rows.map((r) => r.dirs))}`);
        const onChips = sortMenu.rows.flatMap((row) => row.dirs.filter((d) => d.on));
        assert(onChips.length === 1 && onChips[0].act === "lsort:edit:desc" && onChips[0].checked === "true"
          && sortMenu.rows.filter((row) => row.on).map((row) => row.text).join(",") === "编辑时间",
          `sort menu should mark exactly the active key and direction: ${JSON.stringify(sortMenu.rows)}`);
        const offChip = sortMenu.rows[0].dirs.find((d) => !d.on);
        assert(offChip.bg === "rgba(0, 0, 0, 0)" && onChips[0].bg !== offChip.bg && onChips[0].color !== offChip.color,
          `only the active direction chip should be filled: ${JSON.stringify({ off: offChip, on: onChips[0] })}`);
        assert(sortMenu.labelLeading <= 16 && sortMenu.firstRowTextLeft > sortMenu.labelLeading + 12
          && sortMenu.labelFont <= 11 && sortMenu.labelWeight >= 600 && sortMenu.labelColor !== onChips[0].color,
          `sort menu label should lead from the menu edge, not float over the items: ${JSON.stringify(sortMenu)}`);
        assert(sortMenu.noteFont <= 10 && sortMenu.noteOpacity < 1,
          `sort menu footer note should stay quiet: ${sortMenu.noteFont}/${sortMenu.noteOpacity}`);
        await p.locator('#library-menu [data-libact="lsort:name:asc"]').click();
        await p.waitForFunction(() => document.querySelector("#projects-list").dataset.lv === "list"
          && [...document.querySelectorAll(".project-name")].map((n) => n.textContent).join(",") === "Alpha,Beta,Gamma");
        assert(await p.evaluate(() => localStorage.getItem("pixeltool:library:view")) === "list"
          && await p.evaluate(() => localStorage.getItem("pixeltool:library:sort")) === "name:asc",
          "view/sort preference not stored locally");
        assert((await p.locator("#libSortTxt").textContent()) === "名称 A→Z",
          "sort toolbar should spell out the key and direction");
        await p.reload();
        await waitSession(p);
        await p.locator("#btn-home").click();
        await p.waitForSelector("#projects-dialog:not([hidden])");
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3);
        const restored = await p.evaluate(() => ({
          view: document.querySelector("#projects-list").dataset.lv,
          sort: document.querySelector("#libSortTxt").textContent,
          names: [...document.querySelectorAll(".project-name")].map((n) => n.textContent).join(","),
        }));
        assert(restored.view === "list" && restored.sort === "名称 A→Z" && restored.names === "Alpha,Beta,Gamma",
          `view/sort preference did not survive reload: ${JSON.stringify(restored)}`);

        // List rows: no header row; name, time and ⋯ share one line and every
        // row lines up on the same edges.
        const listLayout = await p.evaluate(() => {
          const rows = [...document.querySelectorAll("#projects-list .project-card.lrow")];
          const px = (v) => +v.toFixed(1);
          const rects = rows.map((row) => {
            const name = row.querySelector(".project-name").getBoundingClientRect();
            const timeEl = row.querySelector(".c-time");
            const time = timeEl.getBoundingClientRect();
            const btn = row.querySelector(".project-menu-btn").getBoundingClientRect();
            const thumb = row.querySelector(".project-thumb").getBoundingClientRect();
            const box = row.getBoundingClientRect();
            return {
              nameLeft: px(name.left), thumbLeft: px(thumb.left),
              timeRight: px(box.right - time.right), btnRight: px(box.right - btn.right),
              timeBeforeBtn: time.right <= btn.left + 0.5,
              timeVisible: time.width > 0 && getComputedStyle(timeEl).display !== "none",
              onTitleLine: Math.abs(((time.top + time.bottom) / 2) - ((name.top + name.bottom) / 2)) <= 2,
            };
          });
          const spread = (key) => Math.max(...rects.map((r) => r[key])) - Math.min(...rects.map((r) => r[key]));
          return {
            count: rects.length,
            head: document.querySelectorAll("#projects-list .lhead").length,
            nameSpread: spread("nameLeft"), thumbSpread: spread("thumbLeft"),
            timeSpread: spread("timeRight"), btnSpread: spread("btnRight"),
            allTimeVisible: rects.every((r) => r.timeVisible && r.onTitleLine && r.timeBeforeBtn),
          };
        });
        assert(listLayout.count === 3 && listLayout.head === 0 && listLayout.nameSpread <= 0.6
          && listLayout.thumbSpread <= 0.6 && listLayout.timeSpread <= 0.6 && listLayout.btnSpread <= 0.6
          && listLayout.allTimeVisible,
          `list rows should have one aligned two-line layout with inline time: ${JSON.stringify(listLayout)}`);

        // Rename Beta to bump its edit time while its creation time stays put.
        const betaRow = p.locator(".project-card", { hasText: "Beta" });
        await betaRow.locator(".project-menu-btn").click();
        await betaRow.locator(".project-action", { hasText: "改名…" }).click();
        await p.waitForSelector("#project-action-dialog:not([hidden])");
        await p.locator("#project-action-name").fill("Beta 2");
        await p.locator("#project-action-ok").click();
        await p.waitForFunction(() => document.querySelector("#project-action-dialog").hidden
          && [...document.querySelectorAll(".project-name")].some((n) => n.textContent === "Beta 2"));
        const namesNow = () => p.evaluate(() => [...document.querySelectorAll(".project-name")].map((n) => n.textContent).join(","));

        // Created time vs edit time sort in both directions.
        await p.locator("#libSort").click();
        await p.locator('#library-menu [data-libact="lsort:created:desc"]').click();
        await p.waitForFunction(() => [...document.querySelectorAll(".project-name")].map((n) => n.textContent).join(",") === "Gamma,Beta 2,Alpha");
        await p.locator("#libSort").click();
        await p.locator('#library-menu [data-libact="lsort:created:asc"]').click();
        await p.waitForFunction(() => [...document.querySelectorAll(".project-name")].map((n) => n.textContent).join(",") === "Alpha,Beta 2,Gamma");
        await p.locator("#libSort").click();
        await p.locator('#library-menu [data-libact="lsort:edit:desc"]').click();
        await p.waitForFunction(() => [...document.querySelectorAll(".project-name")].map((n) => n.textContent).join(",") === "Beta 2,Gamma,Alpha");
        await p.locator("#libSort").click();
        await p.locator('#library-menu [data-libact="lsort:edit:asc"]').click();
        await p.waitForFunction(() => [...document.querySelectorAll(".project-name")].map((n) => n.textContent).join(",") === "Alpha,Gamma,Beta 2");
        assert(await namesNow() === "Alpha,Gamma,Beta 2", "edit time ascending order wrong");

        // Timeline: plain bucket labels, full-width rows, buckets follow the
        // active time key; name order degrades to a flat list.
        await p.locator("#libSort").click();
        await p.locator('#library-menu [data-libact="lsort:created:desc"]').click();
        await p.waitForFunction(() => [...document.querySelectorAll(".project-name")].map((n) => n.textContent).join(",") === "Gamma,Beta 2,Alpha");
        await p.locator('#libView [data-lv="time"]').click();
        await p.waitForFunction(() => document.querySelector("#projects-list").dataset.lv === "time"
          && document.querySelectorAll(".tgroup").length >= 1
          && document.querySelectorAll(".project-item").length === 3);
        const timeLayout = await p.evaluate(() => {
          const list = document.querySelector("#projects-list");
          const rows = [...list.querySelectorAll(".project-card.lrow")];
          const group = list.querySelector(".tgroup");
          const label = group?.querySelector(".tg-label");
          return {
            rails: list.querySelectorAll(".tg-rail, .tg-dot").length,
            groupCount: list.querySelectorAll(".tgroup").length,
            label: label?.firstChild?.textContent?.trim() ?? "",
            count: label?.querySelector("em")?.textContent ?? "",
            labelLeft: label ? +label.getBoundingClientRect().left.toFixed(1) : -1,
            rowLeft: rows[0] ? +rows[0].getBoundingClientRect().left.toFixed(1) : -2,
            rowWidth: rows[0] ? +rows[0].getBoundingClientRect().width.toFixed(1) : 0,
            listWidth: +list.getBoundingClientRect().width.toFixed(1),
            flat: rows.length,
          };
        });
        assert(timeLayout.rails === 0 && timeLayout.groupCount === 1 && timeLayout.label === "今天"
          && timeLayout.count === "3" && timeLayout.flat === 3,
          `timeline should group with a plain text label and no rail or dot: ${JSON.stringify(timeLayout)}`);
        assert(Math.abs(timeLayout.labelLeft - timeLayout.rowLeft) <= 2 && timeLayout.rowWidth >= timeLayout.listWidth - 1,
          `timeline label and rows must share one left edge at full width: ${JSON.stringify(timeLayout)}`);
        await p.locator("#libSort").click();
        await p.locator('#library-menu [data-libact="lsort:name:asc"]').click();
        await p.waitForFunction(() => document.querySelector("#projects-list").dataset.lv === "time"
          && [...document.querySelectorAll(".project-name")].map((n) => n.textContent).join(",") === "Alpha,Beta 2,Gamma");
        assert(await p.evaluate(() => document.querySelectorAll("#projects-list .tgroup").length) === 0,
          "timeline under name order should be a flat list without time buckets");
        await p.locator("#libSort").click();
        await p.locator('#library-menu [data-libact="lsort:edit:desc"]').click();
        await p.locator('#libView [data-lv="grid"]').click();
        await p.waitForFunction(() => document.querySelector("#projects-list").dataset.lv === "grid");

        // Grid card ⋯ menu must escape the card and use the flat menu row look.
        const cardForMenu = p.locator(".project-card", { hasText: "Gamma" });
        await cardForMenu.locator(".project-menu-btn").click();
        await p.waitForSelector("#projects-list .project-card .project-menu:not([hidden])");
        const cardMenu = await p.evaluate(() => {
          const menu = document.querySelector("#projects-list .project-menu:not([hidden])");
          const card = menu.closest(".project-card");
          const host = document.querySelector("#projects-list");
          const box = menu.getBoundingClientRect();
          const hostBox = host.getBoundingClientRect();
          const cardBox = card.getBoundingClientRect();
          const first = menu.querySelector(".project-action");
          return {
            box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height },
            host: { left: hostBox.left, right: hostBox.right, top: hostBox.top, bottom: hostBox.bottom },
            cardOverflow: getComputedStyle(card).overflow,
            pastCard: box.bottom > cardBox.bottom || box.right > cardBox.right,
            hitOk: [...menu.querySelectorAll(".project-action")].every((b) => {
              const r = b.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return hit === b || b.contains(hit);
            }),
            items: [...menu.querySelectorAll(".project-action")].map((b) => b.textContent),
            firstBg: getComputedStyle(first).backgroundColor,
            firstFont: parseFloat(getComputedStyle(first).fontSize),
            firstHeight: first.getBoundingClientRect().height,
          };
        });
        assert(cardMenu.cardOverflow === "visible", `grid card must not clip its own menu: ${cardMenu.cardOverflow}`);
        assert(cardMenu.box.width >= 170 && cardMenu.box.height >= 200 && cardMenu.hitOk
          && cardMenu.box.bottom <= cardMenu.host.bottom + 0.5 && cardMenu.box.right <= cardMenu.host.right + 0.5
          && cardMenu.box.left >= cardMenu.host.left - 0.5 && cardMenu.box.top >= cardMenu.host.top - 0.5,
          `grid card menu should open fully inside the library area: ${JSON.stringify(cardMenu)}`);
        assert(cardMenu.items.join("|") === "改名…|复制工程|导出…|归入分类标签…|在文件夹中显示|归档|删除工程…",
          `card menu items changed: ${cardMenu.items.join("|")}`);
        assert(cardMenu.firstBg === "rgba(0, 0, 0, 0)" && cardMenu.firstFont >= 12.5 && cardMenu.firstHeight >= 32,
          `card menu items should be plain menu rows, not grey pills: ${JSON.stringify(cardMenu)}`);
        await p.locator("#libTitle").click();
        await p.waitForFunction(() => document.querySelectorAll("#projects-list .project-menu").length === 0
          || document.querySelectorAll("#projects-list .project-menu:not([hidden])").length === 0);

        // More menu: one flat list, no redundant 整理/文件 headings or dividers.
        await p.locator("#libMore").click();
        await p.waitForFunction(() => !document.querySelector("#library-menu").hidden);
        const moreMenu = await p.evaluate(() => {
          const menu = document.querySelector("#library-menu");
          return {
            labels: menu.querySelectorAll(".menu-label").length,
            seps: menu.querySelectorAll(".menu-sep").length,
            items: [...menu.querySelectorAll(".menu-item")].map((b) => b.querySelector(".mi-tx").textContent),
            note: Boolean(menu.querySelector(".menu-note")),
          };
        });
        assert(moreMenu.labels === 0 && moreMenu.seps === 0 && moreMenu.note
          && moreMenu.items.join("|") === "多选|新建分类标签…|打开工程 / 导入图像…",
          `more menu should be one flat group: ${JSON.stringify(moreMenu)}`);
        await p.locator("#libMore").click();
        await p.waitForFunction(() => document.querySelector("#library-menu").hidden);

        // Create a local-only category, move Alpha into it.
        await p.locator("#chipAdd").click();
        await p.waitForSelector("#project-action-dialog:not([hidden])");
        // Label sits above the field with a clear gap; it must never collide
        // with the input's top border or focus ring.
        const actionField = await p.evaluate(() => {
          const label = document.querySelector("#project-action-name-row label").getBoundingClientRect();
          const input = document.querySelector("#project-action-name").getBoundingClientRect();
          return {
            gap: +(input.top - label.bottom).toFixed(1),
            inputHeight: +input.height.toFixed(1),
            inputWidth: +input.width.toFixed(1),
          };
        });
        assert(actionField.gap >= 3 && actionField.gap <= 8 && actionField.inputHeight >= 34 && actionField.inputWidth >= 200,
          `project action field layout invalid: ${JSON.stringify(actionField)}`);
        await p.locator("#project-action-name").fill("角色");
        await p.locator("#project-action-ok").click();
        await p.waitForFunction(() => document.querySelector("#project-action-dialog").hidden
          && [...document.querySelectorAll("#libChips .lchip")].some((el) => /角色/.test(el.textContent)));
        await p.locator("#libChips .lchip", { hasText: "全部" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3);
        const alphaCard = p.locator(".project-card", { hasText: "Alpha" });
        await alphaCard.locator(".project-menu-btn").click();
        await alphaCard.locator(".project-action", { hasText: "归入分类标签" }).click();
        await p.waitForSelector("#library-move-dialog:not([hidden])");
        await p.locator(".library-move-item", { hasText: "角色" }).click();
        await p.waitForFunction(() => document.querySelector("#library-move-dialog").hidden);
        const localMeta = await p.evaluate(() => JSON.parse(localStorage.getItem("pixeltool:library:meta") || "{}"));
        assert(Object.values(localMeta).some((entry) => entry.category && entry.category !== "inbox"),
          "category assignment not stored locally");
        await p.locator("#libChips .lchip", { hasText: "角色" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 1
          && /Alpha/.test(document.querySelector("#projects-list").textContent));
        assert((await p.locator("#libTitle").textContent()).trim() === "全部工程",
          "library title must stay fixed when a category chip is selected");

        // Archive from card menu, check archive empty/non-empty states, restore.
        await p.locator("#libChips .lchip", { hasText: "全部" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3);
        const betaCard = p.locator(".project-card", { hasText: "Beta" });
        await betaCard.locator(".project-menu-btn").click();
        await betaCard.locator(".project-action", { hasText: "归档" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 2);
        await p.locator("#libChips .lchip", { hasText: "归档" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 1
          && /Beta/.test(document.querySelector("#projects-list").textContent));
        assert((await p.locator("#libTitle").textContent()).trim() === "全部工程",
          "library title must stay fixed when the archive chip is selected");
        const archivedCard = p.locator(".project-card", { hasText: "Beta" });
        await archivedCard.locator(".project-menu-btn").click();
        await archivedCard.locator(".project-action", { hasText: "恢复归档" }).click();
        await p.waitForFunction(() => document.querySelector("#projects-list .empty")
          && /归档是空的/.test(document.querySelector("#projects-list").textContent));

        // Card menu export opens the normal export dialog for that project.
        await p.locator("#libChips .lchip", { hasText: "全部" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3);
        const gammaCard = p.locator(".project-card", { hasText: "Gamma" });
        await gammaCard.locator(".project-menu-btn").click();
        await gammaCard.locator(".project-action", { hasText: "导出…" }).click();
        await p.waitForSelector("#export-dialog:not([hidden])", { timeout: 10000 });
        await p.locator("#export-cancel").click();
        await p.waitForFunction(() => document.querySelector("#export-dialog").hidden);
        await p.locator("#btn-home").click();
        await p.waitForSelector("#projects-dialog:not([hidden])");

        // Editing bytes were never touched by local library metadata.
        const after = await readProjectRecords(p);
        const byId = new Map(before.map((rec) => [rec.id, rec]));
        assert(after.length === 3 && after.every((rec) => byId.get(rec.id)?.bytes.join(",") === rec.bytes.join(",")),
          "library metadata wrote into .pxproj bytes");

        // Narrow layout: funnel owns view/sort, title row hides duplicate new.
        await p.setViewportSize({ width: 390, height: 844 });
        await p.waitForTimeout(120);
        const narrow = await p.evaluate(() => {
          const list = document.querySelector("#projects-list");
          return {
            filter: getComputedStyle(document.querySelector("#libFilter")).display,
            view: getComputedStyle(document.querySelector("#libView")).display,
            sort: getComputedStyle(document.querySelector("#libSort")).display,
            newBtn: getComputedStyle(document.querySelector("#projects-new")).display,
            title: document.querySelector("#libTitle").textContent.trim(),
            chipAddLabel: document.querySelector(".lib-chip-add-txt")
              ? getComputedStyle(document.querySelector(".lib-chip-add-txt")).display : "",
            cols: list.dataset.lv === "grid"
              ? getComputedStyle(list).gridTemplateColumns.split(" ").filter(Boolean).length : 0,
          };
        });
        assert(narrow.filter !== "none" && narrow.view === "none" && narrow.sort === "none" && narrow.newBtn === "none",
          `narrow library toolbar wrong: ${JSON.stringify(narrow)}`);
        assert(narrow.title === "全部工程" && narrow.chipAddLabel === "none" && narrow.cols === 2,
          `narrow library layout wrong: ${JSON.stringify(narrow)}`);
        await p.locator("#libFilter").click();
        await p.waitForFunction(() => !document.querySelector("#library-menu").hidden
          && /视图/.test(document.querySelector("#library-menu").textContent)
          && /排序/.test(document.querySelector("#library-menu").textContent));
        const filterMenu = await p.evaluate(() => {
          const menu = document.querySelector("#library-menu");
          const anchor = document.querySelector("#libFilter").getBoundingClientRect();
          const box = menu.getBoundingClientRect();
          const px = (v) => +v.toFixed(1);
          const textLeft = (el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return px(range.getBoundingClientRect().left);
          };
          const items = [...menu.querySelectorAll(".menu-item")];
          const labels = [...menu.querySelectorAll(".menu-label")];
          const sortRows = [...menu.querySelectorAll(".menu-sort-row")];
          const note = menu.querySelector(".menu-note");
          const selected = menu.querySelector(".menu-item.is-on");
          const selectedText = selected?.querySelector(".mi-tx")?.getBoundingClientRect();
          const selectedCheck = selected?.querySelector(".ck")?.getBoundingClientRect();
          const itemLefts = items.map((el) => textLeft(el.querySelector(".mi-tx")));
          const dirs = [...menu.querySelectorAll(".menu-dir")];
          return {
            box: { left: px(box.left), right: px(box.right), width: px(box.width) },
            anchorRight: px(anchor.right), viewport: innerWidth,
            labels: labels.map((el) => el.textContent),
            maxLabelLeading: px(Math.max(...labels.map((el) => textLeft(el) - box.left))),
            itemSpread: px(Math.max(...itemLefts) - Math.min(...itemLefts)),
            itemLeading: px(Math.min(...itemLefts) - box.left),
            justify: items.map((el) => getComputedStyle(el).justifyContent),
            icons: items.every((el) => Boolean(el.querySelector(".mi-ic svg"))),
            sortRows: sortRows.length,
            dirs: dirs.map((b) => b.textContent),
            dirsInside: dirs.every((b) => b.getBoundingClientRect().right <= box.right - 3.5),
            activeDirs: dirs.filter((b) => b.classList.contains("is-on")).map((b) => b.dataset.libact).join(","),
            selectedCheckTrailing: Boolean(selected && selectedText && selectedCheck
              && selected.lastElementChild.classList.contains("ck")
              && selectedCheck.left >= selectedText.right),
            noteFont: parseFloat(getComputedStyle(note).fontSize),
            noteOpacity: parseFloat(getComputedStyle(note).opacity),
          };
        });
        assert(filterMenu.labels.join(",") === "视图,排序" && filterMenu.maxLabelLeading <= 16
          && filterMenu.itemSpread <= 0.6 && filterMenu.itemLeading >= filterMenu.maxLabelLeading + 8
          && filterMenu.justify.every((value) => value !== "center" && value !== "flex-end"),
          `filter menu labels should lead from the edge and items share one text column: ${JSON.stringify(filterMenu)}`);
        assert(filterMenu.box.left >= 8 && filterMenu.box.right <= filterMenu.viewport - 8
          && Math.abs(filterMenu.box.right - filterMenu.anchorRight) <= 1.5 && filterMenu.box.width <= 300,
          `narrow filter menu should stay inside the viewport aligned to its trigger: ${JSON.stringify(filterMenu)}`);
        assert(filterMenu.icons && filterMenu.selectedCheckTrailing
          && filterMenu.sortRows === 3 && filterMenu.dirs.join("|") === "A→Z|Z→A|新→旧|旧→新|新→旧|旧→新"
          && filterMenu.dirsInside && filterMenu.activeDirs === "lsort:edit:desc"
          && filterMenu.noteFont <= 10 && filterMenu.noteOpacity < 1,
          `narrow filter menu needs icons, trailing check and sort direction rows: ${JSON.stringify(filterMenu)}`);
        await p.locator('#library-menu [data-libact="lview:list"]').click();
        await p.waitForFunction(() => document.querySelector("#projects-list").dataset.lv === "list"
          && document.querySelector("#library-menu").hidden);
        const narrowRow = await p.evaluate(() => {
          const time = document.querySelector("#projects-list .c-time");
          const name = document.querySelector("#projects-list .project-name");
          const row = time?.closest(".project-card");
          if (!time || !name || !row) return null;
          const t = time.getBoundingClientRect();
          const n = name.getBoundingClientRect();
          return {
            visible: getComputedStyle(time).display !== "none" && t.width > 0,
            onLine: Math.abs(((t.top + t.bottom) / 2) - ((n.top + n.bottom) / 2)) <= 2,
            inside: t.right <= row.getBoundingClientRect().right + 0.5 && n.right <= t.left + 0.5,
            clipped: row.scrollWidth > row.clientWidth + 1,
          };
        });
        assert(narrowRow && narrowRow.visible && narrowRow.onLine && narrowRow.inside && !narrowRow.clipped,
          `narrow list rows should keep name, time and ⋯ on one line: ${JSON.stringify(narrowRow)}`);
        await p.locator("#libFilter").click();
        await p.waitForFunction(() => !document.querySelector("#library-menu").hidden);
        await p.locator('#library-menu [data-libact="lsort:edit:desc"]').click();
        await p.waitForFunction(() => localStorage.getItem("pixeltool:library:sort") === "edit:desc");
        // Escape should dismiss only the open library popup, not the home dialog behind it.
        await p.locator("#libMore").click();
        await p.waitForFunction(() => !document.querySelector("#library-menu").hidden);
        await p.keyboard.press("Escape");
        await p.waitForFunction(() => document.querySelector("#library-menu").hidden);
        const escState = await p.evaluate(() => ({ home: !document.querySelector("#projects-dialog").hidden }));
        assert(escState.home, `Escape closed the home dialog along with the library menu: ${JSON.stringify(escState)}`);
      } finally {
        await fresh.close();
      }
    });
    await runStep("home library bulk actions export and delete", async () => {
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const p = await fresh.newPage();
        p.on("pageerror", (error) => pageErrors.push(`home-bulk: ${String(error)}`));
        await p.goto(`${base}/?debug=1`);
        await waitSession(p);
        for (const [w, h, name] of [[16, 16, "One"], [24, 24, "Two"], [32, 32, "Three"]]) {
          await newCanvas(p, w, h, name);
          await saveNow(p);
        }
        await p.locator("#btn-home").click();
        await p.waitForSelector("#projects-dialog:not([hidden])");
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3);
        await p.locator("#libChips .lchip", { hasText: "未分类" }).click();
        await p.locator("#chipAdd").click();
        await p.waitForSelector("#project-action-dialog:not([hidden])");
        await p.locator("#project-action-name").fill("组图");
        await p.locator("#project-action-ok").click();
        await p.waitForFunction(() => document.querySelector("#project-action-dialog").hidden);
        await p.locator("#libChips .lchip", { hasText: "全部" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3);

        // More menu enters multi-select; pick two, move both into a category.
        await p.locator("#libMore").click();
        await p.locator('#library-menu [data-libact="select"]').click();
        await p.waitForFunction(() => document.querySelector("#home-lib").dataset.sel === "1");
        assert(await p.locator("#selBar").isVisible(), "selection bar did not appear");
        const selHead = await p.evaluate(() => {
          const wrap = document.querySelector(".project-card .project-menu-wrap");
          return {
            title: document.querySelector("#libTitle").textContent.trim(),
            tools: getComputedStyle(document.querySelector(".lib-tools")).display,
            cardMenu: wrap ? getComputedStyle(wrap).visibility : "",
          };
        });
        assert(selHead.title === "已选 0" && selHead.tools === "none" && selHead.cardMenu === "hidden",
          `multi-select header should hide tools and show 已选 N: ${JSON.stringify(selHead)}`);
        await p.locator('#selAll').click();
        await p.waitForFunction(() => document.querySelector("#selN").textContent === "已选 3");
        const desktopSel = await p.evaluate(() => {
          const bar = document.querySelector("#selBar");
          const box = bar.getBoundingClientRect();
          const items = [...bar.querySelectorAll(".selbar-cnt, .selbar-acts button, #selDone")];
          const mids = items.map((el) => { const r = el.getBoundingClientRect(); return +(r.top + r.height / 2).toFixed(1); });
          const done = bar.querySelector("#selDone");
          const act = bar.querySelector('[data-selact="move"]');
          return {
            width: box.width, center: box.left + box.width / 2, viewport: innerWidth,
            rowSpread: Math.max(...mids) - Math.min(...mids),
            heights: items.map((el) => el.getBoundingClientRect().height),
            doneBg: getComputedStyle(done).backgroundColor,
            actBg: getComputedStyle(act).backgroundColor,
            sep: Boolean(bar.querySelector(".selbar-sep")),
          };
        });
        assert(desktopSel.width <= 520 && Math.abs(desktopSel.center - desktopSel.viewport / 2) <= 1.5,
          `desktop multi-select bar should be compact and centered: ${JSON.stringify(desktopSel)}`);
        assert(desktopSel.rowSpread <= 1 && desktopSel.heights.every((h) => Math.abs(h - 28) <= 0.5)
          && desktopSel.doneBg !== desktopSel.actBg && desktopSel.sep,
          `desktop multi-select bar should align one row with a distinct done button: ${JSON.stringify(desktopSel)}`);
        await p.locator("#selAll").click();
        await p.waitForFunction(() => document.querySelector("#selN").textContent === "已选 0");
        for (const name of ["One", "Two"]) {
          await p.locator(".project-card", { hasText: name }).locator(".hc-check").click();
        }
        await p.waitForFunction(() => document.querySelector("#selN").textContent === "已选 2");
        await p.locator('#selBar [data-selact="move"]').click();
        await p.waitForSelector("#library-move-dialog:not([hidden])");
        await p.locator(".library-move-item", { hasText: "组图" }).click();
        await p.waitForFunction(() => document.querySelector("#library-move-dialog").hidden
          && document.querySelector("#home-lib").dataset.sel === "0");

        // Bulk archive and restore from the archive tab.
        await p.locator("#libChips .lchip", { hasText: "组图" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 2);
        await p.locator("#libMore").click();
        await p.locator('#library-menu [data-libact="select"]').click();
        await p.locator("#selAll").click();
        await p.waitForFunction(() => document.querySelector("#selN").textContent === "已选 2");
        assert((await p.locator('#selBar [data-selact="archive"]').textContent()) === "归档",
          "bulk archive label wrong in active category");
        await p.locator('#selBar [data-selact="archive"]').click();
        await p.waitForFunction(() => document.querySelector("#projects-list .empty")
          && /这个分类标签下还没有工程/.test(document.querySelector("#projects-list").textContent));
        await p.locator("#libChips .lchip", { hasText: "归档" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 2);
        await p.locator("#libMore").click();
        await p.locator('#library-menu [data-libact="select"]').click();
        await p.locator("#selAll").click();
        await p.waitForFunction(() => document.querySelector("#selN").textContent === "已选 2");
        assert((await p.locator('#selBar [data-selact="archive"]').textContent()) === "恢复归档",
          "bulk archive label wrong in archive tab");
        await p.locator('#selBar [data-selact="archive"]').click();
        await p.waitForFunction(() => document.querySelector("#projects-list .empty")
          && /归档是空的/.test(document.querySelector("#projects-list").textContent));

        // Bulk export ZIP with the two category projects.
        await p.locator("#libChips .lchip", { hasText: "组图" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 2);
        await p.locator("#libMore").click();
        await p.locator('#library-menu [data-libact="select"]').click();
        await p.locator("#selAll").click();
        await p.locator('#selBar [data-selact="export"]').click();
        const download = await p.waitForEvent("download");
        assert(/\.zip$/.test(download.suggestedFilename()), `bulk export name is ${download.suggestedFilename()}`);
        const entries = readStoredZip(readFileSync(await download.path()));
        assert(entries.length === 2 && entries.every((e) => e.name.endsWith(".pxproj") && e.data.slice(0, 2).toString() === "PK"),
          `bulk export ZIP wrong: ${JSON.stringify(entries.map((e) => e.name))}`);
        await p.waitForFunction(() => document.querySelector("#home-lib").dataset.sel === "0");

        // Bulk delete two projects and clean their local category/archive entries.
        await p.locator("#libChips .lchip", { hasText: "全部" }).click();
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 3);
        await p.locator("#libMore").click();
        await p.locator('#library-menu [data-libact="select"]').click();
        for (const name of ["Two", "Three"]) {
          await p.locator(".project-card", { hasText: name }).locator(".hc-check").click();
        }
        await p.locator('#selBar [data-selact="del"]').click();
        await p.waitForSelector("#project-action-dialog:not([hidden])");
        assert(/删除 2 个工程/.test(await p.locator("#project-action-title").textContent()),
          "bulk delete confirmation title wrong");
        await p.locator("#project-action-ok").click();
        await p.waitForFunction(() => document.querySelector("#project-action-dialog").hidden
          && document.querySelectorAll(".project-item").length === 1);
        const records = await readProjectRecords(p);
        assert(records.length === 1 && records[0].name === "One", "bulk delete left the wrong records");
        const metaMap = await p.evaluate(() => JSON.parse(localStorage.getItem("pixeltool:library:meta") || "{}"));
        const leftover = records.filter((rec) => Object.hasOwn(metaMap, rec.id));
        assert(leftover.length <= 1 && !Object.keys(metaMap).some((id) => !records.some((rec) => rec.id === id)),
          "deleted projects kept local library metadata");
      } finally {
        await fresh.close();
      }
    });
    await runStep("multi-select bar stays compact and aligned on a narrow phone", async () => {
      const fresh = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
      try {
        const p = await fresh.newPage();
        p.on("pageerror", (error) => pageErrors.push(`home-selbar: ${String(error)}`));
        await p.goto(`${base}/?debug=1`);
        await waitSession(p);
        for (const [w, h, name] of [[16, 16, "甲"], [24, 24, "乙"]]) {
          await newCanvas(p, w, h, name);
          await saveNow(p);
        }
        await p.locator("#btn-home").click();
        await p.waitForSelector("#projects-dialog:not([hidden])");
        await p.waitForFunction(() => document.querySelectorAll(".project-item").length === 2);
        await p.locator("#libMore").click();
        await p.locator('#library-menu [data-libact="select"]').click();
        await p.waitForFunction(() => document.querySelector("#home-lib").dataset.sel === "1");
        await p.setViewportSize({ width: 390, height: 844 });
        await p.waitForTimeout(180);
        await p.locator("#selAll").click();
        await p.waitForFunction(() => document.querySelector("#selN").textContent === "已选 2");
        const narrowSel = await p.evaluate(() => {
          const bar = document.querySelector("#selBar");
          const box = bar.getBoundingClientRect();
          const cap = document.querySelector(".home-capsule")?.getBoundingClientRect();
          const items = [...bar.querySelectorAll(".selbar-cnt, .selbar-acts button, #selDone")];
          const mids = items.map((el) => { const r = el.getBoundingClientRect(); return +(r.top + r.height / 2).toFixed(1); });
          const zip = bar.querySelector(".selbar-zip");
          return {
            left: box.left, right: box.right, width: box.width, height: box.height, viewport: innerWidth,
            barBottom: box.bottom, capTop: cap ? cap.top : null,
            rowSpread: Math.max(...mids) - Math.min(...mids),
            inside: items.every((el) => {
              const r = el.getBoundingClientRect();
              return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
            }),
            zipDisplay: zip ? getComputedStyle(zip).display : "",
            overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          };
        });
        assert(narrowSel.left >= 8 && narrowSel.right <= narrowSel.viewport - 8
          && Math.abs((narrowSel.left + narrowSel.right) / 2 - narrowSel.viewport / 2) <= 1.5 && narrowSel.height <= 46,
          `narrow multi-select bar should fit compact and centered: ${JSON.stringify(narrowSel)}`);
        assert(narrowSel.rowSpread <= 1 && narrowSel.inside && narrowSel.zipDisplay === "none"
          && narrowSel.capTop !== null && narrowSel.barBottom <= narrowSel.capTop - 4 && !narrowSel.overflowX,
          `narrow multi-select bar should keep one aligned row above the capsule: ${JSON.stringify(narrowSel)}`);
      } finally {
        await fresh.close();
      }
    });
    await runStep("mobile Home bottom capsule navigates, dedupes and respects themes and dialogs", async () => {
      const mctx = await browser.newContext({
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
      });
      const mp = await mctx.newPage();
      const errs = [];
      mp.on("pageerror", (error) => errs.push(String(error)));
      const dctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const dp = await dctx.newPage();
      dp.on("pageerror", (error) => errs.push(String(error)));
      try {
        await mp.goto(`${base}/`);
        await mp.waitForSelector("#projects-dialog:not([hidden])");
        await mp.waitForFunction(() => document.documentElement.dataset.motionReady === "1");
        // Initial focus lands on the animation frame after the dialog unhides.
        await mp.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const mobile = await mp.evaluate(() => {
          const nav = document.querySelector("#home-nav");
          const cs = getComputedStyle(nav);
          const rect = nav.getBoundingClientRect();
          const items = [...nav.querySelectorAll("[data-home-tab]")].map((b) => {
            const r = b.getBoundingClientRect();
            return {
              tab: b.dataset.homeTab,
              w: r.width,
              h: r.height,
              label: b.textContent.trim(),
              current: b.getAttribute("aria-current"),
            };
          });
          const indicator = document.querySelector(".home-capsule-indicator");
          const indCs = getComputedStyle(indicator);
          const indRect = indicator.getBoundingClientRect();
          const shell = document.querySelector("#projects-dialog .home-shell");
          const probe = document.createElement("div");
          nav.parentElement.appendChild(probe);
          probe.style.background = cs.getPropertyValue("--material-float-bg");
          const tokenBg = getComputedStyle(probe).backgroundColor;
          probe.style.background = "none";
          probe.style.border = `1px solid ${cs.getPropertyValue("--material-float-edge")}`;
          const tokenEdge = getComputedStyle(probe).borderTopColor;
          probe.remove();
          return {
            display: cs.display,
            enter: nav.classList.contains("enter"),
            animation: cs.animationName,
            items,
            navRect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
            width: innerWidth,
            height: innerHeight,
            newDisplay: getComputedStyle(document.querySelector("#projects-new")).display,
            settingsDisplay: getComputedStyle(document.querySelector("#gallery-settings")).display,
            syncRight: document.querySelector("#home-sync").getBoundingClientRect().right,
            ariaLabel: nav.getAttribute("aria-label"),
            backdrop: cs.backdropFilter,
            bg: cs.backgroundColor,
            tokenBg,
            edge: cs.borderTopColor,
            tokenEdge,
            indWidth: indRect.width,
            indTransition: indCs.transitionProperty,
            indDuration: indCs.transitionDuration,
            indTiming: indCs.transitionTimingFunction,
            shellPaddingBottom: parseFloat(getComputedStyle(shell).paddingBottom),
            focusInside: document.querySelector("#projects-dialog").contains(document.activeElement),
          };
        });
        assert(mobile.display === "grid", `capsule hidden at 390: ${mobile.display}`);
        assert(!mobile.enter && mobile.animation === "none",
          `capsule animated on start-up: ${JSON.stringify(mobile)}`);
        assert(mobile.items.length === 3 && mobile.items.map((item) => item.label).join("/") === "首页/新建/设置",
          `capsule entries wrong: ${JSON.stringify(mobile.items)}`);
        assert(mobile.items.every((item) => item.w >= 44 && item.h >= 44),
          `capsule touch targets below 44: ${JSON.stringify(mobile.items)}`);
        assert(mobile.items[0].current === "page" && mobile.items[1].current === null
          && mobile.items[2].current === null,
        `capsule current tab wrong: ${JSON.stringify(mobile.items)}`);
        assert(mobile.navRect.left >= -1 && mobile.navRect.right <= mobile.width + 1
          && Math.abs((mobile.navRect.left + mobile.navRect.right) / 2 - mobile.width / 2) <= 1,
        `capsule not centered inside the viewport: ${JSON.stringify(mobile.navRect)}`);
        assert(mobile.navRect.bottom <= mobile.height - 8,
          `capsule ignores the bottom safe gap: ${JSON.stringify(mobile.navRect)}`);
        assert(mobile.newDisplay === "none" && mobile.settingsDisplay === "none",
          `mobile Home header still duplicates New/Settings: ${JSON.stringify(mobile)}`);
        assert(mobile.syncRight <= mobile.width + 1, "mobile Home sync icon left the viewport");
        assert(mobile.ariaLabel === "首页导航", "capsule nav missing aria-label");
        assert(mobile.backdrop !== "none", "capsule lost its frosted material");
        assert(mobile.bg === mobile.tokenBg && mobile.edge === mobile.tokenEdge,
          `capsule does not consume material tokens: ${JSON.stringify(mobile)}`);
        assert(Math.abs(mobile.indWidth - mobile.items[0].w) <= 1,
          `capsule indicator width mismatch: ${JSON.stringify(mobile)}`);
        assert(mobile.indTransition === "transform" && mobile.indDuration.includes("0.26s")
          && mobile.indTiming.includes("cubic-bezier(0.34, 1.16, 0.64, 1)"),
        `capsule indicator transition mismatch: ${JSON.stringify(mobile)}`);
        assert(mobile.shellPaddingBottom >= 104,
          `Home content lacks capsule clearance: ${mobile.shellPaddingBottom}`);
        assert(mobile.focusInside, "mobile Home opened without initial focus inside the dialog");

        // Theme matrix: the capsule follows the floating material tokens.
        const initialTheme = await mp.evaluate(() => document.documentElement.dataset.theme);
        const themeColors = {};
        for (const theme of ["dark", "light", "hc"]) {
          themeColors[theme] = await mp.evaluate((name) => {
            const root = document.documentElement;
            root.dataset.themeSwitching = "";
            root.dataset.theme = name;
            const nav = document.querySelector("#home-nav");
            const cs = getComputedStyle(nav);
            const probe = document.createElement("div");
            nav.parentElement.appendChild(probe);
            probe.style.background = cs.getPropertyValue("--material-float-bg");
            const tokenBg = getComputedStyle(probe).backgroundColor;
            probe.style.background = "none";
            probe.style.border = `1px solid ${cs.getPropertyValue("--material-float-edge")}`;
            const tokenEdge = getComputedStyle(probe).borderTopColor;
            probe.remove();
            const active = document.querySelector('.home-capsule-item[aria-current="page"]');
            const activeProbe = document.createElement("span");
            nav.parentElement.appendChild(activeProbe);
            activeProbe.style.color = getComputedStyle(active).getPropertyValue("--brand-text");
            const tokenActive = getComputedStyle(activeProbe).color;
            activeProbe.remove();
            const result = {
              bg: cs.backgroundColor,
              tokenBg,
              edge: cs.borderTopColor,
              tokenEdge,
              active: getComputedStyle(active).color,
              tokenActive,
            };
            delete root.dataset.themeSwitching;
            return result;
          }, theme);
          assert(themeColors[theme].bg === themeColors[theme].tokenBg
            && themeColors[theme].edge === themeColors[theme].tokenEdge
            && themeColors[theme].active === themeColors[theme].tokenActive,
          `capsule does not follow ${theme} tokens: ${JSON.stringify(themeColors[theme])}`);
        }
        assert(new Set(Object.values(themeColors).map((entry) => entry.bg)).size === 3,
          `capsule material identical across themes: ${JSON.stringify(themeColors)}`);
        assert(new Set(Object.values(themeColors).map((entry) => entry.active)).size === 3,
          `capsule active colour identical across themes: ${JSON.stringify(themeColors)}`);
        await mp.evaluate((theme) => {
          if (theme) document.documentElement.dataset.theme = theme;
          else delete document.documentElement.dataset.theme;
        }, initialTheme);

        // Indicator slides between the three equal slots.
        await mp.evaluate(() => { document.querySelector("#home-nav").dataset.active = "new"; });
        await mp.waitForTimeout(320);
        const slid = await mp.evaluate(() => getComputedStyle(
          document.querySelector(".home-capsule-indicator")).transform);
        assert(slid !== "none" && slid.startsWith("matrix"), `capsule indicator did not slide: ${slid}`);
        await mp.evaluate(() => { document.querySelector("#home-nav").dataset.active = "home"; });

        // Breakpoint: 820 shows, 821 drops the capsule and restores header buttons.
        await mp.setViewportSize({ width: 820, height: 844 });
        await mp.waitForTimeout(80);
        const at820 = await mp.evaluate(() => getComputedStyle(document.querySelector("#home-nav")).display);
        await mp.setViewportSize({ width: 821, height: 844 });
        await mp.waitForTimeout(80);
        const at821 = await mp.evaluate(() => ({
          nav: getComputedStyle(document.querySelector("#home-nav")).display,
          newBtn: getComputedStyle(document.querySelector("#projects-new")).display,
        }));
        assert(at820 === "grid", `capsule hidden at 820: ${at820}`);
        assert(at821.nav === "none" && at821.newBtn !== "none",
          `capsule/header wrong at 821: ${JSON.stringify(at821)}`);
        await mp.setViewportSize({ width: 390, height: 844 });
        await mp.waitForTimeout(80);

        // Entry motion contract, gated on motion-ready and collapsed by reduced motion.
        const motion = await mp.evaluate(() => {
          const nav = document.querySelector("#home-nav");
          const wasEnter = nav.classList.contains("enter");
          nav.classList.remove("enter");
          const off = getComputedStyle(nav).animationName;
          nav.classList.add("enter");
          const cs = getComputedStyle(nav);
          const on = {
            name: cs.animationName,
            duration: cs.animationDuration,
            timing: cs.animationTimingFunction,
          };
          document.documentElement.removeAttribute("data-motion-ready");
          const ungated = getComputedStyle(nav).animationName;
          document.documentElement.dataset.motionReady = "1";
          if (!wasEnter) nav.classList.remove("enter");
          return { off, on, ungated };
        });
        assert(motion.off === "none", `capsule animates without enter: ${JSON.stringify(motion)}`);
        assert(motion.ungated === "none", `capsule ignores motion-ready: ${JSON.stringify(motion)}`);
        assert(motion.on.name === "overlay-rise-in" && motion.on.duration.includes("0.2s")
          && motion.on.timing.includes("cubic-bezier(0.32, 0.72, 0, 1)"),
        `capsule entry motion mismatch: ${JSON.stringify(motion)}`);

        // New from the capsule hides Home, creates a project, and the editor has no bottom nav.
        await mp.locator('#home-nav [data-home-tab="new"]').click();
        await mp.waitForSelector("#new-dialog:not([hidden])");
        const whileNew = await mp.evaluate(() => ({
          homeHidden: document.querySelector("#projects-dialog").hidden,
          capsuleWidth: document.querySelector("#home-nav").getBoundingClientRect().width,
        }));
        assert(whileNew.homeHidden && whileNew.capsuleWidth === 0,
          `capsule stayed visible over New: ${JSON.stringify(whileNew)}`);
        await mp.locator("#new-width").fill("16");
        await mp.locator("#new-height").fill("16");
        await mp.locator("#new-create").click();
        await mp.waitForFunction(
          () => /16×16/.test(document.querySelector("#status-hint").textContent)
            && document.querySelector("#projects-dialog").hidden,
          undefined,
          { timeout: 10000 }
        );
        const inEditor = await mp.evaluate(() => ({
          homeHidden: document.querySelector("#projects-dialog").hidden,
          capsule: document.querySelector("#home-nav").getBoundingClientRect().width,
          tabbar: Boolean(document.querySelector("#home-nav").offsetParent),
        }));
        assert(inEditor.homeHidden && inEditor.capsule === 0 && !inEditor.tabbar,
          `capsule leaked into the editor: ${JSON.stringify(inEditor)}`);

        // Returning Home replays the capsule entry and clears it on animationend.
        await mp.evaluate(() => {
          window.__capsuleEnters = 0;
          const nav = document.querySelector("#home-nav");
          new MutationObserver(() => {
            if (nav.classList.contains("enter")) window.__capsuleEnters += 1;
          }).observe(nav, { attributes: true, attributeFilter: ["class"] });
        });
        await mp.locator("#btn-home").click();
        await mp.waitForSelector("#projects-dialog:not([hidden])");
        await mp.waitForFunction(() => window.__capsuleEnters > 0);
        const reopened = await mp.evaluate(() => ({
          display: getComputedStyle(document.querySelector("#home-nav")).display,
        }));
        assert(reopened.display === "grid", `capsule missing after returning Home: ${JSON.stringify(reopened)}`);
        await mp.waitForFunction(() => !document.querySelector("#home-nav").classList.contains("enter"));

        // Tapping the current Home tab scrolls the Home content back to the top.
        const scrolled = await mp.evaluate(() => {
          const shell = document.querySelector("#projects-dialog .home-shell");
          const prev = shell.style.paddingBottom;
          shell.style.paddingBottom = "900px";
          shell.scrollTop = 240;
          const before = shell.scrollTop;
          document.querySelector('#home-nav [data-home-tab="home"]').click();
          const after = shell.scrollTop;
          shell.style.paddingBottom = prev;
          return { before, after };
        });
        assert(scrolled.before > 0 && scrolled.after === 0,
          `capsule Home tab did not scroll to top: ${JSON.stringify(scrolled)}`);

        // The capsule floats above the settings page: on narrow screens it is
        // the navigation bar, so the settings page keeps no close button.
        await mp.locator('#home-nav [data-home-tab="settings"]').click();
        await mp.waitForSelector("#settings-dialog:not([hidden])");
        const covered = await mp.evaluate(() => {
          const nav = document.querySelector("#home-nav");
          const rect = nav.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 10);
          return {
            capsuleOnTop: Boolean(hit && hit.closest("#home-nav")),
            homeVisible: !document.querySelector("#projects-dialog").hidden,
            active: nav.dataset.active,
            current: nav.querySelector('[aria-current="page"]')?.dataset.homeTab || null,
            closeVisible: getComputedStyle(document.querySelector("#settings-close")).display !== "none",
            backVisible: getComputedStyle(document.querySelector("#settings-back")).display !== "none",
          };
        });
        assert(covered.capsuleOnTop && covered.homeVisible && covered.active === "settings"
          && covered.current === "settings",
        `capsule is not the navigation on top of settings: ${JSON.stringify(covered)}`);
        assert(!covered.closeVisible && !covered.backVisible,
          `mobile settings still shows close/back: ${JSON.stringify(covered)}`);

        // From a settings subpage the capsule returns to the category list.
        await mp.locator('.settings-nav [data-settings-cat="storage"]').click();
        await mp.waitForTimeout(150);
        assert(await mp.evaluate(() => document.querySelector("#settings-shell").classList.contains("cat-open")),
          "mobile settings subpage did not open");
        await mp.locator('#home-nav [data-home-tab="settings"]').click();
        await mp.waitForTimeout(150);
        const backToList = await mp.evaluate(() => ({
          catOpen: document.querySelector("#settings-shell").classList.contains("cat-open"),
          settingsOpen: !document.querySelector("#settings-dialog").hidden,
        }));
        assert(!backToList.catOpen && backToList.settingsOpen,
          `capsule did not return to the settings list: ${JSON.stringify(backToList)}`);

        // The Home entry of the capsule closes settings and returns Home.
        await mp.locator('#home-nav [data-home-tab="home"]').click();
        await mp.waitForSelector("#settings-dialog", { state: "hidden" });
        const backHome = await mp.evaluate(() => ({
          homeHidden: document.querySelector("#projects-dialog").hidden,
          display: getComputedStyle(document.querySelector("#home-nav")).display,
          active: document.querySelector("#home-nav").dataset.active,
        }));
        assert(!backHome.homeHidden && backHome.display === "grid" && backHome.active === "home",
          `capsule wrong after closing settings: ${JSON.stringify(backHome)}`);

        // Reduced motion collapses the capsule entry/indicator motion.
        await mp.emulateMedia({ reducedMotion: "reduce" });
        try {
          const reduced = await mp.evaluate(() => {
            const nav = document.querySelector("#home-nav");
            nav.classList.add("enter");
            const result = {
              anim: parseFloat(getComputedStyle(nav).animationDuration),
              trans: parseFloat(getComputedStyle(document.querySelector(".home-capsule-indicator")).transitionDuration),
            };
            nav.classList.remove("enter");
            return result;
          });
          assert(reduced.anim <= 0.001 && reduced.trans <= 0.001,
            `reduced-motion capsule durations: ${JSON.stringify(reduced)}`);
        } finally {
          await mp.emulateMedia({ reducedMotion: "no-preference" });
        }

        // Desktop keeps the header actions and never shows the capsule.
        await dp.goto(`${base}/`);
        await dp.waitForSelector("#projects-dialog:not([hidden])");
        const desktop = await dp.evaluate(() => ({
          nav: getComputedStyle(document.querySelector("#home-nav")).display,
          newBtn: getComputedStyle(document.querySelector("#projects-new")).display,
          settingsBtn: getComputedStyle(document.querySelector("#gallery-settings")).display,
          sync: getComputedStyle(document.querySelector("#home-sync")).display,
        }));
        assert(desktop.nav === "none" && desktop.newBtn !== "none"
          && desktop.settingsBtn !== "none" && desktop.sync !== "none",
        `desktop Home nav/header wrong: ${JSON.stringify(desktop)}`);
        assert(errs.length === 0, `errors during capsule check: ${errs.join("; ")}`);
      } finally {
        await dctx.close();
        await mctx.close();
      }
    });
    await runStep("cloud list imports a remote project and aligns sync state", async () => {
      // Build the remote project in a fresh context so its id is not local here.
      const source = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      let bytes;
      let id;
      const remoteName = "云端样本";
      try {
        const src = await source.newPage();
        src.on("pageerror", (error) => pageErrors.push(`cloud-src: ${String(error)}`));
        await src.goto(`${base}/?debug=1`);
        await waitSession(src);
        await newCanvas(src, 16, 16, "cloud-source");
        await src.locator("#doc-name").fill(remoteName);
        await src.locator("#doc-name").evaluate((el) =>
          el.dispatchEvent(new Event("change", { bubbles: true }))
        );
        await src.locator('[data-tool="pencil"]').click();
        await clickCanvasPixel(src, 3, 4);
        await saveNow(src);
        id = await src.evaluate(() => window.__pt.session().project_id());
        assert(id, "source project has no id");
        bytes = await src.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      } finally {
        await source.close();
      }

      const base64 = Buffer.from(bytes).toString("base64");
      const requests = [];
      const routePattern = "**/api/v5/repos/owner/repo/contents/projects**";
      await page.route(routePattern, async (route) => {
        const request = route.request();
        const url = request.url();
        const method = request.method();
        requests.push({ url, method });
        if (method === "GET" && url.endsWith("/contents/projects")) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify([
              { type: "file", name: "cloud-1.pxproj", sha: "s-cloud", size: bytes.length },
            ]),
          });
          return;
        }
        if (method === "GET" && url.endsWith("/cloud-1.pxproj")) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ content: base64, sha: "s-cloud", size: bytes.length }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ sha: "s-cloud" }),
        });
      });

      try {
        await page.evaluate(() => window.__openSettings("sync"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.locator("#cloud-refresh").click();
        assert(
          /未配置/.test(await page.locator("#cloud-list").textContent()),
          "unconfigured cloud list should say so"
        );
        await page.locator("#sync-repo").fill("owner/repo");
        await page.locator("#sync-token").fill("token");
        await page.locator("#sync-save").click();
        await page.locator("#cloud-refresh").click();
        await page.waitForSelector(".cloud-row");
        assert(
          /cloud-1/.test(await page.locator(".cloud-row .cloud-key").textContent()),
          "cloud list did not show the remote key"
        );

        const writesBefore = requests.filter((r) => r.method !== "GET").length;
        await page.locator(".cloud-row button").click();
        await page.waitForFunction(
          (expected) => window.__pt.session().project_id() === expected,
          id,
          { timeout: 15000 }
        );
        assert(
          (await page.evaluate(() => window.__pt.session().document_name())) === remoteName,
          "imported document name is wrong"
        );
        assert(
          /云端样本/.test(await page.locator("#doc-tab-list .doc-tab.active").textContent()),
          "imported tab name is wrong"
        );
        const state = await page.evaluate((projectId) => {
          const raw = JSON.parse(localStorage.getItem("pixeltool:sync:v2:state") || "{}");
          const backend = raw.backends?.[raw.activeBackendId];
          return backend?.baselines?.[projectId] || null;
        }, id);
        assert(state && state.remoteKey === "cloud-1", "import did not seed the sync state");
        assert(state.remoteSha === "s-cloud", "import did not record the remote sha");

        // Importing the same remote again activates the open tab, no duplicate.
        const docCount = await page.evaluate(() => window.__pt.docs().length);
        await page.evaluate(() => window.__openSettings("sync"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.locator("#cloud-refresh").click();
        await page.waitForSelector(".cloud-row");
        await page.locator(".cloud-row button").click();
        await waitToast(page, "已打开");
        assert(
          (await page.evaluate(() => window.__pt.docs().length)) === docCount,
          "duplicate import added a tab"
        );

        await page.waitForTimeout(3600);
        const writesAfter = requests.filter((r) => r.method !== "GET").length;
        assert(writesAfter === writesBefore, "import immediately pushed the same bytes back");
      } finally {
        await page.unroute(routePattern);
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:cred");
          localStorage.removeItem("pixeltool:sync:state");
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
      }
    });
    await runStep("corrupt PNG import is rejected without breaking the editor", async () => {
      // Skip the import loss dialog for this check.
      await page.evaluate(() => localStorage.setItem("lossAck:import-png", "1"));
      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "broken.png",
        mimeType: "image/png",
        buffer: Buffer.from("not a png at all"),
      });
      await page.waitForFunction(
        () => /无法导入 PNG/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );

      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const box = await page.locator("#view").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 10, box.y + box.height / 2 + 10, { steps: 3 });
      await page.mouse.up();
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(after !== before, "app stopped accepting edits after a rejected PNG");
    });
}
