import { readFileSync } from "node:fs";
import * as harness from "./harness.mjs";

const {
  assert,
  runStep,
  waitSession,
  newCanvas,
  drawStroke,
  saveNow,
  waitToast,
  frameIds,
  openMore,
  openSettingsImport,
  closeSettings,
  readStoredZip,
} = harness;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function docOf(rec) {
  return JSON.parse(rec.doc);
}

const TEXT_BLOCKS = new Set(["text", "heading", "list", "todo", "quote", "code"]);

function blockPlain(block) {
  if (!block || typeof block !== "object") return "";
  if (Array.isArray(block.runs)) {
    return block.runs.map((run) => (run && typeof run.text === "string" ? run.text : "")).join("");
  }
  return typeof block.text === "string" ? block.text : "";
}

function noteText(rec) {
  try {
    return docOf(rec)
      .blocks.filter((block) => block && TEXT_BLOCKS.has(block.type))
      .map(blockPlain)
      .join("\n");
  } catch {
    return "";
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function attachPage(page, ctx, label) {
  page.on("pageerror", (error) => ctx.pageErrors.push(`notes ${label}: ${error.stack || String(error)}`));
}

async function makeContext(ctx, opts = {}) {
  const context = await ctx.browser.newContext({
    acceptDownloads: opts.acceptDownloads !== false,
    serviceWorkers: opts.serviceWorkers || "block",
    viewport: opts.viewport || { width: 1280, height: 800 },
    hasTouch: Boolean(opts.hasTouch),
    isMobile: Boolean(opts.isMobile),
  });
  if (!opts.noRoute) {
    await context.route("**/*", async (route) => {
      const url = route.request().url();
      if (url.startsWith(ctx.base) || url.startsWith("blob:") || url.startsWith("data:")) {
        await route.continue();
        return;
      }
      ctx.externalRequests.push(url);
      await route.abort();
    });
  }
  return context;
}

function dbAll(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open("pixeltool");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const names = [...db.objectStoreNames];
      if (!names.includes("notes")) {
        db.close();
        resolve({ version: db.version, notes: [], snaps: [], tombstones: [], drafts: [], assets: [], projects: [], index: [] });
        return;
      }
      const wanted = ["notes", "noteSnapshots", "noteTombstones", "noteDrafts", "noteAssets", "noteIndex", "projects"].filter((name) => names.includes(name));
      const tx = db.transaction(wanted, "readonly");
      const reqs = {};
      for (const name of wanted) reqs[name] = tx.objectStore(name).getAll();
      tx.oncomplete = () => {
        const notes = reqs.notes ? reqs.notes.result : [];
        const snaps = reqs.noteSnapshots ? reqs.noteSnapshots.result : [];
        const tombstones = reqs.noteTombstones ? reqs.noteTombstones.result : [];
        const drafts = reqs.noteDrafts ? reqs.noteDrafts.result : [];
        const assets = (reqs.noteAssets ? reqs.noteAssets.result : []).map((rec) => ({
          sha256: rec.sha256,
          mime: rec.mime,
          bytes: rec.bytes,
          width: rec.width,
          height: rec.height,
          name: rec.name,
          dataLength: rec.data ? (rec.data.byteLength ?? rec.data.length ?? 0) : 0,
        }));
        const projects = (reqs.projects ? reqs.projects.result : []).map((rec) => ({
          id: rec.id, name: rec.name, updatedAt: rec.updatedAt,
        }));
        const index = reqs.noteIndex ? reqs.noteIndex.result : [];
        db.close();
        resolve({ version: db.version, notes, snaps, tombstones, drafts, assets, projects, index, stores: names });
      };
      tx.onerror = () => reject(tx.error);
    };
  }));
}

async function waitDb(page, predicate, label, timeout = 9000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeout) {
    last = await dbAll(page);
    if (predicate(last)) return last;
    await wait(60);
  }
  const status = await page.locator(".notes-save-status").getAttribute("data-state").catch(() => "?");
  const titles = last ? last.notes.map((rec) => `${rec.title || "(untitled)"}#${docOf(rec).revision}:${JSON.stringify(noteText(rec))}`).join(", ") : "?";
  throw new Error(`timed out waiting for ${label}; status=${status}; notes=[${titles}]`);
}

async function waitNote(page, noteId, predicate, label, timeout) {
  const db = await waitDb(page, (data) => {
    const rec = data.notes.find((item) => item.id === noteId);
    return Boolean(rec) && predicate(rec, data);
  }, label, timeout);
  return db.notes.find((item) => item.id === noteId);
}

function projectBytesHash(page, projectId) {
  return page.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("pixeltool");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    const rec = await new Promise((resolve, reject) => {
      const req = db.transaction("projects", "readonly").objectStore("projects").get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (!rec || !rec.bytes) return "";
    const digest = await crypto.subtle.digest("SHA-256", rec.bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }, projectId);
}

async function goHome(page) {
  const hidden = await page.locator("#projects-dialog").evaluate((el) => el.hidden);
  if (hidden) await page.locator("#btn-home").click();
  await page.waitForSelector("#projects-dialog:not([hidden])");
  await wait(80);
}

async function showNotesHome(page) {
  await goHome(page);
  if ((await page.locator("#libSegNotes").getAttribute("aria-selected")) !== "true") {
    await page.locator("#libSegNotes").click();
  }
  await page.waitForFunction(() => {
    const view = document.querySelector("#notes-home-view");
    if (!view || view.hidden) return false;
    return Boolean(view.querySelector(".notes-card") || view.querySelector(".notes-empty"));
  }, undefined, { timeout: 10000 });
  await wait(80);
}

async function showProjectsHome(page) {
  await goHome(page);
  if ((await page.locator("#libSegProjects").getAttribute("aria-selected")) !== "true") {
    await page.locator("#libSegProjects").click();
  }
  await page.waitForFunction(() => {
    const list = document.querySelector("#projects-list");
    const view = document.querySelector("#notes-home-view");
    return Boolean(list && !list.hidden && view && view.hidden);
  }, undefined, { timeout: 10000 });
  await wait(80);
}

async function clickNoteByTitle(page, title, exact = true) {
  await page.waitForSelector(".notes-card");
  const cards = page.locator(".notes-card");
  const count = await cards.count();
  for (let i = 0; i < count; i += 1) {
    const text = (await cards.nth(i).locator(".notes-card-title").innerText()).trim();
    if (exact ? text === title : text.includes(title)) {
      await cards.nth(i).click();
      await page.waitForSelector("#notesLayer:not([hidden])");
      return;
    }
  }
  throw new Error(`note card not found: ${title}`);
}

async function closeNote(page) {
  await page.locator(".notes-back").click();
  await page.waitForFunction(() => document.querySelector("#notesLayer").hidden, undefined, { timeout: 10000 });
  await wait(80);
}

async function seedRecords(page, payload) {
  await page.evaluate(async ({ notes, snaps }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("pixeltool");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["notes", "noteSnapshots"], "readwrite");
      const noteStore = tx.objectStore("notes");
      const snapStore = tx.objectStore("noteSnapshots");
      for (const rec of notes) noteStore.put(rec);
      for (const snap of snaps || []) snapStore.put(snap);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.abort || tx.error);
    });
    db.close();
  }, payload);
}

async function seedConflictCopy(page, { mainId, conflictKey, title, text, revision, updatedAt }) {
  await page.evaluate(async ({ mainId, conflictKey, title, text, revision, updatedAt }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("pixeltool");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    const main = await new Promise((resolve, reject) => {
      const req = db.transaction("notes", "readonly").objectStore("notes").get(mainId);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (!main || !main.doc) { db.close(); throw new Error("main note missing for conflict seed"); }
    const mainDoc = JSON.parse(main.doc);
    const doc = {
      ...mainDoc,
      id: mainId,
      title,
      revision,
      updatedAt,
      blocks: [{ id: crypto.randomUUID(), type: "text", runs: text ? [{ text }] : [] }],
      refs: [],
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction("notes", "readwrite");
      tx.objectStore("notes").put({
        id: conflictKey,
        conflict: true,
        conflictOf: mainId,
        title,
        excerpt: text,
        fallbackTitle: text,
        createdAt: mainDoc.createdAt || Date.now(),
        updatedAt,
        refs: [],
        doc: JSON.stringify(doc),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.abort || tx.error);
    });
    db.close();
  }, { mainId, conflictKey, title, text, revision, updatedAt });
}

async function parseDownload(download) {
  const path = await download.path();
  return JSON.parse(readFileSync(path, "utf8"));
}

function createFakeGiteeStore() {
  const files = new Map();
  const requests = [];
  let seq = 0;
  const headers = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "*",
  };
  async function handle(route) {
    const req = route.request();
    const method = req.method();
    const url = new URL(req.url());
    const marker = "/contents/";
    const at = url.pathname.indexOf(marker);
    const rel = decodeURIComponent(at >= 0 ? url.pathname.slice(at + marker.length) : url.pathname);
    requests.push({ method, path: rel });
    if (method === "OPTIONS") {
      await route.fulfill({ status: 204, headers });
      return;
    }
    const json = (status, body) => route.fulfill({
      status,
      contentType: "application/json",
      headers,
      body: JSON.stringify(body),
    });
    if (method === "GET") {
      const dirPrefix = `${rel}/`;
      const dirItems = rel
        ? [...files.entries()]
          .filter(([key]) => key.startsWith(dirPrefix) && !key.slice(dirPrefix.length).includes("/"))
          .map(([key, value]) => ({
            type: "file", name: key.slice(dirPrefix.length), sha: value.sha, size: value.bytes.length,
          }))
        : [];
      if (!rel.includes("/") || dirItems.length) {
        await json(200, dirItems);
        return;
      }
      const file = files.get(rel);
      if (!file) {
        await json(200, []);
        return;
      }
      await json(200, { content: file.bytes.toString("base64"), sha: file.sha, size: file.bytes.length });
      return;
    }
    if (method === "POST" || method === "PUT") {
      const body = JSON.parse(req.postData() || "{}");
      const existing = files.get(rel);
      if (existing) {
        if (!body.sha || body.sha !== existing.sha) {
          await json(400, { message: "conflict" });
          return;
        }
      } else if (method === "PUT") {
        await json(404, { message: "not found" });
        return;
      }
      const bytes = Buffer.from(String(body.content || ""), "base64");
      const sha = `sha-${++seq}`;
      files.set(rel, { bytes, sha });
      await json(200, { sha });
      return;
    }
    if (method === "DELETE") {
      const body = JSON.parse(req.postData() || "{}");
      const existing = files.get(rel);
      if (existing && body.sha && body.sha !== existing.sha) {
        await json(400, { message: "conflict" });
        return;
      }
      files.delete(rel);
      await route.fulfill({ status: 204, headers });
      return;
    }
    await json(405, { message: "method not allowed" });
  }
  return { files, requests, handle };
}

function waitForCondition(check, label, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value = null;
      try { value = check(); } catch { value = null; }
      if (value) { resolve(value); return; }
      if (Date.now() - started > timeout) { reject(new Error(`timed out waiting for ${label}`)); return; }
      setTimeout(tick, 60);
    };
    tick();
  });
}

async function configureFakeGiteeSync(page) {
  await page.evaluate(() => window.__openSettings("sync"));
  await page.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
  await page.locator("#sync-repo").fill("owner/repo");
  await page.locator("#sync-token").fill("token");
  await page.locator("#sync-save").click();
  await waitToast(page, "同步已启用");
}

async function clickSyncAllAndConfirm(page, { expectPreview = false } = {}) {
  const previousToast = await page.locator("#toast").innerText().catch(() => "");
  await page.locator("#sync-all").click();
  await page.waitForFunction((previous) => {
    const preview = document.querySelector("#sync-preview");
    const toast = document.querySelector("#toast")?.textContent || "";
    const settled = toast && toast !== previous && /同步完成|同步失败|同步未配置/.test(toast);
    return (preview && !preview.hidden) || settled;
  }, previousToast, { timeout: 15000 });
  const previewVisible = await page.locator("#sync-preview").evaluate((el) => !el.hidden);
  if (expectPreview) assert(previewVisible, "first sync should show the preview before writing");
  if (previewVisible) {
    await page.locator("#sync-preview-confirm").click();
    await page.waitForFunction(() => document.querySelector("#sync-preview").hidden, undefined, { timeout: 20000 });
  }
  await wait(60);
  await page.waitForFunction(() => !document.querySelector("#sync-all").disabled, undefined, { timeout: 30000 });
  const toast = await page.locator("#toast").innerText();
  assert(!/同步失败|同步未配置/.test(toast), `notes sync failed: ${toast}`);
  await closeSettings(page);
}

export async function run(ctx) {
  const coreContext = await makeContext(ctx);
  const page = await coreContext.newPage();
  await attachPage(page, ctx, "core");
  const cdp = await coreContext.newCDPSession(page);
  const seeded = {};

  try {
    await runStep("notes: home defaults to projects, narrow segment fits and last segment is remembered", async () => {
      await page.goto(`${ctx.base}/?debug=1`);
      await waitSession(page);
      await newCanvas(page, 32, 32, "星点工程");
      await drawStroke(page);
      await page.locator("#frame-add").click();
      await page.locator("#layer-add").click();
      await page.locator('.layer-row[data-index="0"] .name').click();
      await page.locator('.frame-block[data-index="1"]').click();
      await saveNow(page);
      seeded.projectId = await page.evaluate(() => window.__pt.session().project_id());
      seeded.frameIndex = await page.evaluate(() => window.__pt.ui.frame);
      seeded.layerId = await page.evaluate(() => window.__pt.ui.layerId);
      seeded.frames = await frameIds(page);
      seeded.hashBefore = await projectBytesHash(page, seeded.projectId);
      assert(seeded.frameIndex === 1 && seeded.frames.length === 2, "fixture should sit on frame 2 with two frames");
      assert(typeof seeded.layerId === "string" && seeded.layerId.length > 0, "fixture should have an active layer");

      await goHome(page);
      const home = await page.evaluate(() => ({
        projSel: document.querySelector("#libSegProjects").getAttribute("aria-selected"),
        notesSel: document.querySelector("#libSegNotes").getAttribute("aria-selected"),
        notesHidden: document.querySelector("#notes-home-view").hidden,
        projectsHidden: document.querySelector("#projects-list").hidden,
        newDisplay: getComputedStyle(document.querySelector("#projects-new")).display,
        countDisplay: getComputedStyle(document.querySelector("#projects-count")).display,
        countText: document.querySelector("#projects-count").textContent,
        searchPlaceholder: document.querySelector("#home-search").getAttribute("placeholder"),
      }));
      assert(home.projSel === "true" && home.notesSel === "false", "home should open on the projects segment");
      assert(home.notesHidden && !home.projectsHidden, "notes view should be hidden on first entry");
      assert(home.newDisplay !== "none" && home.countDisplay !== "none", "projects segment keeps project chrome");
      assert(/搜索工程/.test(home.searchPlaceholder), `projects search placeholder changed: ${home.searchPlaceholder}`);

      await page.locator("#libSegNotes").click();
      await page.waitForFunction(() => {
        const view = document.querySelector("#notes-home-view");
        return Boolean(view && !view.hidden && view.querySelector(".notes-empty"));
      });
      assert((await page.locator(".notes-empty").innerText()).includes("还没有笔记"), "empty notes home should explain how to start");
      assert((await page.locator("#home-search").getAttribute("placeholder")) === "搜索笔记标题或内容…",
        "notes search placeholder should switch");
      assert(await page.evaluate(() => localStorage.getItem("pixweft:notes:tab")) === "notes",
        "entering notes segment should persist the tab");
      const notesChrome = await page.evaluate(() => ({
        list: getComputedStyle(document.querySelector("#projects-list")).display,
        chips: getComputedStyle(document.querySelector("#home-lib .lib-chips-wrap")).display,
        sidebar: getComputedStyle(document.querySelector("#home-sidebar")).display,
        inspector: getComputedStyle(document.querySelector("#home-inspector")).display,
        dialogNotes: document.querySelector("#projects-dialog").dataset.notesActive,
      }));
      assert(notesChrome.list === "none" && notesChrome.chips === "none"
        && notesChrome.sidebar === "none" && notesChrome.inspector === "none"
        && notesChrome.dialogNotes === "1",
        `notes segment must hide project library chrome: ${JSON.stringify(notesChrome)}`);

      await page.setViewportSize({ width: 390, height: 844 });
      await wait(200);
      const narrowNotes = await page.evaluate(() => {
        const visible = (el) => {
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          return getComputedStyle(el).display !== "none" && rect.width > 0 && rect.height > 0;
        };
        return {
          newVisible: visible(document.querySelector("#projects-new")),
          countVisible: visible(document.querySelector("#projects-count")),
          segVisible: visible(document.querySelector("#libSeg")),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      assert(narrowNotes.newVisible && !narrowNotes.countVisible, "narrow notes segment should show new and hide count");
      assert(narrowNotes.segVisible, "narrow notes segment should keep the project/notes switch visible");
      assert(narrowNotes.overflow <= 1, `notes home overflows narrow viewport by ${narrowNotes.overflow}px`);

      await page.locator("#libSegProjects").click();
      await wait(160);
      const narrowProjects = await page.evaluate(() => ({
        newVisible: getComputedStyle(document.querySelector("#projects-new")).display !== "none",
        countVisible: getComputedStyle(document.querySelector("#projects-count")).display !== "none",
      }));
      assert(!narrowProjects.newVisible && narrowProjects.countVisible,
        "narrow projects segment should restore its original new/count chrome");
      await page.locator("#libSegNotes").click();
      await page.setViewportSize({ width: 1280, height: 800 });
      await wait(180);
      const restored = await page.evaluate(() => ({
        newVisible: getComputedStyle(document.querySelector("#projects-new")).display !== "none",
        countVisible: getComputedStyle(document.querySelector("#projects-count")).display !== "none",
      }));
      assert(restored.newVisible && restored.countVisible, "restoring desktop viewport should restore notes chrome");
    });

    await runStep("notes: create draft, commit on close, title/body queue, title-only save, IME composition, paste guard, undo/redo", async () => {
      await page.locator("#projects-new").click();
      await page.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await page.locator(".notes-title").fill("星点设定");
      await page.locator(".note-editor-root").click();
      await page.keyboard.type("AB");
      let db = await waitDb(page, (data) => data.notes.length === 0 && data.drafts.length === 1
        && noteText(data.drafts[0]) === "AB", "new note draft slot saved");
      const noteId = db.drafts[0].id;
      seeded.noteId = noteId;
      assert(UUID_RE.test(noteId), `note id should be UUID: ${noteId}`);
      assert(docOf(db.drafts[0]).title === "星点设定" && db.notes.length === 0,
        "draft edits must stay in noteDrafts without a notes row");

      await closeNote(page);
      db = await waitDb(page, (data) => data.notes.length === 1 && data.notes[0].id === noteId
        && data.drafts.length === 0, "draft committed on close");
      let rec = db.notes[0];
      let doc = docOf(rec);
      assert(doc.format === "pixweft-note" && doc.schemaVersion === 2 && doc.id === noteId,
        "new note doc should carry canonical format/id/schemaVersion");
      assert(doc.blocks.length === 1 && doc.blocks[0].type === "text" && UUID_RE.test(doc.blocks[0].id)
        && Array.isArray(doc.blocks[0].runs), "new note should normalize to one text block with UUID block id and runs");
      assert(Array.isArray(doc.refs) && doc.refs.length === 0, "new note starts with empty refs");
      assert(doc.title === "星点设定" && rec.excerpt === "AB" && rec.fallbackTitle === "AB",
        "record metadata should follow normalized doc after commit");
      assert(doc.revision === 1, `committed draft should start at revision 1: ${doc.revision}`);
      assert(Number.isFinite(doc.createdAt) && doc.createdAt === doc.updatedAt,
        "committed draft should stamp createdAt/updatedAt together");

      await clickNoteByTitle(page, "星点设定");
      await page.waitForFunction(() => (document.querySelector(".note-editor-root")?.innerText || "").includes("AB"));
      rec = await waitNote(page, noteId, (item) => item.title === "星点设定" && noteText(item) === "AB", "committed note reopened");
      doc = docOf(rec);

      // IME composition: pausing while composing must not persist half-typed pinyin.
      await page.locator(".note-editor-root p").first().click();
      await page.keyboard.press("End");
      const revBeforeIme = doc.revision;
      await cdp.send("Input.imeSetComposition", { text: "zhongwen", selectionStart: 8, selectionEnd: 8 });
      await wait(450);
      let imeDb = await dbAll(page);
      let imeRec = imeDb.notes.find((item) => item.id === noteId);
      assert(docOf(imeRec).revision === revBeforeIme, "IME composition must not trigger an intermediate save");
      assert(noteText(imeRec) === "AB", `IME composition leaked partial text: ${noteText(imeRec)}`);
      await cdp.send("Input.imeSetComposition", { text: "zhongwen中文", selectionStart: 11, selectionEnd: 11 });
      await wait(300);
      imeDb = await dbAll(page);
      imeRec = imeDb.notes.find((item) => item.id === noteId);
      assert(docOf(imeRec).revision === revBeforeIme && noteText(imeRec) === "AB",
        "longer composition still must not save partial text");
      await cdp.send("Input.insertText", { text: "中文" });
      rec = await waitNote(page, noteId, (item) => noteText(item) === "AB中文", "IME commit saved");
      const revAfterIme = docOf(rec).revision;
      assert(revAfterIme > revBeforeIme, "IME commit should advance revision");

      // A pending debounce timer from normal typing must also be cancelled when composition starts.
      await page.keyboard.type("Z");
      await cdp.send("Input.imeSetComposition", { text: "pin", selectionStart: 3, selectionEnd: 3 });
      await wait(360);
      const pendingDb = await dbAll(page);
      const pendingRec = pendingDb.notes.find((item) => item.id === noteId);
      assert(docOf(pendingRec).revision === revAfterIme && noteText(pendingRec) === "AB中文",
        `pending debounce should pause during composition: rev=${docOf(pendingRec).revision} text=${noteText(pendingRec)}`);
      await cdp.send("Input.insertText", { text: "拼" });
      rec = await waitNote(page, noteId, (item) => noteText(item) === "AB中文Z拼", "typing + IME commit saved");

      // Oversize paste guard on ClipboardEvent (untrusted events still hit Lexical PASTE_COMMAND).
      await page.locator(".note-editor-root p").last().click();
      await page.keyboard.press("End");
      const pasteGuard = await page.evaluate(() => {
        const root = document.querySelector(".note-editor-root");
        const data = new DataTransfer();
        data.setData("text/plain", "x".repeat(300 * 1024));
        const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
        root.dispatchEvent(event);
        return event.defaultPrevented;
      });
      assert(pasteGuard, "over-limit paste should be prevented");
      await waitToast(page, "粘贴内容过大，已取消粘贴");
      await wait(300);
      rec = (await dbAll(page)).notes.find((item) => item.id === noteId);
      assert(noteText(rec) === "AB中文Z拼", "over-limit paste must leave note untouched");

      await page.locator(".note-editor-root p").last().click();
      await page.keyboard.press("End");
      await page.evaluate(() => {
        const root = document.querySelector(".note-editor-root");
        const data = new DataTransfer();
        data.setData("text/plain", " 尾巴");
        root.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      });
      rec = await waitNote(page, noteId, (item) => noteText(item).endsWith(" 尾巴"), "small paste saved");
      assert(noteText(rec) === "AB中文Z拼 尾巴", `small paste text mismatch: ${noteText(rec)}`);

      await page.keyboard.press("Control+b");
      await page.keyboard.type("!");
      rec = await waitNote(page, noteId, (item) => noteText(item) === "AB中文Z拼 尾巴!", "format shortcut + typing saved");
      const savedRuns = docOf(rec).blocks[0].runs || [];
      assert(savedRuns.some((run) => run.text.includes("!") && Array.isArray(run.marks) && run.marks.includes("bold")),
        "bold shortcut should persist a bold mark on the following text");

      const beforeUndo = noteText(rec);
      await page.keyboard.press("Control+z");
      rec = await waitNote(page, noteId, (item) => noteText(item) !== beforeUndo, "undo persisted");
      assert(noteText(rec) === "AB中文Z拼 尾巴", `undo should remove last input: ${noteText(rec)}`);
      await page.keyboard.press("Control+Shift+z");
      rec = await waitNote(page, noteId, (item) => noteText(item) === beforeUndo, "redo persisted");
      assert(noteText(rec) === beforeUndo, "redo should restore the text");

      // Title-only edit goes through the same save queue (updatedAt + revision advance).
      const beforeTitle = rec;
      const bodyBefore = noteText(rec);
      await page.locator(".notes-title").fill("星点设定·改");
      rec = await waitNote(page, noteId,
        (item) => item.title === "星点设定·改" && item.updatedAt > beforeTitle.updatedAt, "title-only save");
      assert(docOf(rec).title === "星点设定·改" && noteText(rec) === bodyBefore,
        "title-only save keeps body and updates doc title");
      assert(docOf(rec).revision === docOf(beforeTitle).revision + 1, "title-only save should bump revision once");
      assert(rec.excerpt === "AB中文Z拼 尾巴!", "excerpt should remain derived from blocks");
      seeded.title = "星点设定·改";
    });

    await runStep("notes: format bar, selection bubble, link popover, block menu and markdown input rules", async () => {
      const baselineDoc = docOf((await dbAll(page)).notes.find((item) => item.id === seeded.noteId));
      const firstBlockId = baselineDoc.blocks[0].id;
      const firstText = "AB中文Z拼 尾巴!";

      await page.locator(".note-editor-root p").first().click();
      await page.keyboard.press("End");
      await page.waitForSelector(".notes-format-dock:not([hidden]) .notes-formatbar");
      const barInfo = await page.evaluate(() => {
        const bar = document.querySelector(".notes-formatbar");
        const buttons = [...bar.querySelectorAll("button")].filter((btn) => btn.offsetParent !== null);
        return {
          role: bar.getAttribute("role"),
          label: bar.getAttribute("aria-label"),
          marks: [...bar.querySelectorAll("[data-fmt]")].map((btn) => btn.dataset.fmt),
          actions: [...bar.querySelectorAll("[data-fmtaction]")].map((btn) => btn.dataset.fmtaction),
          buttons: buttons.map((btn) => ({
            text: btn.innerText.trim(),
            icons: btn.querySelectorAll("svg").length,
            aria: btn.getAttribute("aria-label") || "",
            title: btn.title || "",
          })),
          blockAria: bar.querySelector('[data-fmtaction="block-menu"]')?.getAttribute("aria-label") || "",
          blockTitle: bar.querySelector('[data-fmtaction="block-menu"]')?.title || "",
        };
      });
      assert(barInfo.role === "toolbar" && barInfo.label === "文本格式", "desktop format bar should expose toolbar semantics");
      assert(barInfo.marks.join(",") === "bold,italic,strike,code", `format bar marks mismatch: ${barInfo.marks}`);
      assert(["block-menu", "link", "undo", "redo", "collapse"].every((a) => barInfo.actions.includes(a)),
        `format bar actions missing: ${barInfo.actions}`);
      assert(barInfo.blockAria === "块类型：段落" && barInfo.blockTitle === "块类型：段落",
        `format bar block aria/title mismatch: ${barInfo.blockAria} / ${barInfo.blockTitle}`);
      assert(barInfo.buttons.length >= 8 && barInfo.buttons.every((btn) => btn.text === "" && btn.icons === 1),
        `desktop format bar controls should be icon-only: ${JSON.stringify(barInfo.buttons)}`);
      assert(barInfo.buttons.every((btn) => btn.aria && btn.title),
        "every desktop format bar control needs Chinese aria-label and title");

      // Collapse preference hides the bar and keeps an explicit icon-only expand button.
      await page.locator('.notes-formatbar [data-fmtaction="collapse"]').click();
      assert(await page.locator(".notes-formatbar").evaluate((el) => el.hidden), "collapsed format bar should hide");
      await page.waitForSelector(".notes-format-expand:not([hidden])");
      const expandInfo = await page.evaluate(() => {
        const btn = document.querySelector(".notes-format-expand");
        return {
          text: btn.innerText.trim(),
          icons: btn.querySelectorAll("svg").length,
          aria: btn.getAttribute("aria-label") || "",
          title: btn.title || "",
        };
      });
      assert(expandInfo.text === "" && expandInfo.icons === 1 && expandInfo.aria === "展开格式栏" && expandInfo.title === "展开格式栏",
        `expand format bar control should be an icon-only labelled button: ${JSON.stringify(expandInfo)}`);
      assert(await page.evaluate(() => localStorage.getItem("pixweft:notes:formatbar")) === "collapsed",
        "format bar collapse preference should persist locally");
      await page.locator(".notes-format-expand").click();
      await page.waitForSelector(".notes-formatbar:not([hidden])");
      assert(await page.evaluate(() => localStorage.getItem("pixweft:notes:formatbar")) === "expanded",
        "expanding format bar should persist local preference");

      // New paragraph for applying formats; keep the original block untouched for later steps.
      await page.locator(".note-editor-root p").first().click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll(".note-editor-root > *").length === 2);
      await page.keyboard.type("甲");
      let rec = await waitNote(page, seeded.noteId,
        (item) => docOf(item).blocks.length === 2 && noteText(item).endsWith("甲"), "second paragraph saved");

      // Collapsed caret: bold sets pending format for the next typed text, not the block.
      const barBold = page.locator('.notes-formatbar [data-fmt="bold"]');
      const boldAlreadyPending = (await barBold.getAttribute("aria-pressed")) === "true";
      if (!boldAlreadyPending) {
        await barBold.click();
        await page.waitForFunction(() => document.querySelector('.notes-formatbar [data-fmt="bold"]')?.getAttribute("aria-pressed") === "true");
      }
      await page.keyboard.type("乙");
      rec = await waitNote(page, seeded.noteId,
        (item) => (docOf(item).blocks[1]?.runs || []).some((run) => (run.text || "").includes("乙")
          && Array.isArray(run.marks) && run.marks.includes("bold")),
        "pending bold applied to next typed text");
      const untouchedFirst = docOf(rec).blocks[0].runs || [];
      assert(!untouchedFirst.some((run) => (run.text || "").includes("AB") && Array.isArray(run.marks) && run.marks.includes("bold")),
        "collapsed pending bold must not format the current block's existing text");
      assert(docOf(rec).blocks[0].id === firstBlockId && blockPlain(docOf(rec).blocks[0]) === firstText,
        "formatting should not alter the original paragraph");

      await barBold.click();
      await page.waitForFunction(() => document.querySelector('.notes-formatbar [data-fmt="bold"]')?.getAttribute("aria-pressed") === "false");
      await page.keyboard.type("丙");
      rec = await waitNote(page, seeded.noteId,
        (item) => blockPlain(docOf(item).blocks[1]) === "甲乙丙"
          && (docOf(item).blocks[1].runs || []).some((run) => (run.text || "").includes("丙")
            && !(Array.isArray(run.marks) && run.marks.includes("bold"))),
        "typing after toggling bold off stays plain");

      // Select the last two characters through the keyboard; selection bubble appears above it.
      await page.keyboard.press("End");
      await page.keyboard.press("Shift+ArrowLeft");
      await page.keyboard.press("Shift+ArrowLeft");
      await page.waitForSelector(".notes-sel-bubble:not([hidden])");
      const bubbleInfo = await page.evaluate(() => {
        const bubble = document.querySelector(".notes-sel-bubble");
        const rect = bubble.getBoundingClientRect();
        const sel = window.getSelection();
        const range = sel.rangeCount ? sel.getRangeAt(0) : null;
        const selRect = range ? range.getBoundingClientRect() : null;
        return {
          markCount: bubble.querySelectorAll("[data-fmt]").length,
          hasLink: Boolean(bubble.querySelector('[data-fmtaction="link"]')),
          text: sel ? sel.toString() : "",
          rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
          selRect: selRect ? { left: selRect.left, top: selRect.top, right: selRect.right, bottom: selRect.bottom } : null,
          vw: window.innerWidth,
          vh: window.innerHeight,
        };
      });
      assert(bubbleInfo.markCount === 4 && bubbleInfo.hasLink, "selection bubble should carry 4 marks and link");
      assert(bubbleInfo.text === "乙丙", `selection should cover the last two characters: ${bubbleInfo.text}`);
      const overlap = bubbleInfo.selRect ? !(
        bubbleInfo.rect.bottom <= bubbleInfo.selRect.top
        || bubbleInfo.rect.top >= bubbleInfo.selRect.bottom
        || bubbleInfo.rect.right <= bubbleInfo.selRect.left
        || bubbleInfo.rect.left >= bubbleInfo.selRect.right
      ) : false;
      assert(!overlap, "selection bubble must not cover the selected text");
      assert(bubbleInfo.rect.left >= 0 && bubbleInfo.rect.right <= bubbleInfo.vw
        && bubbleInfo.rect.top >= 0 && bubbleInfo.rect.bottom <= bubbleInfo.vh,
        "selection bubble should stay inside the visual viewport");

      // pointerdown preventDefault keeps selection and editor focus while clicking a bubble button.
      await page.locator('.notes-sel-bubble [data-fmt="bold"]').click();
      rec = await waitNote(page, seeded.noteId,
        (item) => (docOf(item).blocks[1].runs || []).some((run) => (run.text || "").includes("丙")
          && Array.isArray(run.marks) && run.marks.includes("bold")),
        "selection bubble bold applied");
      const afterBubbleClick = await page.evaluate(() => ({
        collapsed: window.getSelection().isCollapsed,
        text: window.getSelection().toString(),
        active: document.activeElement === document.querySelector(".note-editor-root"),
      }));
      assert(!afterBubbleClick.collapsed && afterBubbleClick.text === "乙丙" && afterBubbleClick.active,
        `bubble click should keep selection and editor focus: ${JSON.stringify(afterBubbleClick)}`);

      // Undo/redo buttons are single-step Lexical transactions over the same selection.
      await page.locator('.notes-formatbar [data-fmtaction="undo"]').click();
      await waitNote(page, seeded.noteId,
        (item) => !(docOf(item).blocks[1].runs || []).some((run) => (run.text || "").includes("丙")
          && Array.isArray(run.marks) && run.marks.includes("bold")),
        "undo button reverts bold on selection");
      await page.locator('.notes-formatbar [data-fmtaction="redo"]').click();
      rec = await waitNote(page, seeded.noteId,
        (item) => (docOf(item).blocks[1].runs || []).some((run) => (run.text || "").includes("丙")
          && Array.isArray(run.marks) && run.marks.includes("bold")),
        "redo button restores bold on selection");

      // Link popover: invalid schemes and overlength are rejected without closing.
      await page.locator('.notes-sel-bubble [data-fmtaction="link"]').click();
      await page.waitForSelector(".notes-link-pop:not([hidden])");
      assert(await page.evaluate(() => document.activeElement?.id === "notesLinkUrl"), "link popover should focus the URL input");
      await page.locator("#notesLinkUrl").fill("javascript:alert(1)");
      await page.locator(".notes-link-apply").click();
      await page.waitForSelector(".notes-link-error:not([hidden])");
      assert((await page.locator(".notes-link-error").innerText()).includes("仅支持"),
        "invalid link scheme should show an immediate error");
      assert(!(await page.locator(".notes-link-pop").evaluate((el) => el.hidden)), "invalid link must keep popover open");
      await page.locator("#notesLinkUrl").fill(`https://example.com/${"a".repeat(2050)}`);
      await page.locator(".notes-link-apply").click();
      await page.waitForFunction(() => (document.querySelector(".notes-link-error")?.textContent || "").includes("2048"));
      await page.locator("#notesLinkUrl").fill("https://example.com/path");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector(".notes-link-pop").hidden);
      rec = await waitNote(page, seeded.noteId,
        (item) => (docOf(item).blocks[1].runs || []).some((run) => (run.text || "").includes("丙")
          && Array.isArray(run.marks) && run.marks.includes("link") && run.href === "https://example.com/path"),
        "link mark saved");
      assert(await page.evaluate(() => document.activeElement === document.querySelector(".note-editor-root")),
        "applying link should return focus to the editor");
      await page.waitForSelector(".notes-sel-bubble:not([hidden])");

      // Esc closes the popover, returns focus and leaves the existing link untouched.
      await page.locator('.notes-sel-bubble [data-fmtaction="link"]').click();
      await page.waitForSelector(".notes-link-pop:not([hidden])");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.querySelector(".notes-link-pop").hidden);
      const escState = await page.evaluate(() => ({
        active: document.activeElement === document.querySelector(".note-editor-root"),
        popHidden: document.querySelector(".notes-link-pop").hidden,
      }));
      assert(escState.active && escState.popHidden, "Escape should close link popover and refocus editor");
      assert((docOf(rec).blocks[1].runs || []).some((run) => run.href === "https://example.com/path"),
        "Escape must not remove the existing link");

      // Remove link via the popover.
      await page.locator('.notes-sel-bubble [data-fmtaction="link"]').click();
      await page.waitForSelector(".notes-link-pop:not([hidden])");
      assert(!(await page.locator(".notes-link-remove").evaluate((el) => el.hidden)), "remove action should show for an existing link");
      await page.locator(".notes-link-remove").click();
      await page.waitForFunction(() => document.querySelector(".notes-link-pop").hidden);
      await waitNote(page, seeded.noteId,
        (item) => !(docOf(item).blocks[1].runs || []).some((run) => Array.isArray(run.marks) && run.marks.includes("link")),
        "link removed from selection");
      assert(await page.evaluate(() => document.activeElement === document.querySelector(".note-editor-root")),
        "removing link should return focus to the editor");

      // Collapse selection, then convert block type from the constant bar Aa menu.
      await page.locator(".note-editor-root p").nth(1).click();
      await page.keyboard.press("End");
      await page.waitForFunction(() => document.querySelector(".notes-sel-bubble").hidden);
      const blockId2 = docOf(rec).blocks[1].id;
      await page.locator('.notes-formatbar [data-fmtaction="block-menu"]').click();
      await page.waitForSelector('.notes-format-menu:not([hidden]) [data-blocktype="h2"]');
      assert(await page.locator('.notes-format-menu [data-blocktype="text"]').getAttribute("aria-checked") === "true",
        "block menu should mark the current block type");
      await page.locator('.notes-format-menu [data-blocktype="h2"]').click();
      await page.waitForSelector(".note-editor-root h2");
      rec = await waitNote(page, seeded.noteId,
        (item) => docOf(item).blocks[1]?.type === "heading" && docOf(item).blocks[1]?.level === 2
          && docOf(item).blocks[1]?.id === blockId2
          && (docOf(item).blocks[1]?.runs || []).some((run) => (run.text || "").includes("乙")
            && Array.isArray(run.marks) && run.marks.includes("bold")),
        "paragraph converted to heading 2 keeping id and inline marks");
      assert((await page.locator(".note-editor-root h2").innerText()).trim() === "甲乙丙",
        "heading conversion should keep text");
      await page.waitForFunction(() => document.querySelector('.notes-formatbar [data-fmtaction="block-menu"]')?.getAttribute("aria-label") === "块类型：标题 2");
      assert(await page.evaluate(() => document.activeElement === document.querySelector(".note-editor-root")),
        "block conversion should keep editor focus");

      // Block handle menu shares the same block type items (convert back to paragraph).
      await page.waitForSelector(".notes-blocktools:not([hidden])");
      await page.locator(".notes-tool-more").click();
      await page.waitForSelector('.notes-block-menu:not([hidden]) [data-blocktype="text"]');
      await page.locator('.notes-block-menu [data-blocktype="text"]').click();
      await page.waitForSelector('.note-editor-root > p:has-text("甲乙丙")');
      rec = await waitNote(page, seeded.noteId,
        (item) => docOf(item).blocks[1]?.type === "text" && docOf(item).blocks[1]?.id === blockId2
          && (docOf(item).blocks[1]?.runs || []).some((run) => (run.text || "").includes("乙")
            && Array.isArray(run.marks) && run.marks.includes("bold")),
        "block handle menu converts heading back to text preserving id/marks");

      // Divider conversion never discards existing text: it inserts after the block.
      await page.locator('.notes-formatbar [data-fmtaction="block-menu"]').click();
      await page.waitForSelector('.notes-format-menu:not([hidden]) [data-blocktype="divider"]');
      await page.locator('.notes-format-menu [data-blocktype="divider"]').click();
      await page.waitForSelector(".note-editor-root > hr");
      rec = await waitNote(page, seeded.noteId,
        (item) => docOf(item).blocks.length === 4
          && docOf(item).blocks[1]?.type === "text" && blockPlain(docOf(item).blocks[1]) === "甲乙丙"
          && docOf(item).blocks[2]?.type === "divider" && docOf(item).blocks[3]?.type === "text",
        "divider inserted after the preserved text block");
      assert(await page.locator(".note-editor-root > hr").count() === 1, "exactly one divider should be inserted");
      await page.keyboard.press("Control+z");
      await waitNote(page, seeded.noteId,
        (item) => docOf(item).blocks.length === 2 && docOf(item).blocks.every((block) => block.type === "text"),
        "divider insertion undo should restore the two text blocks");
      assert(await page.locator(".note-editor-root > hr").count() === 0, "undo should remove the divider");

      // Markdown-style input rules in temporary blocks; delete each afterwards.
      const rules = [
        { keys: ["#", "Space"], selector: ".note-editor-root h1", label: "heading 1",
          check: (block) => block.type === "heading" && block.level === 1 },
        { keys: ["-", "Space"], selector: '.note-editor-root ul > li:not([role="checkbox"])', label: "bullet list",
          check: (block) => block.type === "list" && block.ordered === false },
        { keys: ["1.", "Space"], selector: ".note-editor-root ol > li", label: "ordered list",
          check: (block) => block.type === "list" && block.ordered === true },
        { keys: ["[", "Space", "]", "Space"], selector: '.note-editor-root ul > li[role="checkbox"]', label: "todo",
          check: (block) => block.type === "todo" && block.checked === false },
        { keys: [">", "Space"], selector: ".note-editor-root blockquote", label: "quote",
          check: (block) => block.type === "quote" },
        { keys: ["```", "Space"], selector: ".note-editor-root > code", label: "code",
          check: (block) => block.type === "code" },
      ];
      for (const rule of rules) {
        await page.locator(".note-editor-root > p").last().click();
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => {
          const root = document.querySelector(".note-editor-root");
          return root && root.children.length === 3 && root.lastElementChild?.tagName === "P";
        });
        for (const token of rule.keys) {
          if (token === "Space") await page.keyboard.press("Space");
          else await page.keyboard.type(token);
        }
        await page.waitForSelector(rule.selector);
        rec = await waitNote(page, seeded.noteId,
          (item) => docOf(item).blocks.length === 3 && rule.check(docOf(item).blocks[2]),
          `${rule.label} input rule saved`);
        if (rule.label === "todo") {
          const cbBox = await page.locator(rule.selector).first().boundingBox();
          await page.mouse.click(cbBox.x + 8, cbBox.y + cbBox.height / 2);
          rec = await waitNote(page, seeded.noteId,
            (item) => docOf(item).blocks.length === 3 && docOf(item).blocks[2]?.type === "todo"
              && docOf(item).blocks[2]?.checked === true,
            "todo checkbox toggle saved");
        }
        await page.waitForSelector(".notes-blocktools:not([hidden])");
        await page.locator(".notes-tool-more").click();
        await page.waitForSelector('.notes-block-menu:not([hidden]) [data-blockact="delete"]');
        await page.locator('.notes-block-menu [data-blockact="delete"]').click();
        await waitNote(page, seeded.noteId, (item) => docOf(item).blocks.length === 2,
          `${rule.label} test block removed`);
      }

      // Remove the temporary second paragraph so later steps see the original note again.
      await page.locator(".note-editor-root > p").nth(1).click();
      await page.waitForSelector(".notes-blocktools:not([hidden])");
      await page.locator(".notes-tool-more").click();
      await page.waitForSelector('.notes-block-menu:not([hidden]) [data-blockact="delete"]');
      await page.locator('.notes-block-menu [data-blockact="delete"]').click();
      rec = await waitNote(page, seeded.noteId,
        (item) => docOf(item).blocks.length === 1 && blockPlain(docOf(item).blocks[0]) === firstText,
        "temporary formatting paragraph removed");
      assert(docOf(rec).blocks[0].id === firstBlockId, "original block id should survive all format actions");
      assert(await page.locator(".note-editor-root > p").count() === 1, "only the original paragraph should remain");
    });

    await runStep("notes: mobile format bar panels, touch targets and outside/done behavior", async () => {
      const mobileContext = await makeContext(ctx, {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const mpage = await mobileContext.newPage();
      await attachPage(mpage, ctx, "mobile-format");
      try {
        await mpage.goto(`${ctx.base}/?debug=1`);
        await waitSession(mpage);
        await goHome(mpage);
        await mpage.locator("#libSegNotes").click();
        await mpage.waitForSelector("#notes-home-view:not([hidden]) .notes-empty");
        await mpage.locator("#projects-new").click();
        await mpage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
        const box = await mpage.locator(".note-editor-root p").first().boundingBox();
        assert(Boolean(box), "mobile editor paragraph should have a bounding box");
        await mpage.touchscreen.tap(box.x + Math.max(8, box.width / 2), box.y + Math.max(8, box.height / 2));
        await mpage.waitForSelector(".notes-mobile-dock:not([hidden]) .notes-mobile-bar");
        const mobileInfo = await mpage.evaluate(() => {
          const dock = document.querySelector(".notes-format-dock");
          const bar = document.querySelector(".notes-mobile-bar");
          const buttons = [...bar.querySelectorAll("button")].filter((btn) => btn.offsetParent !== null);
          return {
            dockHidden: dock.hidden || getComputedStyle(dock).display === "none",
            labels: buttons.map((btn) => btn.getAttribute("aria-label") || ""),
            titles: buttons.map((btn) => btn.title || ""),
            texts: buttons.map((btn) => btn.innerText.trim()),
            icons: buttons.map((btn) => btn.querySelectorAll("svg").length),
            labelSpans: bar.querySelectorAll(".notes-mobile-key-label").length,
            rects: buttons.map((btn) => {
              const rect = btn.getBoundingClientRect();
              return { w: rect.width, h: rect.height };
            }),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        });
        assert(mobileInfo.dockHidden, "touch mode should hide the desktop constant bar");
        assert(["插入", "文本", "文字", "列表", "撤销", "重做", "完成"].every((label) => mobileInfo.labels.includes(label)),
          `mobile main bar aria labels missing: ${mobileInfo.labels}`);
        assert(mobileInfo.titles.every((title, index) => title === mobileInfo.labels[index]),
          `mobile main bar titles should mirror aria labels: ${JSON.stringify(mobileInfo)}`);
        assert(mobileInfo.labelSpans === 0 && mobileInfo.texts.every((text) => text === "") && mobileInfo.icons.every((count) => count >= 1),
          `mobile main bar controls should be icon-only: ${JSON.stringify(mobileInfo)}`);
        assert(mobileInfo.rects.length >= 7 && mobileInfo.rects.every((rect) => rect.w >= 44 && rect.h >= 44),
          `mobile format keys should be at least 44x44: ${JSON.stringify(mobileInfo.rects)}`);
        assert(mobileInfo.overflow <= 1, `mobile note page should not overflow: ${mobileInfo.overflow}`);
        const touchTools = await mpage.evaluate(() => {
          const pageEl = document.querySelector(".notes-page");
          const tools = document.querySelector(".notes-blocktools");
          const visible = [...tools.querySelectorAll(".notes-tool-btn")].filter((btn) => btn.offsetParent !== null);
          const btn = visible[0] || null;
          const style = btn ? getComputedStyle(btn) : null;
          const toolsRect = tools.getBoundingClientRect();
          const blockRect = document.querySelector(".note-editor-root p").getBoundingClientRect();
          const barTop = document.querySelector(".notes-mobile-bar").getBoundingClientRect().top;
          return {
            touchClass: pageEl.classList.contains("is-touch"),
            toolsHidden: tools.hidden,
            visibleCount: visible.length,
            aria: visible.map((item) => item.getAttribute("aria-label") || ""),
            width: style ? style.width : "",
            height: style ? style.height : "",
            icons: btn ? btn.querySelectorAll("svg").length : 0,
            text: btn ? btn.innerText.trim() : "",
            toolsRight: toolsRect.right,
            toolsBottom: toolsRect.bottom,
            blockLeft: blockRect.left,
            barTop,
          };
        });
        assert(touchTools.touchClass && !touchTools.toolsHidden && touchTools.visibleCount === 1,
          `touch editing should force-show only the block handle: ${JSON.stringify(touchTools)}`);
        assert(touchTools.aria[0] === "块操作" && touchTools.width === "44px" && touchTools.height === "44px"
          && touchTools.icons === 1 && touchTools.text === "",
          `touch block handle should be a 44px icon-only control: ${JSON.stringify(touchTools)}`);
        assert(touchTools.toolsRight <= touchTools.blockLeft - 1 && touchTools.toolsBottom <= touchTools.barTop - 1,
          `touch block handle should stay in the gutter above the mobile bar: ${JSON.stringify(touchTools)}`);
        await mpage.locator(".notes-tool-more").tap();
        await mpage.waitForSelector('.notes-block-menu:not([hidden]) [data-blocktype="h2"]');
        const touchMenuInfo = await mpage.evaluate(() => {
          const menu = document.querySelector(".notes-block-menu");
          const buttons = [...menu.querySelectorAll("button")].filter((btn) => btn.offsetParent !== null);
          const menuRect = menu.getBoundingClientRect();
          return {
            keys: buttons.map((btn) => btn.dataset.blocktype || "").filter(Boolean),
            insertKinds: buttons.filter((btn) => btn.dataset.blockact === "insert").map((btn) => btn.dataset.kind || ""),
            insertLabel: menu.querySelector(".notes-menu-label")?.textContent || "",
            hasDelete: buttons.some((btn) => btn.dataset.blockact === "delete"),
            editorFocused: document.activeElement === document.querySelector(".note-editor-root"),
            x: menuRect.left,
            bottom: menuRect.bottom,
            vw: window.innerWidth,
            barTop: document.querySelector(".notes-mobile-bar").getBoundingClientRect().top,
          };
        });
        assert(touchMenuInfo.keys.join(",") === "text,h1,h2,h3,bullet,ordered,todo,quote,code,divider"
          && touchMenuInfo.insertKinds.join(",") === "frame,layer,image" && touchMenuInfo.insertLabel === "在下方插入"
          && touchMenuInfo.hasDelete,
          `mobile block menu should carry block types, insert entries and delete: ${JSON.stringify(touchMenuInfo)}`);
        assert(touchMenuInfo.editorFocused, `opening the mobile block menu should keep editor focus and keyboard: ${JSON.stringify(touchMenuInfo)}`);
        assert(touchMenuInfo.x >= 0 && touchMenuInfo.x < touchMenuInfo.vw && touchMenuInfo.bottom <= touchMenuInfo.barTop + 1,
          `mobile block menu should stay inside the viewport above the bar: ${JSON.stringify(touchMenuInfo)}`);
        await mpage.keyboard.press("Escape");
        await mpage.waitForFunction(() => document.querySelector(".notes-block-menu").hidden);

        // Marks panel opens above the main bar as a single icon-only unstretched row; tapping bold keeps focus/selection.
        await mpage.locator('.notes-mobile-bar [data-mobilepanel="marks"]').tap();
        await mpage.waitForSelector(".notes-mobile-panel:not([hidden])");
        const panelLayout = await mpage.evaluate(() => {
          const panelEl = document.querySelector(".notes-mobile-panel");
          const panel = panelEl.getBoundingClientRect();
          const bar = document.querySelector(".notes-mobile-bar").getBoundingClientRect();
          const buttons = [...panelEl.querySelectorAll("button")].filter((btn) => btn.offsetParent !== null);
          return {
            panelBottom: panel.bottom,
            barTop: bar.top,
            rows: new Set(buttons.map((btn) => Math.round(btn.getBoundingClientRect().top))).size,
            scrollOverflow: panelEl.scrollWidth - panelEl.clientWidth,
            icons: panelEl.querySelectorAll("svg").length,
            labels: panelEl.querySelectorAll(".notes-mobile-item-label").length,
            texts: buttons.map((btn) => btn.innerText.trim()),
            aria: buttons.map((btn) => btn.getAttribute("aria-label") || ""),
            rects: buttons.map((btn) => {
              const rect = btn.getBoundingClientRect();
              return { w: rect.width, h: rect.height };
            }),
          };
        });
        assert(panelLayout.panelBottom <= panelLayout.barTop + 1, "mobile panel should sit directly above the main bar");
        assert(panelLayout.rects.length === 5 && panelLayout.rows === 1,
          `marks panel should stay a single row of 5 items: ${JSON.stringify(panelLayout)}`);
        assert(panelLayout.rects.every((rect) => rect.w >= 44 && rect.w <= 56 && rect.h >= 44 && rect.h <= 56),
          `marks panel keys should stay compact and unstretched: ${JSON.stringify(panelLayout.rects)}`);
        assert(panelLayout.scrollOverflow <= 1 && panelLayout.icons >= 5,
          `marks panel should fit without wrapping or overflow: ${JSON.stringify(panelLayout)}`);
        assert(panelLayout.labels === 0 && panelLayout.texts.every((text) => text === "")
          && panelLayout.aria.join(",") === "粗体,斜体,删除线,行内代码,链接",
          `mobile panels should be icon-only with Chinese aria labels: ${JSON.stringify(panelLayout)}`);
        await mpage.locator('.notes-mobile-panel [data-fmt="bold"]').tap();
        await mpage.waitForFunction(() => document.querySelector('.notes-mobile-panel [data-fmt="bold"]')?.getAttribute("aria-pressed") === "true");
        assert(await mpage.evaluate(() => document.activeElement === document.querySelector(".note-editor-root")),
          "tapping a mobile format key should keep editor focus");
        await mpage.keyboard.type("M");
        const mdbNote = await waitDb(mpage, (data) => data.notes.length === 0 && data.drafts.length === 1
          && (docOf(data.drafts[0]).blocks[0]?.runs || []).some((run) => (run.text || "").includes("M")
            && Array.isArray(run.marks) && run.marks.includes("bold")), "mobile bold draft saved");
        const mobileNoteId = mdbNote.drafts[0].id;

        // List panel owns only list types; block panel owns the remaining block types (no duplicates).
        await mpage.locator('.notes-mobile-bar [data-mobilepanel="list"]').tap();
        await mpage.waitForSelector('.notes-mobile-panel:not([hidden]) [data-mobile-block="bullet"]');
        const listPanelInfo = await mpage.evaluate(() => {
          const panelEl = document.querySelector(".notes-mobile-panel");
          const buttons = [...panelEl.querySelectorAll("button")].filter((btn) => btn.offsetParent !== null);
          return {
            keys: buttons.map((btn) => btn.dataset.mobileBlock || ""),
            aria: buttons.map((btn) => btn.getAttribute("aria-label") || ""),
            labels: panelEl.querySelectorAll(".notes-mobile-item-label").length,
            texts: buttons.map((btn) => btn.innerText.trim()),
            icons: buttons.map((btn) => btn.querySelectorAll("svg").length),
          };
        });
        assert(listPanelInfo.keys.join(",") === "bullet,ordered,todo" && listPanelInfo.aria.join(",") === "无序列表,有序列表,待办",
          `list panel should own exactly the three list types: ${JSON.stringify(listPanelInfo)}`);
        assert(listPanelInfo.labels === 0 && listPanelInfo.texts.every((text) => text === "")
          && listPanelInfo.icons.every((count) => count === 1),
          `list panel should be icon-only: ${JSON.stringify(listPanelInfo)}`);

        // Block panel converts the block to heading 2 in a compact icon-only row layout.
        await mpage.locator('.notes-mobile-bar [data-mobilepanel="block"]').tap();
        await mpage.waitForSelector('.notes-mobile-panel:not([hidden]) [data-mobile-block="h2"]');
        const blockPanelInfo = await mpage.evaluate(() => {
          const panelEl = document.querySelector(".notes-mobile-panel");
          const panel = panelEl.getBoundingClientRect();
          const bar = document.querySelector(".notes-mobile-bar").getBoundingClientRect();
          const buttons = [...panelEl.querySelectorAll("button")].filter((btn) => btn.offsetParent !== null);
          return {
            panelBottom: panel.bottom,
            barTop: bar.top,
            count: buttons.length,
            keys: buttons.map((btn) => btn.dataset.mobileBlock || ""),
            aria: buttons.map((btn) => btn.getAttribute("aria-label") || ""),
            labels: panelEl.querySelectorAll(".notes-mobile-item-label").length,
            texts: buttons.map((btn) => btn.innerText.trim()),
            icons: buttons.map((btn) => btn.querySelectorAll("svg").length),
            scrollOverflow: panelEl.scrollWidth - panelEl.clientWidth,
            rects: buttons.map((btn) => {
              const rect = btn.getBoundingClientRect();
              return { w: rect.width, h: rect.height };
            }),
          };
        });
        assert(blockPanelInfo.count === 7 && blockPanelInfo.keys.join(",") === "text,h1,h2,h3,quote,code,divider"
          && blockPanelInfo.aria.join(",") === "段落,标题 1,标题 2,标题 3,引用,代码块,分割线",
          `block panel should list 7 non-list block types: ${JSON.stringify(blockPanelInfo)}`);
        assert(blockPanelInfo.panelBottom <= blockPanelInfo.barTop + 1
          && blockPanelInfo.rects.every((rect) => rect.w >= 44 && rect.h >= 44) && blockPanelInfo.scrollOverflow <= 1,
          `block panel keys should be at least 44x44 above the bar without horizontal overflow: ${JSON.stringify(blockPanelInfo)}`);
        assert(blockPanelInfo.labels === 0 && blockPanelInfo.texts.every((text) => text === "")
          && blockPanelInfo.icons.every((count) => count === 1),
          `block panel should be icon-only: ${JSON.stringify(blockPanelInfo)}`);
        await mpage.locator('.notes-mobile-panel [data-mobile-block="h2"]').tap();
        await mpage.waitForSelector(".note-editor-root h2");
        await waitDb(mpage, (data) => data.notes.length === 0 && data.drafts.some((item) => item.id === mobileNoteId
          && docOf(item).blocks[0]?.type === "heading" && docOf(item).blocks[0]?.level === 2),
          "mobile block panel converts draft to heading 2");

        // Insert panel only carries insertable objects (snapshots + image); no list/block duplicates.
        await mpage.locator('.notes-mobile-bar [data-mobilepanel="insert"]').tap();
        await mpage.waitForSelector(".notes-mobile-panel:not([hidden])");
        const insertInfo = await mpage.evaluate(() => {
          const panelEl = document.querySelector(".notes-mobile-panel");
          const panel = panelEl.getBoundingClientRect();
          const bar = document.querySelector(".notes-mobile-bar").getBoundingClientRect();
          const buttons = [...panelEl.querySelectorAll("button")].filter((btn) => btn.offsetParent !== null);
          return {
            hasFrame: Boolean(document.querySelector('[data-mobileinsert="snapshot-frame"]')),
            hasLayer: Boolean(document.querySelector('[data-mobileinsert="snapshot-layer"]')),
            hasImage: Boolean(document.querySelector('[data-mobileinsert="image"]')),
            blockCount: panelEl.querySelectorAll("[data-mobile-block]").length,
            panelBottom: panel.bottom,
            barTop: bar.top,
            count: buttons.length,
            labels: panelEl.querySelectorAll(".notes-mobile-item-label").length,
            texts: buttons.map((btn) => btn.innerText.trim()),
            aria: buttons.map((btn) => btn.getAttribute("aria-label") || ""),
            icons: buttons.map((btn) => btn.querySelectorAll("svg").length),
            scrollOverflow: panelEl.scrollWidth - panelEl.clientWidth,
            rects: buttons.map((btn) => {
              const rect = btn.getBoundingClientRect();
              return { w: rect.width, h: rect.height };
            }),
          };
        });
        assert(insertInfo.hasFrame && insertInfo.hasLayer && insertInfo.hasImage
          && insertInfo.blockCount === 0 && insertInfo.count === 3,
          `mobile insert panel should only carry snapshots and image: ${JSON.stringify(insertInfo)}`);
        assert(insertInfo.panelBottom <= insertInfo.barTop + 1
          && insertInfo.rects.every((rect) => rect.w >= 44 && rect.h >= 44) && insertInfo.scrollOverflow <= 1,
          `insert panel keys should be at least 44x44 above the bar without horizontal overflow: ${JSON.stringify(insertInfo)}`);
        assert(insertInfo.labels === 0 && insertInfo.texts.every((text) => text === "")
          && insertInfo.aria.join(",") === "画布快照,图层快照,图片" && insertInfo.icons.every((count) => count === 1),
          `insert panel should be icon-only with Chinese aria labels: ${JSON.stringify(insertInfo)}`);
        const headBox = await mpage.locator(".notes-head").boundingBox();
        await mpage.touchscreen.tap(headBox.x + headBox.width / 2, headBox.y + 12);
        await mpage.waitForFunction(() => document.querySelector(".notes-mobile-panel").hidden);

        // Refocus the editor if the header tap blurred it, then Done dismisses the bar.
        const pBox = await mpage.locator(".note-editor-root h2").boundingBox();
        await mpage.touchscreen.tap(pBox.x + Math.max(8, pBox.width / 2), pBox.y + Math.max(8, pBox.height / 2));
        await mpage.waitForSelector(".notes-mobile-dock:not([hidden])");
        await mpage.locator('.notes-mobile-bar [data-fmtaction="done"]').tap();
        await mpage.waitForFunction(() => document.querySelector(".notes-mobile-dock").hidden);
        assert(await mpage.evaluate(() => document.activeElement !== document.querySelector(".note-editor-root")),
          "Done should blur the editor and hide the mobile format bar");
      } finally {
        await mobileContext.close();
      }
    });

    await runStep("notes: snapshot blocks, states, jump/return caret, keyboard card actions and command palette", async () => {
      const rec0 = (await dbAll(page)).notes.find((item) => item.id === seeded.noteId);
      const project = (await dbAll(page)).projects.find((item) => item.id === seeded.projectId);
      assert(Boolean(project && project.updatedAt), "project record should expose updatedAt");

      // Focus the text block; desktop block tools stay compact, icon-only and in the left gutter.
      await page.locator(".note-editor-root p").first().click();
      await page.keyboard.press("End");
      await page.waitForSelector(".notes-blocktools:not([hidden])");
      const toolInfo = await page.evaluate(() => {
        const tools = document.querySelector(".notes-blocktools");
        const toolsRect = tools.getBoundingClientRect();
        const blockRect = document.querySelector(".note-editor-root p").getBoundingClientRect();
        const dockRect = document.querySelector(".notes-format-dock").getBoundingClientRect();
        const buttons = [...tools.querySelectorAll(".notes-tool-btn")];
        return {
          tools: { left: toolsRect.left, top: toolsRect.top, right: toolsRect.right, bottom: toolsRect.bottom },
          block: { left: blockRect.left, top: blockRect.top, bottom: blockRect.bottom },
          dockBottom: dockRect.bottom,
          buttons: buttons.map((btn) => {
            const rect = btn.getBoundingClientRect();
            return {
              left: rect.left,
              top: rect.top,
              w: rect.width,
              h: rect.height,
              text: btn.innerText.trim(),
              icons: btn.querySelectorAll("svg").length,
              aria: btn.getAttribute("aria-label") || "",
              title: btn.title || "",
            };
          }),
        };
      });
      assert(toolInfo.buttons.length === 2 && toolInfo.buttons.every((btn) => btn.w <= 36 && btn.h <= 36 && btn.w >= 28 && btn.h >= 28),
        `desktop block tools should be compact: ${JSON.stringify(toolInfo.buttons)}`);
      assert(toolInfo.buttons.every((btn) => btn.text === "" && btn.icons === 1 && btn.aria && btn.title),
        `desktop block tools should be labelled linear icons: ${JSON.stringify(toolInfo.buttons)}`);
      assert(toolInfo.buttons.map((btn) => btn.aria).join(",") === "块操作,在下方插入",
        `desktop block tools should order handle then add: ${JSON.stringify(toolInfo.buttons)}`);
      assert(toolInfo.buttons[0].left < toolInfo.buttons[1].left
        && Math.abs(toolInfo.buttons[0].top - toolInfo.buttons[1].top) <= 1,
        `desktop block handle should sit left of the add button on one row: ${JSON.stringify(toolInfo.buttons)}`);
      assert(toolInfo.tools.right <= toolInfo.block.left - 1 && toolInfo.tools.top >= toolInfo.dockBottom + 1,
        `block tools should sit in the gutter without covering text or the format bar: ${JSON.stringify(toolInfo)}`);

      await page.locator(".notes-tool-add").click();
      await page.waitForSelector('.notes-block-menu:not([hidden]) [data-blockact="insert"][data-kind="frame"]:not([disabled])');
      await page.locator('.notes-block-menu [data-blockact="insert"][data-kind="frame"]').click();
      await page.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 1);
      let rec = await waitNote(page, seeded.noteId, (item) => docOf(item).refs.length === 1, "frame snapshot ref saved");
      let doc = docOf(rec);
      const frameRef = doc.refs[0];
      assert(frameRef.kind === "snapshot" && UUID_RE.test(frameRef.id), "snapshot ref id must be UUID");
      assert(frameRef.projectId === seeded.projectId && frameRef.frameId === seeded.frames[seeded.frameIndex],
        "frame snapshot ref should target captured frame");
      assert(frameRef.layerId === null && frameRef.frameIndex === seeded.frameIndex, "frame snapshot has no layer and keeps frame index");
      assert(frameRef.canvasW === 32 && frameRef.canvasH === 32, "frame snapshot keeps captured canvas size");
      assert(frameRef.labelSnapshot === "星点工程", "frame snapshot keeps project label at capture time");
      const frameCard = page.locator(`.notes-ref-card[data-ref-id="${frameRef.id}"]`);
      assert((await frameCard.getAttribute("aria-label")) === "星点工程 · 第 2 帧 · 可用",
        `frame snapshot aria mismatch: ${await frameCard.getAttribute("aria-label")}`);
      await page.waitForFunction((refId) => {
        const card = document.querySelector(`.notes-ref-card[data-ref-id="${CSS.escape(refId)}"]`);
        const img = card && card.querySelector("img");
        return Boolean(img && !img.hidden && (img.getAttribute("src") || "").startsWith("data:image/png"));
      }, frameRef.id, { timeout: 8000 });
      let db = await waitDb(page, (data) => data.snaps.some((snap) => snap.refId === frameRef.id), "frame snapshot cache");
      let snap = db.snaps.find((item) => item.refId === frameRef.id);
      assert(snap.noteId === seeded.noteId && snap.projectId === seeded.projectId, "snapshot cache binds noteId/projectId");
      assert((snap.dataUrl || "").startsWith("data:image/png"), "snapshot cache stores PNG data URL");
      assert(snap.sourceStamp.startsWith(`${seeded.projectId}|${frameRef.frameId}||32x32|`),
        `snapshot sourceStamp mismatch: ${snap.sourceStamp}`);

      // Layer snapshot after the frame snapshot.
      await page.waitForSelector(".notes-blocktools:not([hidden])");
      await page.locator(".notes-tool-add").click();
      await page.waitForSelector('.notes-block-menu:not([hidden]) [data-blockact="insert"][data-kind="layer"]:not([disabled])');
      await page.locator('.notes-block-menu [data-blockact="insert"][data-kind="layer"]').click();
      await page.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 2);
      rec = await waitNote(page, seeded.noteId, (item) => docOf(item).refs.length === 2, "layer snapshot ref saved");
      doc = docOf(rec);
      const layerRef = doc.refs.find((ref) => ref.layerId !== null);
      assert(Boolean(layerRef), "layer snapshot ref should carry layerId");
      seeded.frameRefId = frameRef.id;
      seeded.layerRefId = layerRef.id;
      assert(layerRef.frameId === seeded.frames[seeded.frameIndex] && layerRef.frameIndex === seeded.frameIndex,
        "layer snapshot targets current frame");
      assert(layerRef.layerId === seeded.layerId && layerRef.canvasW === 32 && layerRef.canvasH === 32,
        "layer snapshot keeps active layer and canvas dimensions");
      db = await waitDb(page, (data) => data.snaps.some((item) => item.refId === layerRef.id), "layer snapshot cache");
      assert(db.snaps.filter((item) => item.noteId === seeded.noteId).length === 2, "two snapshot caches should exist");

      // Jump to project and return with caret intact.
      const caretInfo = await page.evaluate(() => {
        const p = [...document.querySelectorAll(".note-editor-root p")].find((el) => el.textContent.includes("尾巴!"));
        if (!p) return null;
        const range = document.createRange();
        range.selectNodeContents(p);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return { text: p.textContent, offset: p.textContent.length };
      });
      assert(Boolean(caretInfo && caretInfo.text.endsWith("尾巴!")), "expected text block to anchor caret");
      await page.locator(`.notes-ref-card[data-ref-id="${frameRef.id}"]`).click();
      await page.waitForSelector("#noteReturnChip:not([hidden])");
      assert(await page.locator("#notesLayer").evaluate((el) => el.hidden), "jumping to project should hide note layer");
      const jumped = await page.evaluate(() => ({
        projectId: window.__pt.session().project_id(),
        frame: window.__pt.ui.frame,
      }));
      assert(jumped.projectId === seeded.projectId && jumped.frame === seeded.frameIndex,
        `jump target mismatch: ${JSON.stringify(jumped)}`);
      await page.locator("#noteReturnChip").click();
      await page.waitForSelector("#notesLayer:not([hidden])");
      await page.waitForFunction(() => document.activeElement === document.querySelector(".note-editor-root"),
        undefined, { timeout: 5000 });
      await page.keyboard.type("X");
      await waitNote(page, seeded.noteId, (item) => noteText(item).includes(`${caretInfo.text}X`), "caret-restored typing saved");
      const restoredText = await page.locator(".note-editor-root p").evaluateAll((els) =>
        els.find((el) => el.textContent.includes("X"))?.textContent || "");
      assert(restoredText === `${caretInfo.text}X`, `caret did not restore at end: ${restoredText}`);

      // Keyboard activation: Enter on frame card, Space on layer card.
      await page.locator(`.notes-ref-card[data-ref-id="${frameRef.id}"]`).focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector("#noteReturnChip:not([hidden])");
      await page.locator("#noteReturnChip").click();
      await page.waitForSelector("#notesLayer:not([hidden])");
      await page.locator(`.notes-ref-card[data-ref-id="${layerRef.id}"]`).focus();
      await page.keyboard.press("Space");
      await page.waitForSelector("#noteReturnChip:not([hidden])");
      const layerJump = await page.evaluate(() => ({
        projectId: window.__pt.session().project_id(),
        frame: window.__pt.ui.frame,
        layerId: window.__pt.ui.layerId,
      }));
      assert(layerJump.projectId === seeded.projectId && layerJump.frame === seeded.frameIndex && layerJump.layerId === seeded.layerId,
        `layer jump target mismatch: ${JSON.stringify(layerJump)}`);
      await page.locator("#noteReturnChip").click();
      await page.waitForSelector("#notesLayer:not([hidden])");

      // Command palette command inserts a snapshot; Delete on the focused card removes it + cache.
      await page.locator(".note-editor-root p").first().click();
      await page.keyboard.press("End");
      await page.keyboard.press("Control+Shift+P");
      await page.waitForSelector("#command-palette:not([hidden])");
      await page.locator("#command-input").fill("插入当前画布快照");
      await wait(120);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 3, undefined, { timeout: 8000 });
      rec = await waitNote(page, seeded.noteId, (item) => docOf(item).refs.length === 3, "palette snapshot saved");
      const newestId = docOf(rec).refs.find((ref) => ref.id !== frameRef.id && ref.id !== layerRef.id).id;
      assert(UUID_RE.test(newestId), "palette-inserted ref should have UUID");
      await page.waitForFunction((refId) => document.querySelectorAll(".notes-ref-card").length === 3
        && Boolean(document.querySelector(`.notes-ref-card[data-ref-id="${CSS.escape(refId)}"]`)), newestId);
      await page.locator(`.notes-ref-card[data-ref-id="${newestId}"]`).focus();
      await page.keyboard.press("Delete");
      await page.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 2);
      rec = await waitNote(page, seeded.noteId, (item) => !docOf(item).refs.some((ref) => ref.id === newestId), "keyboard delete saved");
      db = await waitDb(page, (data) => !data.snaps.some((item) => item.refId === newestId), "deleted ref cache GC");
      assert(db.snaps.filter((item) => item.noteId === seeded.noteId).length === 2,
        "only the removed snapshot cache should be pruned");
      assert(docOf(rec).refs.length === 2, "note keeps the two remaining refs");

      // Undo restores the deleted snapshot card, and the saved doc keeps its ref.
      await page.locator(".note-editor-root p").first().click();
      await page.keyboard.press("Control+z");
      await page.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 3, undefined, { timeout: 8000 });
      await page.waitForFunction((refId) => {
        const card = document.querySelector(`.notes-ref-card[data-ref-id="${CSS.escape(refId)}"]`);
        return Boolean(card) && card.dataset.status === "ok";
      }, newestId, { timeout: 8000 });
      rec = await waitNote(page, seeded.noteId, (item) => docOf(item).refs.some((ref) => ref.id === newestId), "undo restores snapshot ref");
      assert(docOf(rec).refs.length === 3, "undo keeps the restored ref in the saved doc");
      await page.keyboard.press("Control+Shift+z");
      await page.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 2, undefined, { timeout: 8000 });
      rec = await waitNote(page, seeded.noteId, (item) => !docOf(item).refs.some((ref) => ref.id === newestId), "redo removes snapshot ref again");
      assert(docOf(rec).refs.length === 2, "redo returns to two refs");

      const unchanged = await projectBytesHash(page, seeded.projectId);
      assert(unchanged === seeded.hashBefore, "editing notes and snapshots must not rewrite project bytes");
    });

    await runStep("notes: reload persistence, search/sort, copy regenerates ids and cache, single/all export", async () => {
      await closeNote(page);
      await page.waitForSelector(".notes-card");
      const cardNow = await page.locator(".notes-card").first().innerText();
      assert(cardNow.includes("星点设定·改") && cardNow.includes("引用 2"), `home card metadata mismatch: ${cardNow}`);
      await page.waitForFunction(() => {
        const imgs = [...document.querySelectorAll(".notes-card-thumb img")];
        return imgs.length >= 2 && imgs.slice(0, 2).every((img) => !img.hidden && (img.getAttribute("src") || "").startsWith("data:image/png"));
      }, undefined, { timeout: 8000 });

      await page.reload();
      await waitSession(page);
      await goHome(page);
      await page.waitForFunction(() => {
        const view = document.querySelector("#notes-home-view");
        return Boolean(view && !view.hidden && view.querySelectorAll(".notes-card").length === 1);
      }, undefined, { timeout: 10000 });
      assert((await page.locator("#libSegNotes").getAttribute("aria-selected")) === "true",
        "reload should remember the notes segment");
      assert((await page.locator(".notes-card-title").innerText()).trim() === "星点设定·改",
        "note card title should persist after reload");
      await clickNoteByTitle(page, "星点设定·改");
      assert((await page.locator(".notes-title").inputValue()) === "星点设定·改",
        "title-only edit should survive reload");
      await page.waitForFunction(() => (document.querySelector(".note-editor-root")?.innerText || "").includes("尾巴!X"),
        undefined, { timeout: 8000 });
      assert((await page.locator(".note-editor-root").innerText()).includes("尾巴!X"),
        "body edit and caret-typed X should survive reload");
      await page.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 2
        && [...document.querySelectorAll(".notes-ref-card")].every((el) => el.dataset.status === "ok"));

      // Duplicate from open note; all ids + snapshot caches must be fresh.
      await page.locator(".notes-more").click();
      await page.locator('.notes-more-item[data-action="duplicate"]').click();
      await waitToast(page, "已复制笔记");
      const dupDb = await waitDb(page, (data) => data.notes.length === 2 && data.snaps.length === 4, "duplicated note + copied cache");
      const original = dupDb.notes.find((item) => item.id === seeded.noteId);
      const copy = dupDb.notes.find((item) => item.id !== seeded.noteId);
      const origDoc = docOf(original);
      const copyDoc = docOf(copy);
      assert(copy.title === "星点设定·改 副本", `copy title mismatch: ${copy.title}`);
      assert(UUID_RE.test(copy.id) && copy.id !== original.id, "copy must get a new UUID note id");
      assert(copyDoc.blocks.length === origDoc.blocks.length, "copy should keep block count");
      assert(copyDoc.blocks.every((block) => UUID_RE.test(block.id)
        && !origDoc.blocks.some((orig) => orig.id === block.id)), "copy must regenerate every block id");
      assert(copyDoc.refs.length === 2 && copyDoc.refs.every((ref) => UUID_RE.test(ref.id)
        && !origDoc.refs.some((orig) => orig.id === ref.id)), "copy must regenerate every ref id");
      const refMap = new Map(origDoc.refs.map((ref, index) => [ref.id, copyDoc.refs[index].id]));
      const copyBlocks = copyDoc.blocks.filter((block) => block.type === "snapshot");
      assert(copyBlocks.every((block) => [...refMap.values()].includes(block.ref)),
        "copy snapshot blocks should point at copied ref ids");
      seeded.copyId = copy.id;
      seeded.copyTitle = copy.title;
      for (const newRef of copyDoc.refs) {
        const newSnap = dupDb.snaps.find((snap) => snap.refId === newRef.id);
        const oldRefId = [...refMap.entries()].find(([, value]) => value === newRef.id)[0];
        const oldSnap = dupDb.snaps.find((snap) => snap.refId === oldRefId);
        assert(Boolean(newSnap && oldSnap), "copy cache should exist for every copied ref");
        assert(newSnap.noteId === copy.id && newSnap.dataUrl === oldSnap.dataUrl,
          "copied cache should bind the copy note and reuse the stored thumbnail");
      }
      assert(await projectBytesHash(page, seeded.projectId) === seeded.hashBefore,
        "duplicating a note must not touch project bytes");

      // Single note export (canonical NoteDoc only).
      await page.locator(".notes-more").click();
      const [singleDownload] = await Promise.all([
        page.waitForEvent("download", { timeout: 10000 }),
        page.locator('.notes-more-item[data-action="export"]').click(),
      ]);
      assert(singleDownload.suggestedFilename() === `${seeded.noteId}.json`,
        `single export filename mismatch: ${singleDownload.suggestedFilename()}`);
      const single = await parseDownload(singleDownload);
      assert(single.format === "pixweft-note" && single.schemaVersion === 2 && single.id === seeded.noteId
        && single.title === "星点设定·改" && Array.isArray(single.blocks) && single.refs.length === 2,
        "single export should be canonical NoteDoc JSON");
      assert(!("excerpt" in single) && !("fallbackTitle" in single), "single export must not leak record metadata");
      await closeNote(page);
      await showNotesHome(page);

      // Search narrows notes.
      await page.locator("#home-search").fill("副本");
      await page.waitForFunction(() => document.querySelectorAll(".notes-card").length === 1);
      assert((await page.locator(".notes-card-title").innerText()).trim() === "星点设定·改 副本",
        "search should match the copied note");
      await page.locator("#home-search-clear").click();
      await page.waitForFunction(() => document.querySelectorAll(".notes-card").length === 2);
      await page.locator("#libSort").click();
      await page.waitForSelector("#notes-menu:not([hidden])");
      await page.locator('#notes-menu [data-sortkey="title"][data-sortdir="asc"]').click();
      await page.waitForFunction(() => (localStorage.getItem("pixweft:notes:sort") || "").includes("title"));

      // Export all from home.
      await page.locator("#libMore").click();
      const [allDownload] = await Promise.all([
        page.waitForEvent("download", { timeout: 10000 }),
        page.locator('#notes-menu [data-notesact="export-all"]').click(),
      ]);
      assert(/^pixweft-notes-\d{4}-\d{2}-\d{2}\.json$/.test(allDownload.suggestedFilename()),
        `export-all filename mismatch: ${allDownload.suggestedFilename()}`);
      const all = await parseDownload(allDownload);
      assert(all.format === "pixweft-notes-export" && all.version === 1 && Array.isArray(all.notes) && all.notes.length === 2,
        "export-all payload shape mismatch");
      const ids = new Set(all.notes.map((note) => note.id));
      assert(ids.has(seeded.noteId) && ids.has(seeded.copyId), "export-all should include both notes");
      assert(all.notes.every((note) => note.format === "pixweft-note" && Array.isArray(note.blocks)),
        "export-all entries should be canonical NoteDocs");
      assert(!Number.isNaN(Date.parse(all.exportedAt)), "export-all should carry exportedAt timestamp");
    });

    await runStep("notes: renamed/stale/missing/project-missing states, refresh, cache GC, project bytes untouched", async () => {
      // Rename project; note card shows old-name label and edited state.
      await showProjectsHome(page);
      const projectCard = page.locator(`.project-item[data-id="${seeded.projectId}"] .project-card`);
      await projectCard.locator(".project-menu-btn").click();
      await projectCard.locator(".project-action", { hasText: "改名" }).click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-name").fill("星点工程·新");
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(() => document.querySelector("#project-action-dialog").hidden);
      await waitDb(page, (data) => data.projects.some((item) => item.id === seeded.projectId && item.name === "星点工程·新"),
        "renamed project saved");
      await page.waitForFunction((id) => {
        const name = document.querySelector(`.project-item[data-id="${id}"] .project-name`);
        return Boolean(name && name.textContent === "星点工程·新");
      }, seeded.projectId, { timeout: 8000 });

      await showNotesHome(page);
      await clickNoteByTitle(page, "星点设定·改");
      await page.waitForFunction((refId) => {
        const cards = [...document.querySelectorAll(".notes-ref-card")];
        if (cards.length !== 2 || !cards.every((el) => el.dataset.status === "ok")) return false;
        const card = document.querySelector(`.notes-ref-card[data-ref-id="${CSS.escape(refId)}"]`);
        if (!card) return false;
        return (card.innerText || "").includes("已改名")
          && (card.getAttribute("aria-label") || "").includes("星点工程·新（原名：星点工程）");
      }, seeded.frameRefId, { timeout: 10000 });
      const renamedCard = page.locator(`.notes-ref-card[data-ref-id="${seeded.frameRefId}"]`);
      assert((await renamedCard.innerText()).includes("已改名"), "snapshot card should flag renamed project");
      assert((await renamedCard.getAttribute("aria-label")).includes("星点工程·新（原名：星点工程）"),
        `renamed aria mismatch: ${await renamedCard.getAttribute("aria-label")}`);
      assert(await renamedCard.locator("img").evaluate((img) => !img.hidden && (img.getAttribute("src") || "").startsWith("data:image/png")),
        "renamed snapshot should keep its cached thumbnail");
      await closeNote(page);

      // Resize project canvas from 32x32 to 40x32 -> both snapshots become stale and re-cache with new dims.
      await showProjectsHome(page);
      await page.locator(`.project-item[data-id="${seeded.projectId}"] .project-card`).click();
      await page.waitForFunction((id) => window.__pt.session().project_id() === id, seeded.projectId);
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-width").fill("40");
      await page.locator("#canvas-resize").click();
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => window.__pt.session().canvas_width() === 40);
      await saveNow(page);

      await showNotesHome(page);
      await clickNoteByTitle(page, "星点设定·改");
      const staleHandle = await page.waitForFunction((refId) => {
        const cards = [...document.querySelectorAll(".notes-ref-card")];
        if (cards.length !== 2 || !cards.every((el) => el.dataset.status === "stale")) return false;
        const card = document.querySelector(`.notes-ref-card[data-ref-id="${CSS.escape(refId)}"]`);
        if (!card) return false;
        const aria = card.getAttribute("aria-label") || "";
        const sub = card.querySelector(".notes-ref-sub")?.textContent || "";
        return { aria, sub };
      }, seeded.frameRefId, { timeout: 10000 });
      const staleInfo = await staleHandle.jsonValue();
      const staleCard = page.locator(`.notes-ref-card[data-ref-id="${seeded.frameRefId}"]`);
      assert(staleInfo.aria.includes("已过期·尺寸已变"), `stale aria mismatch: ${JSON.stringify(staleInfo)}`);
      assert(staleInfo.sub.includes("（现 40×32）"),
        `stale card should explain current project dimensions: ${JSON.stringify(staleInfo)}`);
      const resizedProject = (await dbAll(page)).projects.find((item) => item.id === seeded.projectId);
      await waitDb(page, (data) => data.snaps.some((snap) => snap.refId === seeded.frameRefId
        && snap.sourceStamp === `${seeded.projectId}|${seeded.frames[1]}||32x32|${resizedProject.updatedAt}`),
      "stale cache refreshed with current stamp", 8000);

      // Focused card anchors block tools; block menu offers refresh on stale ref.
      await staleCard.focus();
      await page.waitForSelector(".notes-blocktools:not([hidden])");
      await page.locator(".notes-tool-more").click();
      await page.waitForSelector(".notes-block-menu:not([hidden])");
      const refreshBtn = page.locator('.notes-block-menu [data-blockact="refresh"]');
      assert((await refreshBtn.count()) === 1 && (await refreshBtn.innerText()).trim() === "刷新快照",
        "stale snapshot block menu should expose 刷新快照");
      await refreshBtn.click();
      await waitToast(page, "快照已刷新");
      const refreshed = await waitNote(page, seeded.noteId,
        (item) => docOf(item).refs.find((ref) => ref.id === seeded.frameRefId)?.canvasW === 40, "refreshed ref saved");
      assert(docOf(refreshed).refs.find((ref) => ref.id === seeded.frameRefId).labelSnapshot === "星点工程·新",
        "refresh should snapshot the current project label");
      await page.waitForFunction((refId) => {
        const card = document.querySelector(`.notes-ref-card[data-ref-id="${CSS.escape(refId)}"]`);
        return Boolean(card && card.dataset.status === "ok");
      }, seeded.frameRefId, { timeout: 8000 });
      const otherStillStale = await page.locator(`.notes-ref-card[data-ref-id="${seeded.layerRefId}"]`).getAttribute("data-status");
      assert(otherStillStale === "stale", "refreshing one snapshot should not silently rewrite the other");
      await closeNote(page);

      // Delete target frame -> both snapshots report missing.
      await showProjectsHome(page);
      await page.locator(`.project-item[data-id="${seeded.projectId}"] .project-card`).click();
      await page.waitForFunction((id) => window.__pt.session().project_id() === id, seeded.projectId);
      await page.locator('.frame-block[data-index="1"]').click();
      await page.locator("#frame-del").click();
      await page.waitForFunction(() => JSON.parse(window.__pt.session().frames_json()).length === 1);
      assert((await frameIds(page)).length === 1, "fixture frame should be deleted");
      await saveNow(page);

      await showNotesHome(page);
      await clickNoteByTitle(page, "星点设定·改");
      await page.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 2
        && [...document.querySelectorAll(".notes-ref-card")].every((el) => el.dataset.status === "missing"),
      undefined, { timeout: 10000 });
      const missingFrame = page.locator(`.notes-ref-card[data-ref-id="${seeded.frameRefId}"]`);
      const missingAria = await missingFrame.getAttribute("aria-label");
      assert(missingAria.includes("帧不存在") && missingAria.includes("目标缺失"),
        `missing frame aria mismatch: ${missingAria}`);
      const missingLayer = page.locator(`.notes-ref-card[data-ref-id="${seeded.layerRefId}"]`);
      assert((await missingLayer.getAttribute("aria-label")).includes("层不存在"),
        `missing layer aria mismatch: ${await missingLayer.getAttribute("aria-label")}`);
      await missingFrame.click();
      await waitToast(page, "目标帧或图层不存在，无法跳转");
      assert(await page.locator("#notesLayer").evaluate((el) => !el.hidden), "failed jump should keep note open");
      assert(await page.locator("#noteReturnChip").evaluate((el) => el.hidden), "failed jump must not show return chip");
      await closeNote(page);

      // Delete project -> note remains, refs become project-missing, noteSnapshots cache cleaned.
      await showProjectsHome(page);
      const delCard = page.locator(`.project-item[data-id="${seeded.projectId}"] .project-card`);
      await delCard.locator(".project-menu-btn").click();
      await delCard.locator(".project-action", { hasText: "删除工程" }).click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(() => document.querySelector("#project-action-dialog").hidden);
      await page.waitForFunction((id) => !document.querySelector(`.project-item[data-id="${id}"]`), seeded.projectId);
      await waitDb(page, (data) => !data.projects.some((item) => item.id === seeded.projectId), "project removed");
      const afterProjectDelete = await waitDb(page,
        (data) => data.snaps.filter((snap) => snap.projectId === seeded.projectId).length === 0,
        "project snapshot caches GC");
      assert(afterProjectDelete.notes.length === 2, "removing a project must keep both notes");

      await showNotesHome(page);
      await clickNoteByTitle(page, "星点设定·改");
      await page.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 2
        && [...document.querySelectorAll(".notes-ref-card")].every((el) => el.dataset.status === "project-missing"),
      undefined, { timeout: 10000 });
      const orphan = page.locator(`.notes-ref-card[data-ref-id="${seeded.frameRefId}"]`);
      assert((await orphan.getAttribute("aria-label")).includes("工程不在本机"),
        `project-missing aria mismatch: ${await orphan.getAttribute("aria-label")}`);
      await orphan.click();
      await waitToast(page, "工程不在本机，无法跳转");
      assert(await page.locator("#notesLayer").evaluate((el) => !el.hidden), "project-missing click stays in note");
      const finalSnaps = (await dbAll(page)).snaps.length;
      assert(finalSnaps === 0, "opening project-missing note must not recreate cache rows");
    });

    await runStep("notes: multi-tab conflict refuses stale write, discard confirm, delete notes writes tombstones", async () => {
      // Conflict: both tabs hold the same base revision; page 1 saves first, page 2 must be refused.
      const page2 = await coreContext.newPage();
      await attachPage(page2, ctx, "tab2");
      await page2.goto(`${ctx.base}/?debug=1`);
      await waitSession(page2);
      await showNotesHome(page2);
      await clickNoteByTitle(page2, "星点设定·改");
      await page2.waitForFunction(() => (document.querySelector(".note-editor-root")?.innerText || "").includes("尾巴!X"),
        undefined, { timeout: 8000 });

      await page.locator(".note-editor-root p").first().click();
      await page.keyboard.press("End");
      await page.keyboard.type("A");
      let orig = await waitNote(page, seeded.noteId, (item) => noteText(item).includes("尾巴!XA"), "page1 edit saved");
      await page2.locator(".note-editor-root p").first().click();
      await page2.keyboard.press("End");
      await page2.keyboard.type("2");
      await page2.waitForFunction(() => document.querySelector(".notes-save-status").dataset.state === "conflict",
        undefined, { timeout: 10000 });
      await waitToast(page2, "笔记已在其他标签页修改");
      const conflictDb = await waitDb(page2, (data) => {
        const rec = data.notes.find((item) => item.id === seeded.noteId);
        return noteText(rec).includes("尾巴!XA");
      }, "conflict leaves stored note at page1 version");
      orig = conflictDb.notes.find((item) => item.id === seeded.noteId);
      assert(noteText(orig).includes("尾巴!XA") && !noteText(orig).includes("2"),
        "stale tab write must not overwrite newer record");

      await page2.locator(".notes-back").click();
      await page2.waitForSelector("#project-action-dialog:not([hidden])");
      const confirmText = (await page2.locator("#project-action-dialog").innerText()).replace(/\s+/g, " ");
      assert(confirmText.includes("改动尚未保存"), `unsaved confirm text mismatch: ${confirmText}`);
      await page2.locator("#project-action-cancel").click();
      await wait(160);
      assert(await page2.locator("#notesLayer").evaluate((el) => !el.hidden), "cancel should keep note open");
      await page2.locator(".notes-back").click();
      await page2.waitForSelector("#project-action-dialog:not([hidden])");
      await page2.locator("#project-action-ok").click();
      await page2.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      const afterDiscard = (await dbAll(page2)).notes.find((item) => item.id === seeded.noteId);
      assert(noteText(afterDiscard).includes("尾巴!XA") && !noteText(afterDiscard).includes("2"),
        "discard must not save the conflicting draft");
      await page2.close();

      // Delete original from editor -> soft delete to trash (30 days, no tombstone yet).
      await page.locator(".notes-back").click();
      await page.waitForSelector(".notes-card");
      await clickNoteByTitle(page, "星点设定·改");
      await page.locator(".notes-more").click();
      const menuLabels = await page.locator(".notes-more-menu .notes-more-item").allInnerTexts();
      assert(menuLabels.includes("置顶") && menuLabels.includes("移入回收站")
        && !menuLabels.includes("删除笔记"), `note menu labels mismatch: ${menuLabels.join(",")}`);
      await page.locator('.notes-more-item[data-action="delete"]').click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      const delDialog = (await page.locator("#project-action-dialog").innerText()).replace(/\s+/g, " ");
      assert(delDialog.includes("移入回收站") && delDialog.includes("星点设定·改") && delDialog.includes("30 天"),
        `trash confirm mismatch: ${delDialog}`);
      await page.locator("#project-action-ok").click();
      await waitToast(page, "已移入回收站");
      await page.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      let db = await waitDb(page, (data) => {
        const rec = data.notes.find((item) => item.id === seeded.noteId);
        return Boolean(rec && rec.trashedAt > 0);
      }, "original note moved to trash");
      let trashedRec = db.notes.find((item) => item.id === seeded.noteId);
      assert(trashedRec.trashExpiresAt - trashedRec.trashedAt === 30 * 24 * 60 * 60 * 1000,
        "trash retention should be 30 days");
      assert(!db.tombstones.some((item) => item.noteId === seeded.noteId), "trash must not write a tombstone");
      await page.waitForSelector(".notes-card");

      // Trash the copied note too; active list is empty, export-all reports empty.
      await clickNoteByTitle(page, seeded.copyTitle);
      await page.locator(".notes-more").click();
      await page.locator('.notes-more-item[data-action="delete"]').click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-ok").click();
      await waitToast(page, "已移入回收站");
      await page.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      db = await waitDb(page, (data) => data.notes.every((item) => item.trashedAt > 0) && data.notes.length === 2,
        "both notes in trash");
      await showNotesHome(page);
      assert((await page.locator(".notes-empty").innerText()).includes("还没有笔记"),
        "trashing all notes returns the empty active library state");
      await page.locator("#libMore").click();
      const moreText = await page.locator("#notes-menu").innerText();
      assert(moreText.includes("回收站（2）"), `more menu should count trashed notes: ${moreText}`);
      await page.locator('#notes-menu [data-notesact="export-all"]').click();
      await waitToast(page, "还没有笔记可导出");

      // Trash view: lists trashed notes with remaining days; restore keeps the id.
      await page.locator("#libMore").click();
      await page.locator('#notes-menu [data-notesact="toggle-trash"]').click();
      await page.waitForSelector(".notes-trash-head");
      await page.waitForFunction(() => document.querySelectorAll(".notes-card.is-trash").length === 2);
      const trashHead = (await page.locator(".notes-trash-head").innerText()).replace(/\s+/g, " ");
      assert(trashHead.includes("回收站") && trashHead.includes("30 天"), `trash header mismatch: ${trashHead}`);
      const trashMeta = await page.locator(".notes-card.is-trash .notes-card-meta").first().innerText();
      assert(trashMeta.includes("剩余 30 天"), `trash card meta mismatch: ${trashMeta}`);
      const originalTrashCard = page.locator(".notes-card.is-trash").filter({
        has: page.locator(".notes-card-title", { hasText: /^星点设定·改$/ }),
      }).first();
      await originalTrashCard.locator(".notes-trash-restore").click();
      await waitToast(page, "已恢复");
      db = await waitDb(page, (data) => {
        const rec = data.notes.find((item) => item.id === seeded.noteId);
        return Boolean(rec && !rec.trashedAt);
      }, "restored note returns to active library");
      await page.waitForFunction(() => document.querySelectorAll(".notes-card.is-trash").length === 1);
      await page.locator(".notes-trash-back").click();
      await page.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 1
        && document.querySelectorAll(".notes-card.is-trash").length === 0);
      assert((await page.locator(".notes-card-title").innerText()).trim() === "星点设定·改",
        "restored note should reappear in the active grid");

      // Trash view: permanent delete writes a tombstone and clears the derived index row.
      await page.locator("#libMore").click();
      await page.locator('#notes-menu [data-notesact="toggle-trash"]').click();
      await page.waitForSelector(".notes-card.is-trash");
      await page.locator(".notes-card.is-trash .notes-trash-purge").click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      const purgeDialog = (await page.locator("#project-action-dialog").innerText()).replace(/\s+/g, " ");
      assert(purgeDialog.includes("彻底删除") && purgeDialog.includes(seeded.copyTitle),
        `purge confirm mismatch: ${purgeDialog}`);
      await page.locator("#project-action-ok").click();
      await waitToast(page, "已彻底删除笔记");
      db = await waitDb(page, (data) => !data.notes.some((item) => item.id === seeded.copyId)
        && data.tombstones.some((item) => item.noteId === seeded.copyId)
        && !data.index.some((entry) => entry.noteId === seeded.copyId), "purged note tombstone + index cleanup");
      const purgeTomb = db.tombstones.find((item) => item.noteId === seeded.copyId);
      assert(typeof purgeTomb.deletedAt === "number" && purgeTomb.deletedAt > 0, "tombstone should carry deletedAt");
      assert(db.notes.length === 1 && db.notes[0].id === seeded.noteId, "restored note remains active after purge");
      await page.waitForSelector(".notes-empty");

      // Empty trash removes the remaining trashed note with a tombstone.
      await page.locator(".notes-trash-back").click();
      await page.waitForSelector(".notes-card");
      await clickNoteByTitle(page, "星点设定·改");
      await page.locator(".notes-more").click();
      await page.locator('.notes-more-item[data-action="delete"]').click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-ok").click();
      await waitToast(page, "已移入回收站");
      await page.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      await showNotesHome(page);
      await page.locator("#libMore").click();
      await page.locator('#notes-menu [data-notesact="toggle-trash"]').click();
      await page.waitForSelector(".notes-card.is-trash");
      await page.locator(".notes-trash-clear").click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-ok").click();
      await waitToast(page, "回收站已清空");
      db = await waitDb(page, (data) => data.notes.length === 0 && data.tombstones.length === 2 && data.snaps.length === 0,
        "emptied trash tombstones + snapshot cleanup");
      const tombIds = new Set(db.tombstones.map((item) => item.noteId));
      assert(tombIds.has(seeded.noteId) && tombIds.has(seeded.copyId), "tombstones should cover both note ids");
      assert((await page.locator(".notes-empty").innerText()).includes("回收站是空的"), "empty trash shows its empty state");
    });
  } finally {
    await coreContext.close();
  }

  // --- Organization & search: full-text index, filter, pin, hidden segment, lazy trash purge ---
  const searchContext = await makeContext(ctx);
  const searchPage = await searchContext.newPage();
  await attachPage(searchPage, ctx, "search");
  try {
    await runStep("notes: full-text index/search highlight, project filter, pin, hidden segment and lazy trash purge", async () => {
      const deepId = "00000000-0000-4000-8000-000000000401";
      const rocketId = "00000000-0000-4000-8000-000000000402";
      const gammaId = "00000000-0000-4000-8000-000000000403";
      const expiredId = "00000000-0000-4000-8000-000000000404";
      const projectA = "00000000-0000-4000-8000-0000000004a1";
      const projectB = "00000000-0000-4000-8000-0000000004b1";
      const refA1 = {
        id: "00000000-0000-4000-8000-000000000411", kind: "snapshot", projectId: projectA,
        frameId: "f1", layerId: null, frameIndex: 0, canvasW: 32, canvasH: 32, labelSnapshot: "工程甲",
      };
      const refA2 = { ...refA1, id: "00000000-0000-4000-8000-000000000412" };
      const refB = {
        id: "00000000-0000-4000-8000-000000000413", kind: "snapshot", projectId: projectB,
        frameId: "f1", layerId: null, frameIndex: 0, canvasW: 16, canvasH: 16, labelSnapshot: "工程乙",
      };
      const now = Date.now();
      const makeSeedDoc = (id, title, blocks, refs, updatedAt) => ({
        format: "pixweft-note", schemaVersion: 2, id, title, revision: 1,
        createdAt: updatedAt, updatedAt, blocks, refs,
      });
      const seededA = makeSeedDoc(deepId, "Alpha 深度", [
        { id: "00000000-0000-4000-8000-000000000421", type: "text", runs: [{ text: "A".repeat(240) }] },
        { id: "00000000-0000-4000-8000-000000000422", type: "text", runs: [{ text: "深层关键词出现" }] },
        { id: "00000000-0000-4000-8000-000000000423", type: "code", text: "needlecode()" },
      ], [refA1], now - 3000);
      const seededB = makeSeedDoc(rocketId, "Pixel Rocket", [
        { id: "00000000-0000-4000-8000-000000000424", type: "text", runs: [{ text: "英文大小写匹配" }] },
      ], [refA2], now - 2000);
      const seededC = makeSeedDoc(gammaId, "Gamma 笔记", [
        { id: "00000000-0000-4000-8000-000000000425", type: "text", runs: [{ text: "普通内容" }] },
      ], [refB], now - 1000);
      const seededExpired = makeSeedDoc(expiredId, "过期回收站笔记", [
        { id: "00000000-0000-4000-8000-000000000426", type: "text", runs: [{ text: "早就过期" }] },
      ], [], now - 5000);
      await searchPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(searchPage);
      // Open storage once so the v8 upgrade creates notes/noteIndex before seeding.
      await searchPage.evaluate(() => import("/storage.js").then((mod) => mod.listNotes()));
      await seedRecords(searchPage, {
        notes: [
          {
            id: deepId, title: "Alpha 深度", excerpt: "A".repeat(200), fallbackTitle: "A".repeat(30),
            createdAt: now - 3000, updatedAt: now - 3000, refs: [refA1], doc: JSON.stringify(seededA),
          },
          {
            id: rocketId, title: "Pixel Rocket", excerpt: "英文大小写匹配", fallbackTitle: "英文大小写匹配",
            createdAt: now - 2000, updatedAt: now - 2000, refs: [refA2], doc: JSON.stringify(seededB),
          },
          {
            id: gammaId, title: "Gamma 笔记", excerpt: "普通内容", fallbackTitle: "普通内容",
            createdAt: now - 1000, updatedAt: now - 1000, refs: [refB], doc: JSON.stringify(seededC),
          },
          {
            id: expiredId, title: "过期回收站笔记", excerpt: "早就过期", fallbackTitle: "早就过期",
            createdAt: now - 5000, updatedAt: now - 5000, refs: [], doc: JSON.stringify(seededExpired),
            trashedAt: now - 40 * 24 * 60 * 60 * 1000, trashExpiresAt: now - 10 * 24 * 60 * 60 * 1000,
          },
        ],
      });
      await goHome(searchPage);
      await showNotesHome(searchPage);
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 3,
        undefined, { timeout: 10000 });

      // Expired trash row is lazily purged on library open (tombstone written).
      const purged = await waitDb(searchPage, (data) => !data.notes.some((item) => item.id === expiredId)
        && data.tombstones.some((item) => item.noteId === expiredId), "lazy purge of expired trash note");
      assert(purged.notes.length === 3, `expired trash note should be the only one purged: ${purged.notes.length}`);

      // Derived noteIndex rows are (re)built after first paint and carry full text.
      const indexed = await waitDb(searchPage, (data) => [deepId, rocketId, gammaId].every((id) =>
        data.index.some((entry) => entry.noteId === id))
        && data.index.some((entry) => entry.noteId === deepId
          && (entry.text || "").includes("深层关键词出现") && (entry.text || "").includes("needlecode()")),
        "noteIndex rows built", 12000);
      assert(!indexed.index.some((entry) => entry.noteId === expiredId), "purged note index row must be removed");

      // Project filter chips: all / each referenced project with counts.
      const chips = searchPage.locator(".notes-filter-chip");
      assert((await chips.count()) === 3, `project filter chip count mismatch: ${await chips.count()}`);
      await searchPage.locator(".notes-filter-chip", { hasText: "工程甲" }).click();
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 2);
      const filteredTitles = (await searchPage.locator(".notes-card-title").allInnerTexts()).map((text) => text.trim());
      assert(filteredTitles.includes("Alpha 深度") && filteredTitles.includes("Pixel Rocket")
        && !filteredTitles.includes("Gamma 笔记"), `project filter mismatch: ${filteredTitles.join(",")}`);
      await searchPage.locator(".notes-filter-chip", { hasText: "全部工程" }).click();
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 3);

      // Full-text search beyond the 200-char excerpt shows a highlighted snippet.
      await searchPage.locator("#home-search").fill("深层关键词");
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 1);
      const deepExcerpt = searchPage.locator(".notes-card-excerpt");
      assert((await deepExcerpt.locator(".notes-hit").innerText()).trim() === "深层关键词",
        "deep body match should be highlighted in the excerpt snippet");
      assert((await deepExcerpt.innerText()).includes("深层关键词") && (await deepExcerpt.innerText()).startsWith("…"),
        `deep snippet should be centered on the match: ${await deepExcerpt.innerText()}`);
      await searchPage.locator("#home-search-clear").click();
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 3);

      // Case-insensitive title match highlights the matched slice; code block text is searchable.
      await searchPage.locator("#home-search").fill("rocket");
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 1);
      assert((await searchPage.locator(".notes-card-title .notes-hit").innerText()).trim() === "Rocket",
        "title highlight should keep original case");
      await searchPage.locator("#home-search-clear").click();
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 3);
      await searchPage.locator("#home-search").fill("needlecode");
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 1);
      assert((await searchPage.locator(".notes-card-excerpt .notes-hit").innerText()).trim() === "needlecode",
        "code block text should be indexed and highlighted");
      await searchPage.locator("#home-search-clear").click();
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 3);
      await searchPage.locator("#home-search").fill("zzz-nope");
      await searchPage.waitForSelector(".notes-empty");
      assert((await searchPage.locator(".notes-empty").innerText()).includes("没有匹配的笔记"),
        "no-match state should be shown for full-text search");
      await searchPage.locator(".notes-empty .notes-btn").click();
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 3);

      // Pin from the card, unpin from the note page menu, pin again and survive reload.
      const firstTitle = async () => (await searchPage.locator(".notes-card-title").first().innerText()).trim();
      assert((await firstTitle()) === "Gamma 笔记", `default order should be updated desc: ${await firstTitle()}`);
      const alphaCard = () => searchPage.locator(".notes-card", { hasText: "Alpha 深度" }).first();
      await alphaCard().locator(".notes-card-pin").click();
      await waitToast(searchPage, "已置顶");
      await searchPage.waitForFunction(() => (document.querySelector(".notes-card-title")?.innerText || "").trim() === "Alpha 深度");
      await waitDb(searchPage, (data) => data.notes.some((item) => item.id === deepId && item.pinnedAt > 0), "pinnedAt stored");
      assert((await alphaCard().locator(".notes-card-pin").getAttribute("aria-pressed")) === "true",
        "pinned card should expose aria-pressed");
      await alphaCard().click();
      await searchPage.waitForSelector("#notesLayer:not([hidden])");
      await searchPage.locator(".notes-more").click();
      const pinLabel = (await searchPage.locator('.notes-more-item[data-action="pin"]').innerText()).trim();
      assert(pinLabel === "取消置顶", `pinned note menu should offer unpin: ${pinLabel}`);
      await searchPage.locator('.notes-more-item[data-action="pin"]').click();
      await waitToast(searchPage, "已取消置顶");
      await searchPage.locator(".notes-more").click();
      assert((await searchPage.locator('.notes-more-item[data-action="pin"]').innerText()).trim() === "置顶",
        "unpinned note menu should offer pin");
      await closeNote(searchPage);
      await searchPage.waitForFunction(() => (document.querySelector(".notes-card-title")?.innerText || "").trim() === "Gamma 笔记");
      await alphaCard().locator(".notes-card-pin").click();
      await waitToast(searchPage, "已置顶");
      await searchPage.waitForFunction(() => (document.querySelector(".notes-card-title")?.innerText || "").trim() === "Alpha 深度");
      await searchPage.reload();
      await waitSession(searchPage);
      await goHome(searchPage);
      await showNotesHome(searchPage);
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 3);
      assert((await firstTitle()) === "Alpha 深度", "pinned note should stay first after reload");
      const pinnedAfterReload = await dbAll(searchPage);
      const pinnedRec = pinnedAfterReload.notes.find((item) => item.id === deepId);
      assert(Boolean(pinnedRec && pinnedRec.pinnedAt > 0), "pinnedAt should persist locally");

      // Settings: hide the notes segment; command palette still opens the notes library.
      await searchPage.evaluate(() => window.__openSettings("editor"));
      await searchPage.waitForSelector("#settings-dialog:not([hidden])");
      await searchPage.waitForSelector('.settings-panel.on[data-settings-panel="editor"]');
      const editorPanel = (await searchPage.locator('.settings-panel.on[data-settings-panel="editor"]').innerText()).replace(/\s+/g, " ");
      assert(editorPanel.includes("隐藏首页笔记分段") && editorPanel.includes("笔记与工程共用同步后端"),
        `settings notes copy mismatch: ${editorPanel}`);
      const notesHidden = searchPage.locator("#settings-notes-hidden");
      assert(!(await notesHidden.isChecked()), "notes segment should start visible");
      await notesHidden.click();
      await waitToast(searchPage, "已隐藏首页笔记分段");
      await searchPage.locator("#settings-close").click();
      await searchPage.waitForFunction(() => document.querySelector("#settings-dialog").hidden);
      await searchPage.waitForFunction(() => {
        const seg = document.querySelector("#libSeg");
        const list = document.querySelector("#projects-list");
        const notes = document.querySelector("#notes-home-view");
        return Boolean(seg && seg.hidden && list && !list.hidden && notes && notes.hidden);
      }, undefined, { timeout: 10000 });
      assert((await searchPage.evaluate(() => localStorage.getItem("pixweft:notes:seg-hidden"))) === "1",
        "hidden segment preference should be stored locally");
      await searchPage.reload();
      await waitSession(searchPage);
      await goHome(searchPage);
      await searchPage.waitForFunction(() => {
        const seg = document.querySelector("#libSeg");
        const list = document.querySelector("#projects-list");
        return Boolean(seg && seg.hidden && list && !list.hidden);
      }, undefined, { timeout: 10000 });

      // Command palette (on the editor canvas) opens the notes library even with the segment hidden.
      await searchPage.keyboard.press("Escape");
      await searchPage.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
      await searchPage.keyboard.press("Control+Shift+P");
      await searchPage.waitForSelector("#command-palette:not([hidden])");
      await searchPage.locator("#command-input").fill("笔记库");
      await wait(120);
      await searchPage.keyboard.press("Enter");
      await searchPage.waitForSelector("#notes-home-view:not([hidden])", { timeout: 10000 });
      await searchPage.waitForFunction(() => document.querySelectorAll(".notes-grid .notes-card").length === 3);
      assert(await searchPage.locator(".notes-seg-back-btn").isVisible(), "hidden segment should show a back-to-projects control");
      await searchPage.locator(".notes-seg-back-btn").click();
      await searchPage.waitForFunction(() => {
        const list = document.querySelector("#projects-list");
        const notes = document.querySelector("#notes-home-view");
        return Boolean(list && !list.hidden && notes && notes.hidden);
      }, undefined, { timeout: 10000 });

      // Toggle the setting back off restores the segment.
      await searchPage.evaluate(() => window.__openSettings("editor"));
      await searchPage.waitForSelector("#settings-dialog:not([hidden])");
      await searchPage.waitForSelector('.settings-panel.on[data-settings-panel="editor"]');
      assert(await searchPage.locator("#settings-notes-hidden").isChecked(), "hidden checkbox should reflect stored preference");
      await searchPage.locator("#settings-notes-hidden").click();
      await waitToast(searchPage, "已显示首页笔记分段");
      await searchPage.locator("#settings-close").click();
      await searchPage.waitForFunction(() => document.querySelector("#settings-dialog").hidden);
      await searchPage.waitForFunction(() => {
        const seg = document.querySelector("#libSeg");
        return Boolean(seg && !seg.hidden);
      }, undefined, { timeout: 10000 });
    });
  } finally {
    await searchContext.close();
  }

  // --- Draft rules: local-only draft slot, effective-content judgment, default title ---
  const draftContext = await makeContext(ctx);
  const draftPage = await draftContext.newPage();
  await attachPage(draftPage, ctx, "draft");
  try {
    await runStep("notes: new note drafts stay local-only, discard invalid content, recover on reload and keep title snapshot", async () => {
      await draftPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(draftPage);
      await goHome(draftPage);
      await showNotesHome(draftPage);

      const openNewDraft = async () => {
        await draftPage.locator("#projects-new").click();
        await draftPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      };
      const expectDiscarded = async (label) => {
        await closeNote(draftPage);
        await draftPage.waitForSelector(".notes-empty");
        const data = await waitDb(draftPage, (d) => d.notes.length === 0 && d.drafts.length === 0
          && d.tombstones.length === 0, label);
        assert(data.notes.length === 0 && data.drafts.length === 0 && data.tombstones.length === 0,
          `${label}: draft must be discarded without a notes row or tombstone`);
      };

      // 1) Opened-but-empty draft writes nothing; leaving discards nothing.
      await openNewDraft();
      assert((await draftPage.locator(".notes-title").inputValue()) === "",
        "home new-note entry should start with an empty title");
      await wait(250);
      let data = await dbAll(draftPage);
      assert(data.notes.length === 0 && data.drafts.length === 0 && data.tombstones.length === 0,
        "opening an empty draft must not write notes or a draft slot");
      await expectDiscarded("empty draft");

      // 2) Title-only draft: title is persisted to the local slot but never counts as content.
      await openNewDraft();
      await draftPage.locator(".notes-title").fill("只有标题");
      data = await waitDb(draftPage, (d) => d.notes.length === 0 && d.drafts.length === 1
        && docOf(d.drafts[0]).title === "只有标题", "title-only draft slot");
      assert(noteText(data.drafts[0]) === "", "title-only draft should have an empty body");
      await expectDiscarded("title-only draft");

      // 3) Punctuation/full-width spaces only: discard without a record.
      await openNewDraft();
      await draftPage.locator(".note-editor-root").click();
      await draftPage.keyboard.type("，。！？……　 ");
      await waitDb(draftPage, (d) => d.notes.length === 0 && d.drafts.length === 1
        && noteText(d.drafts[0]).includes("，"), "punctuation-only draft slot");
      await expectDiscarded("punctuation-only draft");

      // 4) Typed then undone back to empty: current state is empty, so discard.
      await openNewDraft();
      await draftPage.locator(".note-editor-root").click();
      await draftPage.keyboard.type("A");
      await wait(650);
      await draftPage.keyboard.type("B");
      await wait(650);
      await waitDb(draftPage, (d) => d.notes.length === 0 && d.drafts.length === 1
        && noteText(d.drafts[0]) === "AB", "typed draft before undo");
      await draftPage.keyboard.press("Control+z");
      await wait(120);
      await draftPage.keyboard.press("Control+z");
      await draftPage.waitForFunction(() => (document.querySelector(".note-editor-root")?.innerText || "").trim() === "",
        undefined, { timeout: 5000 });
      await waitDb(draftPage, (d) => d.notes.length === 0 && d.drafts.length === 1
        && noteText(d.drafts[0]) === "", "undone-empty draft slot");
      await expectDiscarded("undone-empty draft");

      // 5) Refresh mid-draft keeps the draft in the local slot and recovers it from the home banner.
      await draftPage.evaluate(async () => {
        const mod = await import("/notes/index.js");
        await mod.createAndOpenNewNote({ title: "工程名快照" });
      });
      await draftPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      assert((await draftPage.locator(".notes-title").inputValue()) === "工程名快照",
        "project/editor entry should pre-fill the current project name snapshot");
      await draftPage.locator(".note-editor-root").click();
      await draftPage.keyboard.type("草稿正文");
      data = await waitDb(draftPage, (d) => d.notes.length === 0 && d.drafts.length === 1
        && docOf(d.drafts[0]).title === "工程名快照" && noteText(d.drafts[0]) === "草稿正文",
        "project-title draft slot");
      const draftId = data.drafts[0].id;
      await draftPage.waitForFunction(() => document.querySelector(".notes-save-status").dataset.state === "saved");

      await draftPage.reload();
      await waitSession(draftPage);
      await goHome(draftPage);
      await showNotesHome(draftPage);
      await draftPage.waitForSelector(".notes-drafts .notes-draft-resume");
      data = await dbAll(draftPage);
      assert(data.notes.length === 0 && data.drafts.length === 1 && data.tombstones.length === 0,
        "reload must keep the draft local-only until it is committed");
      assert((await draftPage.locator(".notes-draft-title").innerText()).trim() === "工程名快照",
        "recovery banner should show the draft title");
      assert((await draftPage.locator(".notes-card").count()) === 0,
        "draft must not appear as a library card");
      await draftPage.locator(".notes-draft-resume").click();
      await draftPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      assert((await draftPage.locator(".notes-title").inputValue()) === "工程名快照",
        "recovered draft should keep its title");
      await draftPage.waitForFunction(() => (document.querySelector(".note-editor-root")?.innerText || "").includes("草稿正文"));
      await closeNote(draftPage);
      const committed = await waitNote(draftPage, draftId,
        (rec) => rec.title === "工程名快照" && noteText(rec) === "草稿正文", "recovered draft committed");
      assert(docOf(committed).revision === 1, "recovered draft should commit at revision 1");
      await waitDb(draftPage, (d) => d.notes.length === 1 && d.drafts.length === 0 && d.tombstones.length === 0,
        "draft slot cleared after commit");
      await draftPage.waitForSelector(".notes-card");

      // 6) Discarding from the home banner removes the slot without note or tombstone.
      await openNewDraft();
      await draftPage.locator(".notes-title").fill("丢弃我");
      await draftPage.locator(".note-editor-root").click();
      await draftPage.keyboard.type("丢弃正文");
      await waitDb(draftPage, (d) => d.notes.length === 1 && d.drafts.length === 1
        && noteText(d.drafts[0]) === "丢弃正文", "second draft slot");
      await draftPage.reload();
      await waitSession(draftPage);
      await goHome(draftPage);
      await showNotesHome(draftPage);
      await draftPage.waitForSelector(".notes-drafts .notes-draft-discard");
      await draftPage.locator(".notes-drafts .notes-draft-discard").click();
      await draftPage.waitForSelector("#project-action-dialog:not([hidden])");
      await draftPage.locator("#project-action-ok").click();
      await waitDb(draftPage, (d) => d.notes.length === 1 && d.drafts.length === 0 && d.tombstones.length === 0,
        "banner discard clears only the draft slot");
    });
  } finally {
    await draftContext.close();
  }

  // --- Image assets: insert/paste/dedupe/oversize/missing/quota/GC ---
  const imageContext = await makeContext(ctx);
  const imgPage = await imageContext.newPage();
  await attachPage(imgPage, ctx, "image");
  try {
    await runStep("notes: image assets insert, paste, dedupe, reject oversize/unsupported, placeholders, quota degrade and GC", async () => {
      const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const TINY_PNG = Buffer.from(PNG_B64, "base64");
      const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x06, 0x00, 0x08, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);

      await imgPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(imgPage);
      await goHome(imgPage);
      await showNotesHome(imgPage);
      await imgPage.locator("#projects-new").click();
      await imgPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await imgPage.locator(".notes-title").fill("图片笔记");
      await imgPage.locator(".note-editor-root").click();
      await imgPage.keyboard.type("图");
      // Wait for the block tools and open the insert menu, then pick a file.
      await imgPage.waitForSelector(".notes-blocktools:not([hidden])");
      await imgPage.locator(".notes-tool-add").click();
      await imgPage.waitForSelector('.notes-block-menu:not([hidden]) [data-blockact="insert"][data-kind="image"]');
      const chooserPromise = imgPage.waitForEvent("filechooser");
      await imgPage.locator('.notes-block-menu [data-blockact="insert"][data-kind="image"]').click();
      const chooser = await chooserPromise;
      await chooser.setFiles({ name: "pixel.png", mimeType: "image/png", buffer: TINY_PNG });
      await imgPage.waitForSelector('.notes-image-block[data-status="ok"] img.notes-image-img');
      await imgPage.waitForFunction(() => {
        const img = document.querySelector(".notes-image-img");
        return Boolean(img && img.complete && img.naturalWidth === 1 && img.naturalHeight === 1);
      });
      let data = await waitDb(imgPage, (d) => d.drafts.length === 1
        && docOf(d.drafts[0]).blocks.some((block) => block.type === "image"), "image block saved in draft");
      const draftDoc = docOf(data.drafts[0]);
      const firstImage = draftDoc.blocks.find((block) => block.type === "image");
      const firstRef = draftDoc.refs.find((ref) => ref.id === firstImage.ref);
      assert(firstRef && firstRef.kind === "asset", "image block should reference an asset ref");
      assert(/^[0-9a-f]{64}$/.test(firstRef.sha256), `asset ref sha256 invalid: ${firstRef.sha256}`);
      assert(firstRef.mime === "image/png" && firstRef.width === 1 && firstRef.height === 1
        && firstRef.bytes === TINY_PNG.length && firstRef.name === "pixel.png",
        `asset ref metadata mismatch: ${JSON.stringify(firstRef)}`);
      assert(!("data" in firstRef) && !("data" in firstImage), "asset bytes must not enter NoteDoc");
      const draftId = data.drafts[0].id;
      assert(data.assets.length === 1 && data.assets[0].sha256 === firstRef.sha256
        && data.assets[0].bytes === TINY_PNG.length && data.assets[0].dataLength === TINY_PNG.length,
        `noteAssets row mismatch: ${JSON.stringify(data.assets)}`);

      // Paste the same image bytes: a second block + ref appears, the asset row is deduped.
      await imgPage.evaluate((b64) => {
        const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
        const root = document.querySelector(".note-editor-root");
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([bytes], "paste.png", { type: "image/png" }));
        root.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dataTransfer, bubbles: true, cancelable: true }));
      }, PNG_B64);
      await imgPage.waitForFunction(() => document.querySelectorAll(".notes-image-block").length === 2);
      data = await waitDb(imgPage, (d) => d.drafts.length === 1
        && docOf(d.drafts[0]).blocks.filter((block) => block.type === "image").length === 2, "pasted image block saved");
      const pastedDoc = docOf(data.drafts[0]);
      const imageBlocks = pastedDoc.blocks.filter((block) => block.type === "image");
      const imageRefs = imageBlocks.map((block) => pastedDoc.refs.find((ref) => ref.id === block.ref));
      assert(imageRefs[0].sha256 === imageRefs[1].sha256 && imageRefs[0].id !== imageRefs[1].id,
        "pasted duplicate should share sha256 with a distinct ref id");
      assert(data.assets.length === 1, "same bytes must keep a single noteAssets row");
      assert(noteText(data.drafts[0]).trim() === "图",
        `image blocks must not leak placeholder text into plain text: ${JSON.stringify(noteText(data.drafts[0]))}`);

      // Oversize file is rejected before storing anything.
      await imgPage.setInputFiles(".notes-image-input", {
        name: "huge.png", mimeType: "image/png", buffer: Buffer.alloc(1024 * 1024 + 1),
      });
      await waitToast(imgPage, "图片超过 1 MiB，请缩小或压缩后重试");
      await wait(250);
      data = await dbAll(imgPage);
      assert(docOf(data.drafts[0]).blocks.filter((block) => block.type === "image").length === 2,
        "oversize image must not insert a block");
      assert(data.assets.length === 1, "oversize image must not write an asset row");

      // Unsupported bytes are rejected by content sniffing.
      await imgPage.setInputFiles(".notes-image-input", {
        name: "fake.png", mimeType: "image/png", buffer: Buffer.from("not an image"),
      });
      await waitToast(imgPage, "不支持的图片格式");
      await wait(250);
      data = await dbAll(imgPage);
      assert(data.assets.length === 1, "unsupported image must not write an asset row");

      // Quota failure degrades with a toast and never inserts a broken block.
      await imgPage.evaluate(() => {
        window.__origAssetPut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (value, key) {
          if (this.name === "noteAssets") throw new DOMException("quota", "QuotaExceededError");
          return window.__origAssetPut.call(this, value, key);
        };
      });
      await imgPage.setInputFiles(".notes-image-input", {
        name: "quota.jpg", mimeType: "image/jpeg", buffer: TINY_JPEG,
      });
      await waitToast(imgPage, "存储空间不足，无法保存图片");
      await wait(250);
      await imgPage.evaluate(() => {
        if (window.__origAssetPut) IDBObjectStore.prototype.put = window.__origAssetPut;
        delete window.__origAssetPut;
      });
      data = await dbAll(imgPage);
      assert(docOf(data.drafts[0]).blocks.filter((block) => block.type === "image").length === 2,
        "quota failure must not insert an image block");
      assert(data.assets.length === 1, "quota failure must not leave an asset row");

      // Commit the draft, reload, and reopen: images rehydrate from noteAssets.
      await closeNote(imgPage);
      const committed = await waitNote(imgPage, draftId,
        (rec) => rec.title === "图片笔记" && docOf(rec).blocks.filter((block) => block.type === "image").length === 2,
        "image draft committed");
      assert(docOf(committed).refs.filter((ref) => ref.kind === "asset").length === 2,
        "committed note should keep both asset refs");
      await imgPage.reload();
      await waitSession(imgPage);
      await goHome(imgPage);
      await showNotesHome(imgPage);
      await clickNoteByTitle(imgPage, "图片笔记");
      await imgPage.waitForSelector('.notes-image-block[data-status="ok"] img.notes-image-img');
      await imgPage.waitForFunction(() => {
        const imgs = [...document.querySelectorAll(".notes-image-img")];
        return imgs.length === 2 && imgs.every((img) => img.complete && img.naturalWidth === 1);
      });
      assert((await imgPage.locator(".notes-image-block").count()) === 2, "both images should render after reopen");
      await closeNote(imgPage);

      // Trashing keeps the image asset (trashed row still references it); purging the
      // trash entry sweeps the now-unreferenced asset row (GC).
      await imgPage.waitForSelector(".notes-card");
      await clickNoteByTitle(imgPage, "图片笔记");
      await imgPage.locator(".notes-more").click();
      await imgPage.locator('.notes-more-item[data-action="delete"]').click();
      await imgPage.waitForSelector("#project-action-dialog:not([hidden])");
      await imgPage.locator("#project-action-ok").click();
      await waitToast(imgPage, "已移入回收站");
      await waitDb(imgPage, (d) => d.notes.length === 1 && d.notes[0].trashedAt > 0 && d.assets.length > 0
        && d.tombstones.length === 0, "trashing note keeps its image asset");
      await imgPage.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      await imgPage.locator("#libMore").click();
      await imgPage.locator('#notes-menu [data-notesact="toggle-trash"]').click();
      await imgPage.waitForSelector(".notes-card.is-trash");
      await imgPage.locator(".notes-card.is-trash .notes-trash-purge").click();
      await imgPage.waitForSelector("#project-action-dialog:not([hidden])");
      await imgPage.locator("#project-action-ok").click();
      await waitToast(imgPage, "已彻底删除笔记");
      await waitDb(imgPage, (d) => d.notes.length === 0 && d.drafts.length === 0 && d.assets.length === 0 && d.tombstones.length === 1
        && d.index.length === 0, "purging trashed note sweeps orphaned image asset");

      // Seed a note whose image asset is missing: runtime placeholder, data intact.
      await imgPage.waitForSelector(".notes-empty");
      const missingId = "00000000-0000-4000-8000-000000000333";
      const missingRef = {
        id: "00000000-0000-4000-8000-000000000334", kind: "asset",
        sha256: "a".repeat(64), mime: "image/png", bytes: 68, width: 1, height: 1, name: "missing.png",
      };
      const missingDoc = {
        format: "pixweft-note", schemaVersion: 2, id: missingId, title: "缺图笔记", revision: 1,
        createdAt: 100, updatedAt: 100,
        blocks: [{ id: "00000000-0000-4000-8000-000000000335", type: "image", ref: missingRef.id, alt: "草图" }],
        refs: [missingRef],
      };
      const now = Date.now();
      await seedRecords(imgPage, {
        notes: [{
          id: missingId, title: "缺图笔记", excerpt: "", fallbackTitle: "", createdAt: now, updatedAt: now + 1,
          refs: [missingRef], doc: JSON.stringify(missingDoc),
        }],
      });
      await imgPage.reload();
      await waitSession(imgPage);
      await goHome(imgPage);
      await showNotesHome(imgPage);
      await clickNoteByTitle(imgPage, "缺图笔记");
      await imgPage.waitForSelector('.notes-image-block[data-status="missing"] .notes-image-placeholder');
      const placeholderText = await imgPage.locator('.notes-image-block[data-status="missing"]').innerText();
      assert(placeholderText.includes("图片资源缺失") && placeholderText.includes("草图"),
        `missing asset placeholder mismatch: ${placeholderText}`);
      const afterPlaceholder = await dbAll(imgPage);
      const kept = afterPlaceholder.notes.find((rec) => rec.id === missingId);
      const keptBlock = docOf(kept).blocks.find((block) => block.id === "00000000-0000-4000-8000-000000000335");
      assert(keptBlock && keptBlock.type === "image" && keptBlock.ref === missingRef.id,
        "missing asset must not downgrade the image block in storage");
      await closeNote(imgPage);
    });
  } finally {
    await imageContext.close();
  }

  // --- Markdown export/import ---
  const mdContext = await makeContext(ctx);
  const mdPage = await mdContext.newPage();
  await attachPage(mdPage, ctx, "markdown");
  try {
    await runStep("notes: markdown export/import with loss summaries, filename rules and image zip round-trip", async () => {
      const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const TINY_PNG = Buffer.from(PNG_B64, "base64");
      await mdPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(mdPage);
      await goHome(mdPage);
      await showNotesHome(mdPage);

      const externalBefore = ctx.externalRequests.length;
      const mdText = [
        "# 导入标题",
        "",
        "正文 **粗体** [链接](https://example.com/a) 脚注[^1] $x$",
        "",
        "- 列表项",
        "  - 嵌套",
        "",
        "> 引用",
        "",
        "![远程](https://example.com/pic.png)",
        "",
        "| a | b |",
        "| --- | --- |",
        "| 1 | 2 |",
      ].join("\n");
      await mdPage.locator("#libMore").click();
      await mdPage.waitForSelector("#notes-menu:not([hidden])");
      const importChooser = mdPage.waitForEvent("filechooser");
      await mdPage.locator('#notes-menu [data-notesact="import-markdown"]').click();
      const chooser = await importChooser;
      await chooser.setFiles({ name: "导入.md", mimeType: "text/markdown", buffer: Buffer.from(mdText, "utf8") });
      await waitToast(mdPage, "已导入 1 篇笔记");
      await waitToast(mdPage, "项内容已降级");
      const afterImport = await waitDb(mdPage, (d) => d.notes.length === 1, "markdown imported");
      assert(ctx.externalRequests.length === externalBefore, "markdown import must not fetch remote images");
      const importedRec = afterImport.notes[0];
      assert(importedRec.title === "", `MDI-12: imported title must stay empty: ${JSON.stringify(importedRec.title)}`);
      const importedDoc = docOf(importedRec);
      assert(importedDoc.blocks[0].type === "heading" && importedDoc.blocks[0].level === 1
        && importedDoc.blocks[0].runs.map((run) => run.text).join("") === "导入标题",
        "imported H1 must stay a heading block (not become the title)");
      assert(!importedDoc.blocks.some((block) => block.type === "image"),
        "remote image must degrade to text");
      assert(!importedDoc.refs.some((ref) => ref.kind === "asset"),
        "remote image must not create an asset ref");
      assert(!importedDoc.refs.some((ref) => ref.kind === "snapshot"), "no snapshot refs from markdown");
      const allPlain = importedDoc.blocks.map((block) => (block.type === "code"
        ? block.text
        : (block.runs || []).map((run) => run.text).join(""))).join("|");
      assert(allPlain.includes("脚注[^1]") && allPlain.includes("$x$") && allPlain.includes("| a | b |"),
        `unsupported constructs must stay as text: ${allPlain}`);
      const listBlocks = importedDoc.blocks.filter((block) => block.type === "list");
      assert(listBlocks.length === 2 && listBlocks[0].indent === 0 && listBlocks[1].indent === 1,
        `nested list indent mismatch: ${JSON.stringify(listBlocks.map((b) => b.indent))}`);
      await mdPage.waitForSelector(".notes-card");
      assert((await mdPage.locator(".notes-card-title").innerText()).trim() === "导入标题",
        "untitled imported note card should fall back to first heading text");

      // Oversized Markdown input is rejected in the UI before any parse.
      await mdPage.locator("#libMore").click();
      await mdPage.waitForSelector("#notes-menu:not([hidden])");
      const hugeChooser = mdPage.waitForEvent("filechooser");
      await mdPage.locator('#notes-menu [data-notesact="import-markdown"]').click();
      const huge = await hugeChooser;
      await huge.setFiles({
        name: "huge.md",
        mimeType: "text/markdown",
        buffer: Buffer.alloc(256 * 1024 + 1, 0x61),
      });
      await waitToast(mdPage, "Markdown 文件超过 256 KiB，无法导入");
      await wait(150);
      assert((await dbAll(mdPage)).notes.length === 1, "oversized markdown must not create a note");

      // Export Markdown from the imported note: filename uses the first H1 (title empty).
      await clickNoteByTitle(mdPage, "导入标题");
      await mdPage.waitForSelector(".note-editor-root");
      await mdPage.locator(".notes-more").click();
      const mdMenuLabels = await mdPage.locator(".notes-more-menu .notes-more-item").allInnerTexts();
      assert(mdMenuLabels.includes("导出 Markdown") && mdMenuLabels.includes("导出 Markdown（含图片）"),
        `markdown export menu missing: ${mdMenuLabels.join(",")}`);
      const [mdDownload] = await Promise.all([
        mdPage.waitForEvent("download", { timeout: 10000 }),
        mdPage.locator('.notes-more-item[data-action="export-md"]').click(),
      ]);
      assert(mdDownload.suggestedFilename() === "导入标题.md",
        `markdown export filename mismatch: ${mdDownload.suggestedFilename()}`);
      const exportedText = readFileSync(await mdDownload.path(), "utf8");
      assert(exportedText.endsWith("\n") && !exportedText.endsWith("\n\n"),
        "markdown export must end with exactly one newline");
      assert(exportedText.startsWith("# 导入标题\n\n"),
        `H1 must stay in body without a prepended title: ${exportedText.slice(0, 24)}`);
      assert(!exportedText.includes(importedRec.id), "markdown export must not leak note ids");
      assert(exportedText.includes("脚注") && exportedText.includes("1"), `footnote text should be preserved in export: ${exportedText}`);
      await closeNote(mdPage);

      // Plain export with a non-empty title drops the title from the body and reports the loss.
      await showNotesHome(mdPage);
      await mdPage.locator("#projects-new").click();
      await mdPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await mdPage.locator(".notes-title").fill("标题笔记");
      await mdPage.locator(".note-editor-root").click();
      await mdPage.keyboard.type("正文内容");
      await waitDb(mdPage, (d) => d.drafts.length === 1 && noteText(d.drafts[0]) === "正文内容",
        "title note draft");
      await mdPage.locator(".notes-more").click();
      const [titleDownload] = await Promise.all([
        mdPage.waitForEvent("download", { timeout: 10000 }),
        mdPage.locator('.notes-more-item[data-action="export-md"]').click(),
      ]);
      assert(titleDownload.suggestedFilename() === "标题笔记.md",
        `title-based markdown filename mismatch: ${titleDownload.suggestedFilename()}`);
      const titleText = readFileSync(await titleDownload.path(), "utf8");
      assert(titleText === "正文内容\n", `export must not prepend title: ${JSON.stringify(titleText)}`);
      await waitToast(mdPage, "项内容已降级");
      const exportToast = await mdPage.locator("#toast").innerText();
      assert(exportToast.includes("标题"), `title loss toast mismatch: ${exportToast}`);
      await closeNote(mdPage);

      // Image note: export Markdown zip with assets/, then import it into a clean library.
      await mdPage.waitForSelector(".notes-card");
      await mdPage.locator("#projects-new").click();
      await mdPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await mdPage.locator(".notes-title").fill("图片笔记");
      await mdPage.locator(".note-editor-root").click();
      await mdPage.keyboard.type("带图");
      await mdPage.waitForSelector(".notes-blocktools:not([hidden])");
      await mdPage.locator(".notes-tool-add").click();
      await mdPage.waitForSelector('.notes-block-menu:not([hidden]) [data-blockact="insert"][data-kind="image"]');
      const imgChooserPromise = mdPage.waitForEvent("filechooser");
      await mdPage.locator('.notes-block-menu [data-blockact="insert"][data-kind="image"]').click();
      const imgChooser = await imgChooserPromise;
      await imgChooser.setFiles({ name: "pixel.png", mimeType: "image/png", buffer: TINY_PNG });
      await mdPage.waitForSelector('.notes-image-block[data-status="ok"] img.notes-image-img');
      await waitDb(mdPage, (d) => d.drafts.length === 1
        && docOf(d.drafts[0]).blocks.some((block) => block.type === "image"), "image draft for markdown");
      await mdPage.locator(".notes-more").click();
      const [zipDownload] = await Promise.all([
        mdPage.waitForEvent("download", { timeout: 10000 }),
        mdPage.locator('.notes-more-item[data-action="export-md-zip"]').click(),
      ]);
      assert(zipDownload.suggestedFilename() === "图片笔记.zip",
        `markdown zip filename mismatch: ${zipDownload.suggestedFilename()}`);
      const zipEntries = readStoredZip(readFileSync(await zipDownload.path()));
      const zipNames = zipEntries.map((entry) => entry.name);
      assert(zipNames.includes("图片笔记.md") && zipNames.some((name) => name.startsWith("assets/")),
        `markdown package entries mismatch: ${zipNames.join(",")}`);
      const assetEntry = zipNames.find((name) => name.startsWith("assets/"));
      const mdEntry = zipEntries.find((entry) => entry.name === "图片笔记.md");
      const mdContent = Buffer.from(mdEntry.data).toString("utf8");
      assert(mdContent.includes(`](assets/${assetEntry.slice("assets/".length)})`),
        `markdown image link should point at the packaged asset: ${mdContent}`);
      await closeNote(mdPage);
    });
  } finally {
    await mdContext.close();
  }

  const mdZipContext = await makeContext(ctx);
  const mdZipPage = await mdZipContext.newPage();
  await attachPage(mdZipPage, ctx, "markdown-zip");
  try {
    await runStep("notes: markdown image zip imports assets, binds image refs and exports all notes", async () => {
      const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const TINY_PNG = Buffer.from(PNG_B64, "base64");
      await mdZipPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(mdZipPage);
      await goHome(mdZipPage);
      await showNotesHome(mdZipPage);
      await mdZipPage.locator("#projects-new").click();
      await mdZipPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await mdZipPage.locator(".notes-title").fill("图片笔记");
      await mdZipPage.locator(".note-editor-root").click();
      await mdZipPage.keyboard.type("带图");
      await mdZipPage.waitForSelector(".notes-blocktools:not([hidden])");
      await mdZipPage.locator(".notes-tool-add").click();
      await mdZipPage.waitForSelector('.notes-block-menu:not([hidden]) [data-blockact="insert"][data-kind="image"]');
      const chooserPromise = mdZipPage.waitForEvent("filechooser");
      await mdZipPage.locator('.notes-block-menu [data-blockact="insert"][data-kind="image"]').click();
      const chooser = await chooserPromise;
      await chooser.setFiles({ name: "pixel.png", mimeType: "image/png", buffer: TINY_PNG });
      await mdZipPage.waitForSelector('.notes-image-block[data-status="ok"] img.notes-image-img');
      await waitDb(mdZipPage, (d) => d.drafts.length === 1
        && docOf(d.drafts[0]).blocks.some((block) => block.type === "image"), "image draft for zip import");
      await mdZipPage.locator(".notes-more").click();
      const [zipDownload] = await Promise.all([
        mdZipPage.waitForEvent("download", { timeout: 10000 }),
        mdZipPage.locator('.notes-more-item[data-action="export-md-zip"]').click(),
      ]);
      const zipBytes = Buffer.from(readFileSync(await zipDownload.path()));
      await closeNote(mdZipPage);
      await waitDb(mdZipPage, (d) => d.notes.length === 1, "image note committed");
      await mdZipPage.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool");
          req.onerror = () => reject(req.error);
          req.onsuccess = () => resolve(req.result);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(["notes", "noteAssets", "noteIndex"], "readwrite");
          tx.objectStore("notes").clear();
          tx.objectStore("noteAssets").clear();
          tx.objectStore("noteIndex").clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      });
      await mdZipPage.reload();
      await waitSession(mdZipPage);
      await goHome(mdZipPage);
      await showNotesHome(mdZipPage);
      await mdZipPage.waitForSelector(".notes-empty");

      await mdZipPage.locator("#libMore").click();
      await mdZipPage.waitForSelector("#notes-menu:not([hidden])");
      const zipChooser = mdZipPage.waitForEvent("filechooser");
      await mdZipPage.locator('#notes-menu [data-notesact="import-markdown"]').click();
      const chooser2 = await zipChooser;
      await chooser2.setFiles({ name: "图片笔记.zip", mimeType: "application/zip", buffer: zipBytes });
      await waitToast(mdZipPage, "已导入 1 篇笔记");
      const afterZip = await waitDb(mdZipPage, (d) => d.notes.length === 1 && d.assets.length === 1,
        "markdown zip imported note and asset");
      const rec = afterZip.notes[0];
      const doc = docOf(rec);
      assert(rec.title === "", `zip import keeps empty title per MDI-12; got: ${rec.title}`);
      const imageBlock = doc.blocks.find((block) => block.type === "image");
      assert(imageBlock, "zip import should bind the packaged image as an image block");
      const imageRef = doc.refs.find((ref) => ref.id === imageBlock.ref && ref.kind === "asset");
      assert(imageRef && imageRef.mime === "image/png" && imageRef.bytes === TINY_PNG.length,
        `zipped asset ref mismatch: ${JSON.stringify(imageRef)}`);
      assert(afterZip.assets[0].sha256 === imageRef.sha256 && afterZip.assets[0].dataLength === TINY_PNG.length,
        "zipped asset bytes should be stored in noteAssets");
      assert((await mdZipPage.locator(".notes-card-title").innerText()).trim() === "带图",
        "imported untitled note should fall back to its first text line");
      await clickNoteByTitle(mdZipPage, "带图");
      await mdZipPage.waitForSelector('.notes-image-block[data-status="ok"] img.notes-image-img');
      await mdZipPage.waitForFunction(() => {
        const img = document.querySelector(".notes-image-img");
        return Boolean(img && img.complete && img.naturalWidth === 1);
      });
      await closeNote(mdZipPage);

      await mdZipPage.waitForSelector(".notes-card");
      await mdZipPage.locator("#libMore").click();
      await mdZipPage.waitForSelector("#notes-menu:not([hidden])");
      const [allMdDownload] = await Promise.all([
        mdZipPage.waitForEvent("download", { timeout: 10000 }),
        mdZipPage.locator('#notes-menu [data-notesact="export-all-markdown"]').click(),
      ]);
      assert(/^pixweft-notes-\d{4}-\d{2}-\d{2}\.zip$/.test(allMdDownload.suggestedFilename()),
        `export-all markdown filename mismatch: ${allMdDownload.suggestedFilename()}`);
      const allZipNames = readStoredZip(readFileSync(await allMdDownload.path()))
        .map((entry) => entry.name);
      assert(allZipNames.includes("带图.md") && allZipNames.some((name) => name.startsWith("assets/")),
        `export-all markdown entries mismatch: ${allZipNames.join(",")}`);
    });
  } finally {
    await mdZipContext.close();
  }

  // --- Seeded context: capacity, future schema, unknown blocks, missing refs ---
  const seedContext = await makeContext(ctx);
  const seedPage = await seedContext.newPage();
  await attachPage(seedPage, ctx, "seeded");
  try {
    await runStep("notes: 500-block limit keeps dirty/not truncated, 256KiB limit, future readonly, unknown blocks, missing refs", async () => {
      await seedPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(seedPage);
      await goHome(seedPage);
      await showNotesHome(seedPage);
      const now = Date.now();
      const ids = await seedPage.evaluate(async (now) => {
        const blocks500 = Array.from({ length: 500 }, (_, index) => ({
          id: crypto.randomUUID(), type: "text", text: `第${index + 1}块 ` + "内容".repeat(20),
        }));
        const bigId = crypto.randomUUID();
        const bigDoc = {
          format: "pixweft-note", schemaVersion: 1, id: bigId, title: "容量边界", revision: 1,
          createdAt: now, updatedAt: now, blocks: blocks500, refs: [],
        };
        const byteId = crypto.randomUUID();
        const byteText = "a".repeat(245000);
        const byteDoc = {
          format: "pixweft-note", schemaVersion: 1, id: byteId, title: "字节边界", revision: 1,
          createdAt: now, updatedAt: now + 30, blocks: [{ id: crypto.randomUUID(), type: "text", text: byteText }], refs: [],
        };
        const futureId = crypto.randomUUID();
        const futureDoc = {
          format: "pixweft-note", schemaVersion: 3, id: futureId, title: "未来版本", revision: 1,
          createdAt: now, updatedAt: now + 10, futureField: { a: 1 },
          blocks: [{ id: crypto.randomUUID(), type: "text", text: "来自未来" }], refs: [],
        };
        const unknownId = crypto.randomUUID();
        const unknownRefId = crypto.randomUUID();
        const unknownDoc = {
          format: "pixweft-note", schemaVersion: 1, id: unknownId, title: "未知块", revision: 1,
          createdAt: now, updatedAt: now + 20,
          blocks: [
            { id: crypto.randomUUID(), type: "text", text: "开头", futureTextFlag: true },
            { id: crypto.randomUUID(), type: "future-widget", foo: 7, ref: unknownRefId },
            { id: crypto.randomUUID(), type: "text", text: "结尾" },
          ],
          refs: [{ id: unknownRefId, kind: "future-ref", payload: { x: 1 } }],
        };
        const missingId = crypto.randomUUID();
        const missingRefId = crypto.randomUUID();
        const missingDoc = {
          format: "pixweft-note", schemaVersion: 1, id: missingId, title: "缺失引用", revision: 1,
          createdAt: now, updatedAt: now + 40,
          blocks: [
            { id: crypto.randomUUID(), type: "text", text: "前文" },
            { id: crypto.randomUUID(), type: "snapshot", ref: missingRefId },
          ],
          refs: [],
        };
        const rows = [
          { id: bigId, title: "容量边界", excerpt: "", fallbackTitle: "第1块", createdAt: now, updatedAt: now, refs: [], doc: JSON.stringify(bigDoc) },
          { id: byteId, title: "字节边界", excerpt: "a".repeat(200), fallbackTitle: "a".repeat(200), createdAt: now, updatedAt: now + 30, refs: [], doc: JSON.stringify(byteDoc) },
          { id: futureId, title: "未来版本", excerpt: "来自未来", fallbackTitle: "来自未来", createdAt: now, updatedAt: now + 10, refs: [], doc: JSON.stringify(futureDoc) },
          { id: unknownId, title: "未知块", excerpt: "开头", fallbackTitle: "开头", createdAt: now, updatedAt: now + 20, refs: unknownDoc.refs, doc: JSON.stringify(unknownDoc) },
          { id: missingId, title: "缺失引用", excerpt: "前文", fallbackTitle: "前文", createdAt: now, updatedAt: now + 40, refs: missingDoc.refs, doc: JSON.stringify(missingDoc) },
        ];
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool");
          req.onerror = () => reject(req.error);
          req.onsuccess = () => resolve(req.result);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction("notes", "readwrite");
          for (const row of rows) tx.objectStore("notes").put(row);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.abort || tx.error);
        });
        db.close();
        return { bigId, byteId, futureId, unknownId, unknownRefId, missingId, missingRefId };
      }, now);
      await seedPage.locator("#libSegProjects").click();
      await wait(100);
      await showNotesHome(seedPage);
      await seedPage.waitForFunction(() => document.querySelectorAll(".notes-card").length === 5);

      // Future schemaVersion -> readonly fallback.
      await clickNoteByTitle(seedPage, "未来版本");
      await seedPage.waitForSelector(".notes-readonly-view:not([hidden])");
      assert(await seedPage.locator(".notes-title").isDisabled(), "future schema note title must be disabled");
      assert((await seedPage.locator(".notes-readonly-tip").innerText()).includes("只读：此笔记由更新版本创建"),
        "future schema note should explain why it is readonly");
      assert((await seedPage.locator(".notes-save-status").innerText()).includes("只读"),
        "future schema note status should say readonly");
      assert((await seedPage.locator(".notes-readonly-view").innerText()).includes("来自未来"),
        "future schema note body should render read-only text");
      await closeNote(seedPage);

      // Unknown block preserved through edit/save; missing ref normalizes to placeholder text.
      await clickNoteByTitle(seedPage, "未知块");
      await seedPage.waitForSelector(".note-editor-root p");
      await seedPage.waitForSelector(".notes-unsupported-block-inner");
      assert((await seedPage.locator(".notes-unsupported-block-inner").innerText()).includes("不支持的块（future-widget）"),
        "unknown block should render unsupported placeholder");
      await seedPage.locator(".note-editor-root p").first().click();
      await seedPage.keyboard.press("End");
      await seedPage.keyboard.type("！");
      await seedPage.waitForFunction(() => document.querySelector(".notes-save-status").dataset.state === "saved");
      await wait(220);
      let db = await dbAll(seedPage);
      let unknownRow = db.notes.find((item) => item.id === ids.unknownId);
      let unknownDoc = docOf(unknownRow);
      assert(unknownDoc.blocks.some((block) => block.type === "future-widget" && block.foo === 7),
        "saving note must preserve unknown block payload verbatim");
      assert(unknownDoc.blocks.some((block) => block.type === "text" && blockPlain(block) === "开头！"),
        "known text block should still save alongside unknown block");
      assert(unknownDoc.blocks.some((block) => block.type === "text" && block.futureTextFlag === true),
        "known block unknown fields must survive save");
      assert(unknownDoc.refs.some((ref) => ref.id === ids.unknownRefId),
        "unknown block ref must survive the first save");
      await seedPage.locator(".note-editor-root p").first().click();
      await seedPage.keyboard.press("End");
      await seedPage.keyboard.type("？");
      db = await waitDb(seedPage, (data) => {
        const row = data.notes.find((item) => item.id === ids.unknownId);
        return Boolean(row) && docOf(row).blocks.some((block) => block.type === "text" && blockPlain(block) === "开头！？");
      }, "second save with unknown-block ref");
      unknownRow = db.notes.find((item) => item.id === ids.unknownId);
      unknownDoc = docOf(unknownRow);
      assert(unknownDoc.refs.some((ref) => ref.id === ids.unknownRefId),
        "unknown block ref must survive a second save");
      assert(unknownDoc.blocks.some((block) => block.type === "future-widget" && block.ref === ids.unknownRefId),
        "unknown block keeps its ref after saving");
      await closeNote(seedPage);

      await clickNoteByTitle(seedPage, "缺失引用");
      await seedPage.waitForSelector(".note-editor-root p");
      await wait(200);
      assert((await seedPage.locator(".note-editor-root").innerText()).includes("[快照引用缺失]"),
        "snapshot block targeting a missing ref should degrade to placeholder text");
      await closeNote(seedPage);

      // 500 blocks allowed; adding the 501st rejects save without truncating DOM, Backspace recovers.
      await clickNoteByTitle(seedPage, "容量边界");
      await seedPage.waitForSelector(".note-editor-root p");
      assert((await seedPage.locator(".note-editor-root p").count()) === 500, "seeded note should open with 500 blocks");
      const bigBefore = (await dbAll(seedPage)).notes.find((item) => item.id === ids.bigId);
      await seedPage.locator(".note-editor-root p").last().click();
      await seedPage.keyboard.press("End");
      await seedPage.keyboard.press("Enter");
      await seedPage.waitForFunction(() => document.querySelector(".notes-save-status").dataset.state === "validation_failed",
        undefined, { timeout: 10000 });
      assert((await seedPage.locator(".notes-save-status").innerText()).includes("笔记过大"),
        "over-limit status should be explicit");
      assert((await seedPage.locator("#toast").innerText()).includes("笔记过大，请拆分或删除部分内容"),
        "over-limit toast text mismatch");
      assert((await seedPage.locator(".note-editor-root p").count()) === 501,
        "over-limit draft should stay in memory (501 blocks) instead of truncating");
      await wait(350);
      const bigFailed = (await dbAll(seedPage)).notes.find((item) => item.id === ids.bigId);
      assert(bigFailed.updatedAt === bigBefore.updatedAt && docOf(bigFailed).blocks.length === 500,
        "over-limit write must not reach IndexedDB");
      await seedPage.keyboard.press("Backspace");
      await seedPage.waitForFunction(() => document.querySelector(".notes-save-status").dataset.state === "saved",
        undefined, { timeout: 10000 });
      await wait(180);
      const bigFixed = (await dbAll(seedPage)).notes.find((item) => item.id === ids.bigId);
      assert(bigFixed.updatedAt > bigBefore.updatedAt && docOf(bigFixed).blocks.length === 500,
        "removing the extra block should let the 500-block note save again");
      assert(docOf(bigFixed).revision > docOf(bigBefore).revision, "recovered save should advance revision");
      await closeNote(seedPage);

      // 256 KiB byte limit via long single block (245 KB seed + 25 KB insert).
      await clickNoteByTitle(seedPage, "字节边界");
      await seedPage.waitForSelector(".note-editor-root p");
      const byteBefore = (await dbAll(seedPage)).notes.find((item) => item.id === ids.byteId);
      assert(blockPlain(docOf(byteBefore).blocks[0]).length === 245000, "byte fixture should load intact");
      await seedPage.locator(".note-editor-root p").first().click();
      await seedPage.keyboard.press("End");
      await seedPage.keyboard.insertText("b".repeat(25000));
      await seedPage.waitForFunction(() => document.querySelector(".notes-save-status").dataset.state === "validation_failed",
        undefined, { timeout: 15000 });
      assert((await seedPage.locator("#toast").innerText()).includes("笔记过大"),
        "byte overflow should surface the same size message");
      const domLen = await seedPage.locator(".note-editor-root").evaluate((root) => {
        const p = root.querySelector("p");
        return p ? p.textContent.length : 0;
      });
      assert(domLen === 270000, `byte overflow draft should remain in DOM (got ${domLen})`);
      await wait(300);
      const byteFailed = (await dbAll(seedPage)).notes.find((item) => item.id === ids.byteId);
      assert(byteFailed.updatedAt === byteBefore.updatedAt && blockPlain(docOf(byteFailed).blocks[0]).length === 245000,
        "byte-overflow write must not reach IndexedDB");
      await seedPage.locator(".notes-back").click();
      await seedPage.waitForSelector("#project-action-dialog:not([hidden])");
      await seedPage.locator("#project-action-ok").click();
      await seedPage.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      const byteAfter = (await dbAll(seedPage)).notes.find((item) => item.id === ids.byteId);
      assert(byteAfter.updatedAt === byteBefore.updatedAt, "abandoning over-limit draft leaves stored note unchanged");
      await showNotesHome(seedPage);
    });

    await runStep("notes: duplicate block ids repair, shared-ref block delete, top-level extras, status labels", async () => {
      const now = Date.now();
      const ids = await seedPage.evaluate(async (now) => {
        const noteId = crypto.randomUUID();
        const dupPid = crypto.randomUUID();
        const snapA = crypto.randomUUID();
        const snapB = crypto.randomUUID();
        const refId = crypto.randomUUID();
        const projectId = crypto.randomUUID();
        const doc = {
          format: "pixweft-note", schemaVersion: 1, id: noteId, title: "边界规则", revision: 1,
          createdAt: now, updatedAt: now,
          customTop: { keep: 1 }, customFlag: "yes",
          blocks: [
            { id: dupPid, type: "text", text: "甲" },
            { id: dupPid, type: "text", text: "乙" },
            { id: snapA, type: "snapshot", ref: refId },
            { id: snapB, type: "snapshot", ref: refId },
          ],
          refs: [{
            id: refId, kind: "snapshot", projectId, frameId: crypto.randomUUID(), frameIndex: 0,
            layerId: null, canvasW: 32, canvasH: 32, labelSnapshot: "远端工程",
          }],
        };
        const row = {
          id: noteId, title: "边界规则", excerpt: "甲", fallbackTitle: "甲",
          createdAt: now, updatedAt: now, refs: doc.refs, doc: JSON.stringify(doc),
        };
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool");
          req.onerror = () => reject(req.error);
          req.onsuccess = () => resolve(req.result);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction("notes", "readwrite");
          tx.objectStore("notes").put(row);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.abort || tx.error);
        });
        db.close();
        return { noteId, dupPid, snapA, snapB, refId, projectId };
      }, now);
      await seedPage.reload();
      await waitSession(seedPage);
      await showNotesHome(seedPage);
      await clickNoteByTitle(seedPage, "边界规则");
      await seedPage.waitForSelector(".note-editor-root p");
      await seedPage.waitForFunction(() => document.querySelectorAll(".notes-ref-card").length === 2);
      assert((await seedPage.locator(".note-editor-root p").count()) === 2, "duplicate-id paragraphs should both render");
      const cardIds = await seedPage.locator(".notes-ref-card").evaluateAll((els) => els.map((el) => el.dataset.blockId));
      assert(cardIds.length === 2 && cardIds.every(Boolean) && cardIds[0] !== cardIds[1],
        `shared-ref cards should carry distinct block ids: ${JSON.stringify(cardIds)}`);

      // Edit first paragraph -> save repairs duplicate pid and keeps top-level extras.
      await seedPage.locator(".note-editor-root p").first().click();
      await seedPage.keyboard.press("End");
      await seedPage.keyboard.type("!");
      await seedPage.waitForFunction(() => document.querySelector(".notes-save-status").dataset.state === "saved");
      await wait(220);
      let db = await dbAll(seedPage);
      let rec = db.notes.find((item) => item.id === ids.noteId);
      let doc = docOf(rec);
      const blockIds = doc.blocks.map((block) => block.id);
      assert(blockIds.every(Boolean) && new Set(blockIds).size === blockIds.length,
        `saved doc should have unique block ids: ${JSON.stringify(blockIds)}`);
      assert(doc.blocks.filter((block) => block.type === "text").map(blockPlain).join("|") === "甲!|乙",
        "duplicate-pid paragraphs should both survive with distinct ids");
      assert(doc.blocks[0].id === ids.dupPid && doc.blocks[1].id !== ids.dupPid,
        "first block keeps its pid; duplicate occurrence gets a fresh id");
      assert(JSON.stringify(doc.customTop) === JSON.stringify({ keep: 1 }) && doc.customFlag === "yes",
        `top-level unknown fields must survive save: ${JSON.stringify(doc)}`);
      assert(rec.updatedAt === doc.updatedAt, "row updatedAt must equal doc.updatedAt after note save");
      assert(doc.refs.length === 1 && doc.blocks.filter((block) => block.type === "snapshot").length === 2,
        "shared ref should stay single in refs while both snapshot blocks reference it");

      // Focus second shared-ref card and Delete -> only that block disappears.
      const secondCard = seedPage.locator(`.notes-ref-card[data-block-id="${ids.snapB}"]`);
      await secondCard.focus();
      await seedPage.keyboard.press("Delete");
      await waitNote(seedPage, ids.noteId,
        (item) => !docOf(item).blocks.some((block) => block.type === "snapshot" && block.id === ids.snapB),
        "shared ref block delete saved");
      db = await dbAll(seedPage);
      rec = db.notes.find((item) => item.id === ids.noteId);
      doc = docOf(rec);
      const remainingSnaps = doc.blocks.filter((block) => block.type === "snapshot");
      assert(remainingSnaps.length === 1 && remainingSnaps[0].id === ids.snapA,
        `deleting focused shared-ref card should remove only that block: ${JSON.stringify(remainingSnaps)}`);
      assert(doc.refs.length === 1 && doc.refs[0].id === ids.refId, "remaining block still resolves the shared ref");
      await closeNote(seedPage);

      // Status labels for not-here / deleted cards rendered by the editor module.
      const labels = await seedPage.evaluate(async () => {
        const mod = await import("/notes/note-editor.js");
        const container = document.createElement("div");
        container.style.cssText = "position:fixed;left:-9999px;top:0;width:400px;";
        document.body.appendChild(container);
        const rid1 = crypto.randomUUID();
        const rid2 = crypto.randomUUID();
        const refs = [
          {
            id: rid1, kind: "snapshot", projectId: crypto.randomUUID(), frameId: crypto.randomUUID(),
            frameIndex: 0, layerId: null, canvasW: 32, canvasH: 32, labelSnapshot: "云端工程",
          },
          {
            id: rid2, kind: "snapshot", projectId: crypto.randomUUID(), frameId: crypto.randomUUID(),
            frameIndex: 0, layerId: null, canvasW: 32, canvasH: 32, labelSnapshot: "已删工程",
          },
        ];
        const views = {
          [rid1]: { status: "not-here", currentName: "", renamed: false, frameIndex: 0, canvasW: 32, canvasH: 32 },
          [rid2]: { status: "deleted", currentName: "", renamed: false, frameIndex: 0, canvasW: 32, canvasH: 32 },
        };
        const now = Date.now();
        const doc = {
          format: "pixweft-note", schemaVersion: 1, id: crypto.randomUUID(), title: "状态", revision: 1,
          createdAt: now, updatedAt: now,
          blocks: [
            { id: crypto.randomUUID(), type: "snapshot", ref: rid1 },
            { id: crypto.randomUUID(), type: "snapshot", ref: rid2 },
          ],
          refs,
        };
        const editor = await mod.createNoteEditor(container, doc, {
          getRefs: () => refs,
          getRefView: (id) => views[id] || null,
          onChange() {},
          onActiveBlockChange() {},
          loadThumbnail() {},
        });
        const cards = [...container.querySelectorAll(".notes-ref-card")];
        const out = cards.map((card) => ({
          status: card.dataset.status,
          badge: card.querySelector(".notes-ref-badge")?.textContent || "",
          sub: card.querySelector(".notes-ref-sub")?.textContent || "",
          aria: card.getAttribute("aria-label") || "",
        }));
        editor.destroy();
        container.remove();
        return out;
      });
      assert(labels.length === 2 && labels[0].status === "not-here" && labels[0].badge === "未在此设备"
        && labels[0].sub === "未在此设备" && labels[0].aria.includes("未在此设备"),
        `not-here card labels mismatch: ${JSON.stringify(labels[0])}`);
      assert(labels[1].status === "deleted" && labels[1].badge === "已删除"
        && labels[1].sub === "工程已删除" && labels[1].aria.includes("已删除"),
        `deleted card labels mismatch: ${JSON.stringify(labels[1])}`);
    });
  } finally {
    await seedContext.close();
  }

  // --- Service worker offline + lazy vendor runtime cache ---
  const swContext = await makeContext(ctx, { serviceWorkers: "allow", noRoute: true });
  const swPage = await swContext.newPage();
  await attachPage(swPage, ctx, "sw");
  try {
    await runStep("notes: SW precache excludes vendor, runtime caches vendor, offline reopen works, missing vendor degrades", async () => {
      await swPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(swPage);
      await swPage.evaluate(() => navigator.serviceWorker.ready.then(() => true));
      await swPage.reload();
      await waitSession(swPage);
      await swPage.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 15000 });
      const cacheList = () => swPage.evaluate(async () => {
        const names = await caches.keys();
        const out = [];
        for (const name of names) {
          const cache = await caches.open(name);
          for (const req of await cache.keys()) out.push({ cache: name, path: new URL(req.url).pathname });
        }
        return out;
      });
      let cached = await cacheList();
      const precacheName = cached.find((entry) => entry.path === "/notes/index.js")?.cache;
      assert(Boolean(precacheName && /^pixweft-v\d+$/.test(precacheName)),
        `notes shell should be in a versioned precache: ${JSON.stringify(cached.slice(0, 4))}`);
      const paths = cached.filter((entry) => entry.cache === precacheName).map((entry) => entry.path);
      assert(paths.includes("/notes/index.js") && paths.includes("/notes/note-editor.js") && paths.includes("/notes/notes.css"),
        "SW precache should include notes shell assets");
      assert(!paths.includes("/vendor/lexical.mjs"), "vendor/lexical.mjs must not be precached at install");

      await showNotesHome(swPage);
      await swPage.locator("#projects-new").click();
      await swPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await swPage.locator(".notes-title").fill("离线笔记");
      await swPage.locator(".note-editor-root").click();
      await swPage.keyboard.type("离线正文");
      let db = await waitDb(swPage, (data) => data.notes.length === 0 && data.drafts.length === 1
        && noteText(data.drafts[0]) === "离线正文", "online draft saved");
      await swPage.waitForFunction(() => document.querySelector(".notes-save-status").dataset.state === "saved");
      cached = await cacheList();
      assert(cached.some((entry) => entry.path === "/vendor/lexical.mjs" && entry.cache === precacheName),
        "opening the editor online should write vendor/lexical.mjs into runtime cache");
      await closeNote(swPage);
      db = await waitDb(swPage, (data) => data.notes.length === 1 && data.drafts.length === 0
        && noteText(data.notes[0]) === "离线正文", "online note committed on close");
      const offlineNoteId = db.notes[0].id;
      await swPage.waitForSelector(".notes-card");

      await swContext.setOffline(true);
      await swPage.reload();
      await waitSession(swPage);
      await goHome(swPage);
      await swPage.waitForSelector(".notes-card");
      assert((await swPage.locator(".notes-card-title").innerText()).trim() === "离线笔记",
        "offline reload should show the saved note card");
      await clickNoteByTitle(swPage, "离线笔记");
      await swPage.waitForSelector(".note-editor-root p");
      assert((await swPage.locator(".notes-title").inputValue()) === "离线笔记", "offline editor should load cached note");
      await swPage.locator(".note-editor-root p").first().click();
      await swPage.keyboard.press("End");
      await swPage.keyboard.type("·离线续写");
      db = await waitDb(swPage, (data) => noteText(data.notes.find((item) => item.id === offlineNoteId) || { doc: "{}" }) === "离线正文·离线续写",
        "offline note save", 10000);
      assert(noteText(db.notes[0]) === "离线正文·离线续写", "offline edit should persist locally");
      await closeNote(swPage);
      await swPage.waitForSelector(".notes-card");

      await swPage.evaluate(async () => {
        const names = await caches.keys();
        for (const name of names) {
          const cache = await caches.open(name);
          for (const req of await cache.keys()) {
            if (req.url.includes("/vendor/lexical.mjs")) await cache.delete(req);
          }
        }
      });
      await swPage.reload();
      await waitSession(swPage);
      await goHome(swPage);
      await swPage.waitForSelector(".notes-card");
      await swPage.locator(".notes-card").first().click();
      await waitToast(swPage, "编辑器加载失败", 12000);
      assert(await swPage.locator("#notesLayer").evaluate((el) => el.hidden),
        "missing vendor offline should fail closed and keep notes home visible");
      await swContext.setOffline(false).catch(() => {});
    });
  } finally {
    await swContext.close();
  }

  // --- IndexedDB v6 -> v7 blocked upgrade and auto close on versionchange ---
  const dbContext = await makeContext(ctx);
  const oldPage = await dbContext.newPage();
  const newPage = await dbContext.newPage();
  await attachPage(oldPage, ctx, "db-old");
  await attachPage(newPage, ctx, "db-new");
  try {
    await runStep("notes: IndexedDB v6 blocks v8 with clear error, closes on versionchange for v9", async () => {
      await oldPage.goto(`${ctx.base}/manifest.webmanifest`);
      const opened = await oldPage.evaluate(() => new Promise((resolve) => {
        const req = indexedDB.open("pixeltool", 6);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const name of ["projects", "projectMeta", "snapshots", "themes", "themeAssets"]) {
            if (!db.objectStoreNames.contains(name)) {
              db.createObjectStore(name, { keyPath: name === "snapshots" ? "slot" : "id" });
            }
          }
        };
        req.onsuccess = () => { window.__oldDb = req.result; resolve("opened"); };
        req.onerror = () => resolve(`error ${req.error}`);
        req.onblocked = () => resolve("blocked");
      }));
      assert(opened === "opened", `v6 fixture failed to open: ${opened}`);
      await newPage.goto(`${ctx.base}/manifest.webmanifest`);
      const blocked = await newPage.evaluate(async () => {
        const mod = await import("/storage.js");
        try { await mod.listNotes(); return "unexpected ok"; } catch (error) { return `error:${error.message}`; }
      });
      assert(blocked.startsWith("error:"), `v8 upgrade should be blocked while v6 is open: ${blocked}`);
      assert(blocked.includes("阻塞") || blocked.includes("标签页"),
        `blocked message should explain another tab is open: ${blocked}`);
      await oldPage.evaluate(() => { window.__oldDb.close(); });
      await wait(120);
      const retry = await newPage.evaluate(async () => {
        const mod = await import("/storage.js");
        const list = await mod.listNotes();
        const stores = await new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool");
          req.onsuccess = () => { const names = [...req.result.objectStoreNames]; req.result.close(); resolve(names); };
          req.onerror = () => reject(req.error);
        });
        return { list: list.length, stores };
      });
      assert(retry.list === 0, "retry listNotes should start empty");
      for (const name of ["notes", "noteSnapshots", "noteTombstones", "noteDrafts", "noteAssets", "noteIndex"]) {
        assert(retry.stores.includes(name), `v8 upgrade missing store ${name}`);
      }
      assert(retry.stores.length === 11, `v8 should have 11 stores: ${retry.stores.join(",")}`);

      const takeover = await oldPage.evaluate(() => new Promise((resolve) => {
        const req = indexedDB.open("pixeltool", 9);
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
        req.onsuccess = () => { req.result.close(); finish("opened"); };
        req.onblocked = () => finish("blocked");
        setTimeout(() => finish("timeout"), 2500);
      }));
      assert(takeover === "opened", `v8 connection should auto-close on versionchange: ${takeover}`);
    });
  } finally {
    await dbContext.close();
  }

  // --- Conflict copies + full backup round-trip ---
  const backupContext = await makeContext(ctx);
  const backupPage = await backupContext.newPage();
  await attachPage(backupPage, ctx, "backup");
  try {
    await runStep("notes: conflict copies are read-only, keep/discard resolve, full backup v2 round-trips notes", async () => {
      await backupPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(backupPage);
      await goHome(backupPage);
      await showNotesHome(backupPage);

      await backupPage.locator("#projects-new").click();
      await backupPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await backupPage.locator(".notes-title").fill("备份笔记");
      await backupPage.locator(".note-editor-root").click();
      await backupPage.keyboard.type("本地正文");
      const db0 = await waitDb(backupPage, (data) => data.notes.length === 0 && data.drafts.length === 1
        && docOf(data.drafts[0]).title === "备份笔记" && noteText(data.drafts[0]) === "本地正文",
        "backup draft saved without a notes row");
      const mainId = db0.drafts[0].id;
      await closeNote(backupPage);
      const savedMain = await waitNote(backupPage, mainId,
        (rec) => rec.title === "备份笔记" && noteText(rec) === "本地正文", "backup note committed");
      assert(docOf(savedMain).revision === 1, "backup note should commit at revision 1");
      await backupPage.waitForSelector(".notes-card");
      assert((await backupPage.locator(".notes-card").first().innerText()).includes("备份笔记"),
        "saved note should appear on notes home");

      // 1) Conflict copy: read-only page, then "保留此版" replaces the main note.
      const conflict1 = `${mainId}-conflict-deadbeef`;
      await seedConflictCopy(backupPage, {
        mainId, conflictKey: conflict1, title: "冲突中的另一版", text: "冲突正文",
        revision: 7, updatedAt: Date.now() + 5,
      });
      await backupPage.reload();
      await waitSession(backupPage);
      await showNotesHome(backupPage);
      await backupPage.waitForSelector(".notes-card.is-conflict .notes-card-badge");
      assert((await backupPage.locator(".notes-card.is-conflict .notes-card-badge").innerText()).trim() === "冲突副本",
        "conflict row should show a 冲突副本 badge");
      await backupPage.locator(".notes-card.is-conflict").click();
      await backupPage.waitForSelector("#notesLayer:not([hidden]) .notes-conflict-bar:not([hidden])");
      assert(await backupPage.locator(".notes-title").isDisabled(), "conflict copy title must stay read-only");
      assert((await backupPage.locator(".notes-readonly-tip").innerText()).includes("只读：冲突副本"),
        "conflict copy should explain read-only state");
      assert((await backupPage.locator(".notes-readonly-view").innerText()).includes("冲突正文"),
        "conflict copy should render its blocks read-only");
      await backupPage.waitForFunction(() => {
        const el = document.querySelector(".notes-conflict-diff");
        return Boolean(el && el.dataset.state === "diff");
      }, undefined, { timeout: 8000 });
      const diffText = await backupPage.locator(".notes-conflict-diff").innerText();
      assert(diffText.includes("标题不同") && /修改|新增|删除/.test(diffText),
        `conflict bar should summarize differences: ${diffText}`);
      assert((await backupPage.locator(".notes-conflict-keep").innerText()).includes("替换"),
        "conflict keep button should explain replace semantics");
      await backupPage.locator(".notes-conflict-keep").click();
      await waitToast(backupPage, "已保留此版");
      await backupPage.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      let db = await waitDb(backupPage, (data) => {
        const main = data.notes.find((item) => item.id === mainId);
        return Boolean(main) && main.title === "冲突中的另一版"
          && !data.notes.some((item) => item.id === conflict1)
          && data.tombstones.some((item) => item.noteId === conflict1);
      }, "conflict copy kept as main note");
      let mainRec = db.notes.find((item) => item.id === mainId);
      assert(noteText(mainRec) === "冲突正文" && docOf(mainRec).revision === 8,
        `kept conflict copy should replace main content/revision: ${mainRec.title}#${docOf(mainRec).revision}`);
      assert(!db.tombstones.some((item) => item.noteId === mainId), "keeping a conflict copy clears the main tombstone");

      // 2) Another conflict copy: "删除" removes only the copy and tombstones it.
      const conflict2 = `${mainId}-conflict-cafebabe`;
      await seedConflictCopy(backupPage, {
        mainId, conflictKey: conflict2, title: "要丢弃的冲突版", text: "丢弃正文",
        revision: 2, updatedAt: Date.now() + 9,
      });
      await backupPage.reload();
      await waitSession(backupPage);
      await showNotesHome(backupPage);
      await backupPage.waitForSelector(".notes-card.is-conflict");
      await backupPage.locator(".notes-card.is-conflict").click();
      await backupPage.waitForSelector("#notesLayer:not([hidden]) .notes-conflict-bar:not([hidden])");
      await backupPage.locator(".notes-conflict-discard").click();
      await backupPage.waitForSelector("#project-action-dialog:not([hidden])");
      assert((await backupPage.locator("#project-action-dialog").innerText()).includes("删除冲突副本"),
        "discard should confirm deleting only the conflict copy");
      await backupPage.locator("#project-action-ok").click();
      await waitToast(backupPage, "已删除冲突副本");
      await backupPage.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      db = await waitDb(backupPage, (data) => !data.notes.some((item) => item.id === conflict2)
        && data.tombstones.some((item) => item.noteId === conflict2), "conflict copy discarded");
      assert(db.notes.some((item) => item.id === mainId && item.title === "冲突中的另一版"),
        "discarding a conflict copy must not touch the main note");

      // 3) Export full backup v2: main notes only, conflict rows excluded.
      const conflict3 = `${mainId}-conflict-feedface`;
      await seedConflictCopy(backupPage, {
        mainId, conflictKey: conflict3, title: "导出时忽略的冲突副本", text: "不应进备份",
        revision: 3, updatedAt: Date.now() + 11,
      });
      await backupPage.reload();
      await waitSession(backupPage);
      await goHome(backupPage);
      await backupPage.evaluate(() => window.__openSettings("storage"));
      await backupPage.waitForSelector("#settings-dialog:not([hidden])");
      const [download] = await Promise.all([
        backupPage.waitForEvent("download"),
        backupPage.locator("#settings-backup").click(),
      ]);
      const zipBytes = readFileSync(await download.path());
      const entries = readStoredZip(zipBytes);
      const manifestEntry = entries.find((entry) => entry.name === "backup.json");
      assert(manifestEntry, "full backup manifest missing");
      const manifest = JSON.parse(Buffer.from(manifestEntry.data).toString("utf8"));
      assert(manifest.format === "pixweft-backup" && manifest.kind === "full" && manifest.version === 2,
        "full backup manifest identity mismatch");
      assert(Array.isArray(manifest.notes) && manifest.notes.length === 1 && manifest.notes[0].id === mainId,
        `full backup should list only normal notes: ${JSON.stringify(manifest.notes)}`);
      assert(manifest.notes[0].file === `notes/${mainId}.json`, "full backup note path mismatch");
      assert(entries.some((entry) => entry.name === `notes/${mainId}.json`), "full backup note entry missing");
      assert(!entries.some((entry) => entry.name.includes(conflict3) || entry.name.includes("conflict")),
        "conflict copies must never enter a full backup");
      const backedDoc = JSON.parse(Buffer.from(entries.find((entry) => entry.name === `notes/${mainId}.json`).data)
        .toString("utf8"));
      assert(backedDoc.id === mainId && backedDoc.title === "冲突中的另一版" && blockPlain(backedDoc.blocks[0]) === "冲突正文",
        "backup note JSON should carry the canonical NoteDoc");
      await closeSettings(backupPage);

      // 4) Permanently delete the main note (via trash), add a different note, then
      //    import the backup: missing note is restored (tombstone cleared), existing note is kept.
      await showNotesHome(backupPage);
      await clickNoteByTitle(backupPage, "冲突中的另一版");
      await backupPage.locator(".notes-more").click();
      await backupPage.locator('.notes-more-item[data-action="delete"]').click();
      await backupPage.waitForSelector("#project-action-dialog:not([hidden])");
      await backupPage.locator("#project-action-ok").click();
      await waitToast(backupPage, "已移入回收站");
      await backupPage.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      await backupPage.locator("#libMore").click();
      await backupPage.locator('#notes-menu [data-notesact="toggle-trash"]').click();
      await backupPage.waitForSelector(".notes-card.is-trash");
      await backupPage.locator(".notes-card.is-trash .notes-trash-purge").click();
      await backupPage.waitForSelector("#project-action-dialog:not([hidden])");
      await backupPage.locator("#project-action-ok").click();
      await waitToast(backupPage, "已彻底删除笔记");
      await waitDb(backupPage, (data) => !data.notes.some((item) => item.id === mainId)
        && data.tombstones.some((item) => item.noteId === mainId), "main note purged before restore");
      await backupPage.locator(".notes-trash-back").click();

      await showNotesHome(backupPage);
      await backupPage.locator("#projects-new").click();
      await backupPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await backupPage.locator(".notes-title").fill("保留新笔记");
      await backupPage.locator(".note-editor-root").click();
      await backupPage.keyboard.type("不应被覆盖");
      const dbNew = await waitDb(backupPage, (data) => data.notes.every((item) => item.id === mainId || item.conflict)
        && data.drafts.length === 1 && noteText(data.drafts[0]) === "不应被覆盖",
        "new note draft saved before restore");
      const newId = dbNew.drafts[0].id;
      assert(newId !== mainId, "new draft id should be fresh");
      await closeNote(backupPage);
      await waitNote(backupPage, newId, (rec) => rec.title === "保留新笔记" && noteText(rec) === "不应被覆盖",
        "new note committed before restore");

      await openSettingsImport(backupPage);
      await backupPage.setInputFiles("#file-input", {
        name: "pixweft-full-backup.zip",
        mimeType: "application/zip",
        buffer: zipBytes,
      });
      await waitToast(backupPage, "备份已恢复", 12000);
      db = await waitDb(backupPage, (data) => data.notes.some((item) => item.id === mainId)
        && !data.tombstones.some((item) => item.noteId === mainId), "full backup restored note and cleared tombstone", 12000);
      mainRec = db.notes.find((item) => item.id === mainId);
      assert(mainRec.title === "冲突中的另一版" && noteText(mainRec) === "冲突正文",
        "restored note should match backed-up content");
      const keptNew = db.notes.find((item) => item.id === newId);
      assert(keptNew && keptNew.title === "保留新笔记" && noteText(keptNew) === "不应被覆盖",
        "restore must never overwrite an existing note with the same/other id");
      await showNotesHome(backupPage);
      const cardsText = (await backupPage.locator("#notes-home-view").innerText()).replace(/\s+/g, " ");
      assert(cardsText.includes("冲突中的另一版") && cardsText.includes("保留新笔记"),
        "restored note and existing note should both show on notes home");

      // 5) Image note: full backup includes assets/, and restoring after purge
      //    brings both the note and its image bytes back.
      const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const TINY_PNG = Buffer.from(PNG_B64, "base64");
      await backupPage.locator("#projects-new").click();
      await backupPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await backupPage.locator(".notes-title").fill("图中笔记");
      await backupPage.locator(".note-editor-root").click();
      await backupPage.keyboard.type("图");
      await backupPage.waitForSelector(".notes-blocktools:not([hidden])");
      await backupPage.locator(".notes-tool-add").click();
      await backupPage.waitForSelector('.notes-block-menu:not([hidden]) [data-blockact="insert"][data-kind="image"]');
      const chooserPromise = backupPage.waitForEvent("filechooser");
      await backupPage.locator('.notes-block-menu [data-blockact="insert"][data-kind="image"]').click();
      const chooser = await chooserPromise;
      await chooser.setFiles({ name: "rig.png", mimeType: "image/png", buffer: TINY_PNG });
      await backupPage.waitForSelector('.notes-image-block[data-status="ok"] img.notes-image-img');
      const dbImg = await waitDb(backupPage, (data) => data.drafts.length === 1
        && docOf(data.drafts[0]).title === "图中笔记"
        && docOf(data.drafts[0]).refs.some((ref) => ref.kind === "asset"),
      "image note draft saved");
      const imgDraftDoc = docOf(dbImg.drafts[0]);
      const imgRef = imgDraftDoc.refs.find((ref) => ref.kind === "asset");
      const imgNoteId = dbImg.drafts[0].id;
      await closeNote(backupPage);
      await waitDb(backupPage, (data) => data.notes.some((item) => item.id === imgNoteId)
        && data.assets.some((asset) => asset.sha256 === imgRef.sha256), "image note committed with asset");

      await backupPage.evaluate(() => window.__openSettings("storage"));
      await backupPage.waitForSelector("#settings-dialog:not([hidden])");
      const [imgDownload] = await Promise.all([
        backupPage.waitForEvent("download"),
        backupPage.locator("#settings-backup").click(),
      ]);
      const imgZipBytes = readFileSync(await imgDownload.path());
      const imgEntries = readStoredZip(imgZipBytes);
      const imgManifest = JSON.parse(Buffer.from(imgEntries.find((entry) => entry.name === "backup.json").data).toString("utf8"));
      const assetEntryName = `assets/${imgRef.sha256}.png`;
      assert(Array.isArray(imgManifest.assets) && imgManifest.assets.some((asset) =>
        asset.sha256 === imgRef.sha256 && asset.mime === "image/png" && asset.file === assetEntryName
        && asset.bytes === TINY_PNG.length && asset.width === 1 && asset.height === 1),
      `backup asset manifest mismatch: ${JSON.stringify(imgManifest.assets)}`);
      assert(imgEntries.some((entry) => entry.name === assetEntryName), "backup asset entry missing");
      await closeSettings(backupPage);

      // Permanently delete the image note: tombstone written, orphan asset GC'd.
      await showNotesHome(backupPage);
      await clickNoteByTitle(backupPage, "图中笔记");
      await backupPage.locator(".notes-more").click();
      await backupPage.locator('.notes-more-item[data-action="delete"]').click();
      await backupPage.waitForSelector("#project-action-dialog:not([hidden])");
      await backupPage.locator("#project-action-ok").click();
      await waitToast(backupPage, "已移入回收站");
      await backupPage.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      await backupPage.locator("#libMore").click();
      await backupPage.locator('#notes-menu [data-notesact="toggle-trash"]').click();
      await backupPage.waitForSelector(".notes-card.is-trash");
      await backupPage.evaluate((id) => new Promise((resolve) => {
        const card = [...document.querySelectorAll(".notes-card.is-trash")].find((el) => el.dataset.noteId === id);
        if (card) card.querySelector(".notes-trash-purge").click();
        resolve();
      }), imgNoteId);
      await backupPage.waitForSelector("#project-action-dialog:not([hidden])");
      await backupPage.locator("#project-action-ok").click();
      await waitToast(backupPage, "已彻底删除笔记");
      await waitDb(backupPage, (data) => !data.notes.some((item) => item.id === imgNoteId)
        && data.tombstones.some((item) => item.noteId === imgNoteId)
        && !data.assets.some((asset) => asset.sha256 === imgRef.sha256), "image note purged and asset swept", 12000);
      await backupPage.locator(".notes-trash-back").click();
      await backupPage.waitForFunction(() => document.querySelector("#notes-home-view").classList.contains("is-active") || !document.querySelector(".notes-trash-head"));

      // Restore the backup: note + image asset both come back, image renders.
      await openSettingsImport(backupPage);
      await backupPage.setInputFiles("#file-input", {
        name: "pixweft-image-backup.zip",
        mimeType: "application/zip",
        buffer: imgZipBytes,
      });
      await waitToast(backupPage, "备份已恢复", 12000);
      await waitDb(backupPage, (data) => data.notes.some((item) => item.id === imgNoteId)
        && !data.tombstones.some((item) => item.noteId === imgNoteId)
        && data.assets.some((asset) => asset.sha256 === imgRef.sha256
          && asset.dataLength === TINY_PNG.length), "image backup restored note and asset", 12000);
      await showNotesHome(backupPage);
      await clickNoteByTitle(backupPage, "图中笔记");
      await backupPage.waitForSelector('.notes-image-block[data-status="ok"] img.notes-image-img');
      await backupPage.waitForFunction(() => {
        const img = document.querySelector(".notes-image-img");
        return Boolean(img && img.complete && img.naturalWidth === 1 && img.naturalHeight === 1);
      });
      await closeNote(backupPage);
    });
  } finally {
    await backupContext.close();
  }

  // --- App-level notes sync (fake Gitee backend via Playwright route) ---
  const syncBackend = createFakeGiteeStore();
  const syncRoute = "**/api/v5/repos/owner/repo/contents/**";
  const syncAContext = await makeContext(ctx);
  const syncAPage = await syncAContext.newPage();
  await attachPage(syncAPage, ctx, "sync-a");
  const syncBContext = await makeContext(ctx);
  const syncBPage = await syncBContext.newPage();
  await attachPage(syncBPage, ctx, "sync-b");
  await syncAPage.route(syncRoute, (route) => syncBackend.handle(route));
  await syncBPage.route(syncRoute, (route) => syncBackend.handle(route));
  let syncNoteId = "";
  try {
    await runStep("notes: app-level sync previews, uploads, imports on a second device and keeps conflict copies", async () => {
      await syncAPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(syncAPage);
      await goHome(syncAPage);
      await showNotesHome(syncAPage);
      await syncAPage.locator("#projects-new").click();
      await syncAPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await syncAPage.locator(".notes-title").fill("同步笔记");
      await syncAPage.locator(".note-editor-root").click();
      await syncAPage.keyboard.type("云端同步正文");
      const dbA = await waitDb(syncAPage, (data) => data.notes.length === 0 && data.drafts.length === 1
        && noteText(data.drafts[0]) === "云端同步正文", "sync A draft saved");
      const noteId = dbA.drafts[0].id;
      syncNoteId = noteId;
      await closeNote(syncAPage);
      await waitNote(syncAPage, noteId, (rec) => noteText(rec) === "云端同步正文", "sync A note committed");

      await configureFakeGiteeSync(syncAPage);
      const writesBefore = syncBackend.requests.filter((item) => item.method !== "GET" && item.method !== "OPTIONS").length;
      await syncAPage.locator("#sync-all").click();
      await syncAPage.waitForSelector("#sync-preview:not([hidden])", { timeout: 15000 });
      const previewText = await syncAPage.locator("#sync-preview-list").innerText();
      assert(previewText.includes("同步笔记"), `notes first sync preview missing note: ${previewText}`);
      const writesAtPreview = syncBackend.requests.filter((item) => item.method !== "GET" && item.method !== "OPTIONS").length;
      assert(writesAtPreview === writesBefore, "first notes sync uploaded before the preview was confirmed");
      await syncAPage.locator("#sync-preview-confirm").click();
      await syncAPage.waitForFunction(() => document.querySelector("#sync-preview").hidden, undefined, { timeout: 20000 });
      await waitForCondition(() => syncBackend.files.has(`notes/${noteId}.json`), "note uploaded to remote");
      await wait(80);
      await syncAPage.waitForFunction(() => !document.querySelector("#sync-all").disabled, undefined, { timeout: 30000 });
      await closeSettings(syncAPage);
      const remoteDoc = JSON.parse(syncBackend.files.get(`notes/${noteId}.json`).bytes.toString("utf8"));
      assert(remoteDoc.id === noteId && remoteDoc.title === "同步笔记"
        && blockPlain(remoteDoc.blocks[0]) === "云端同步正文", `remote note bytes mismatch: ${JSON.stringify(remoteDoc)}`);

      // Second device imports from the same fake remote.
      await syncBPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(syncBPage);
      await goHome(syncBPage);
      await showNotesHome(syncBPage);
      await configureFakeGiteeSync(syncBPage);
      await clickSyncAllAndConfirm(syncBPage, { expectPreview: true });
      const dbB = await waitDb(syncBPage, (data) => data.notes.some((item) => item.id === noteId && !item.conflict), "sync B note imported", 12000);
      const imported = dbB.notes.find((item) => item.id === noteId);
      assert(imported.title === "同步笔记" && noteText(imported) === "云端同步正文", "second device did not import remote note correctly");

      // Both devices edit the same note: A uploads its version, then B syncs into a conflict copy.
      await showNotesHome(syncAPage);
      await clickNoteByTitle(syncAPage, "同步笔记");
      await syncAPage.locator(".note-editor-root").click();
      await syncAPage.keyboard.type("A改");
      await waitNote(syncAPage, noteId, (rec) => noteText(rec) === "云端同步正文A改", "sync A edit saved");
      await closeNote(syncAPage);
      await syncAPage.evaluate(() => window.__openSettings("sync"));
      await syncAPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      await clickSyncAllAndConfirm(syncAPage);
      await waitForCondition(() => blockPlain(JSON.parse(syncBackend.files.get(`notes/${noteId}.json`).bytes.toString("utf8")).blocks[0]) === "云端同步正文A改",
        "device A uploaded its edit", 8000);

      await showNotesHome(syncBPage);
      await clickNoteByTitle(syncBPage, "同步笔记");
      await syncBPage.locator(".note-editor-root").click();
      await syncBPage.keyboard.type("B改");
      await waitNote(syncBPage, noteId, (rec) => noteText(rec) === "云端同步正文B改", "sync B edit saved");
      await closeNote(syncBPage);
      await syncBPage.evaluate(() => window.__openSettings("sync"));
      await syncBPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      await clickSyncAllAndConfirm(syncBPage);
      const conflicted = await waitDb(syncBPage, (data) => {
        const main = data.notes.find((item) => item.id === noteId && !item.conflict);
        const copy = data.notes.find((item) => item.conflict && item.conflictOf === noteId);
        return Boolean(main && copy && noteText(main) === "云端同步正文A改" && noteText(copy) === "云端同步正文B改");
      }, "sync B conflict copy kept and remote main applied", 12000);
      assert(conflicted.notes.some((item) => item.conflict && item.conflictOf === noteId), "conflict copy missing after sync");
      const conflictRemote = [...syncBackend.files.keys()].find((key) => key.startsWith(`notes/${noteId}-conflict-`) && key.endsWith(".json"));
      assert(Boolean(conflictRemote), "remote conflict copy was not uploaded");
    });

    await runStep("notes: app-level sync keeps future-version bytes read-only and tombstones never resurrect", async () => {
      const futureId = "00000000-0000-4000-8000-0000000000f2";
      const futureRaw = `{"zebra":1,"schemaVersion":3,"format":"pixweft-note","id":"${futureId}","title":"未来笔记","revision":1,"createdAt":50,"updatedAt":100,"blocks":[],"refs":[]}`;
      syncBackend.files.set(`notes/${futureId}.json`, {
        bytes: Buffer.from(futureRaw, "utf8"), sha: "future-sha-1",
      });
      await syncBPage.evaluate(() => window.__openSettings("sync"));
      await syncBPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      const futureWrites = () => syncBackend.requests.filter((item) => item.path === `notes/${futureId}.json` && item.method !== "GET" && item.method !== "OPTIONS").length;
      const writesBefore = futureWrites();
      await clickSyncAllAndConfirm(syncBPage);
      const futureDb = await waitDb(syncBPage, (data) => data.notes.some((item) => item.id === futureId), "future remote note imported as read-only", 12000);
      const storedFuture = futureDb.notes.find((item) => item.id === futureId);
      assert(storedFuture.doc === futureRaw, `future note bytes were rewritten: ${storedFuture.doc}`);
      assert(futureWrites() === writesBefore, "future note was uploaded back on first sync");
      await syncBPage.evaluate(() => window.__openSettings("sync"));
      await syncBPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      await clickSyncAllAndConfirm(syncBPage);
      assert(futureWrites() === writesBefore, "future note was rewritten/uploaded on second sync");

      // A note created on A, imported on B, deleted on B: remote file stays and no resurrection.
      await showNotesHome(syncAPage);
      await syncAPage.locator("#projects-new").click();
      await syncAPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await syncAPage.locator(".notes-title").fill("墓碑笔记");
      await syncAPage.locator(".note-editor-root").click();
      await syncAPage.keyboard.type("之后删除");
      const beforeA = await waitDb(syncAPage, (data) => data.notes.filter((item) => !item.conflict && item.id !== syncNoteId).length === 0
        && data.drafts.length === 1 && noteText(data.drafts[0]) === "之后删除", "tombstone draft saved on A");
      const tombId = beforeA.drafts[0].id;
      await closeNote(syncAPage);
      await waitNote(syncAPage, tombId, (rec) => noteText(rec) === "之后删除", "tombstone note committed on A");
      await syncAPage.evaluate(() => window.__openSettings("sync"));
      await syncAPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      await clickSyncAllAndConfirm(syncAPage);
      await waitForCondition(() => syncBackend.files.has(`notes/${tombId}.json`), "tombstone note uploaded");
      await syncBPage.evaluate(() => window.__openSettings("sync"));
      await syncBPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      await clickSyncAllAndConfirm(syncBPage);
      await waitDb(syncBPage, (data) => data.notes.some((item) => item.id === tombId && !item.conflict), "tombstone note imported on B", 12000);
      await showNotesHome(syncBPage);
      await clickNoteByTitle(syncBPage, "墓碑笔记");
      await syncBPage.locator(".notes-more").click();
      await syncBPage.locator('.notes-more-item[data-action="delete"]').click();
      await syncBPage.waitForSelector("#project-action-dialog:not([hidden])");
      await syncBPage.locator("#project-action-ok").click();
      await waitToast(syncBPage, "已移入回收站");
      await syncBPage.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      await syncBPage.locator("#libMore").click();
      await syncBPage.locator('#notes-menu [data-notesact="toggle-trash"]').click();
      await syncBPage.waitForSelector(".notes-card.is-trash");
      await syncBPage.locator(".notes-card.is-trash .notes-trash-purge").click();
      await syncBPage.waitForSelector("#project-action-dialog:not([hidden])");
      await syncBPage.locator("#project-action-ok").click();
      await waitToast(syncBPage, "已彻底删除笔记");
      await waitDb(syncBPage, (data) => !data.notes.some((item) => item.id === tombId)
        && data.tombstones.some((item) => item.noteId === tombId), "tombstone written on B after purging trash");
      await syncBPage.evaluate(() => window.__openSettings("sync"));
      await syncBPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      const deletesBefore = syncBackend.requests.filter((item) => item.method === "DELETE").length;
      await clickSyncAllAndConfirm(syncBPage);
      assert(syncBackend.files.has(`notes/${tombId}.json`), "tombstoned note remote file was deleted");
      assert(syncBackend.requests.filter((item) => item.method === "DELETE").length === deletesBefore, "sync tried to DELETE a tombstoned note");
      const afterSync = await dbAll(syncBPage);
      assert(!afterSync.notes.some((item) => item.id === tombId), "tombstoned note was resurrected by sync");

      // Remote update on A after B tombstoned the note -> B sees a newer
      // restorable candidate and can explicitly restore it.
      await closeSettings(syncBPage);
      await showNotesHome(syncAPage);
      await clickNoteByTitle(syncAPage, "墓碑笔记");
      await syncAPage.locator(".note-editor-root").click();
      await syncAPage.keyboard.type("A改");
      await waitNote(syncAPage, tombId, (rec) => noteText(rec) === "之后删除A改", "tombstone note edited on A");
      await closeNote(syncAPage);
      await syncAPage.evaluate(() => window.__openSettings("sync"));
      await syncAPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      await clickSyncAllAndConfirm(syncAPage);
      await waitForCondition(() => blockPlain(JSON.parse(
        syncBackend.files.get(`notes/${tombId}.json`).bytes.toString("utf8")).blocks[0]) === "之后删除A改",
      "tombstoned note remote update uploaded", 8000);

      await showNotesHome(syncBPage);
      if ((await syncBPage.locator(".notes-trash-head").count()) > 0) {
        await syncBPage.locator(".notes-trash-back").click();
        await syncBPage.waitForFunction(() => !document.querySelector(".notes-trash-head"));
      }
      await syncBPage.locator("#libMore").click();
      await syncBPage.locator('#notes-menu [data-notesact="toggle-trash"]').click();
      await syncBPage.waitForSelector(".notes-restorable-item", { timeout: 12000 });
      const restorableText = await syncBPage.locator(".notes-restorable").innerText();
      assert(restorableText.includes(tombId.slice(0, 8)) && restorableText.includes("远端有更新"),
        `tombstone recovery entry should show remote update: ${restorableText}`);
      await syncBPage.locator(".notes-restorable-restore").click();
      await syncBPage.waitForSelector("#project-action-dialog:not([hidden])");
      await syncBPage.locator("#project-action-ok").click();
      await waitToast(syncBPage, "已从云端恢复笔记", 12000);
      const restoredDb = await waitDb(syncBPage, (data) => data.notes.some((item) => item.id === tombId
        && noteText(item) === "之后删除A改")
        && !data.tombstones.some((item) => item.noteId === tombId), "tombstoned note restored from cloud", 12000);
      assert(restoredDb.notes.some((item) => item.id === tombId), "restored note missing");
      await syncBPage.locator(".notes-trash-back").click();
      await closeSettings(syncAPage);

      // Image assets travel with notes: A inserts an image, B imports note + asset.
      const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const TINY_PNG = Buffer.from(PNG_B64, "base64");
      await showNotesHome(syncAPage);
      await syncAPage.locator("#projects-new").click();
      await syncAPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root p");
      await syncAPage.locator(".notes-title").fill("图片同步");
      await syncAPage.locator(".note-editor-root").click();
      await syncAPage.keyboard.type("图");
      await syncAPage.waitForSelector(".notes-blocktools:not([hidden])");
      await syncAPage.locator(".notes-tool-add").click();
      await syncAPage.waitForSelector('.notes-block-menu:not([hidden]) [data-blockact="insert"][data-kind="image"]');
      const syncChooserPromise = syncAPage.waitForEvent("filechooser");
      await syncAPage.locator('.notes-block-menu [data-blockact="insert"][data-kind="image"]').click();
      const syncChooser = await syncChooserPromise;
      await syncChooser.setFiles({ name: "sync.png", mimeType: "image/png", buffer: TINY_PNG });
      await syncAPage.waitForSelector('.notes-image-block[data-status="ok"] img.notes-image-img');
      const syncImgDb = await waitDb(syncAPage, (data) => data.drafts.length === 1
        && docOf(data.drafts[0]).title === "图片同步"
        && docOf(data.drafts[0]).refs.some((ref) => ref.kind === "asset"), "sync image draft saved");
      const syncImgDoc = docOf(syncImgDb.drafts[0]);
      const syncImgRef = syncImgDoc.refs.find((ref) => ref.kind === "asset");
      const syncImgNoteId = syncImgDb.drafts[0].id;
      await closeNote(syncAPage);
      await waitNote(syncAPage, syncImgNoteId, (rec) => docOf(rec).title === "图片同步", "sync image note committed");
      await syncAPage.evaluate(() => window.__openSettings("sync"));
      await syncAPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      await clickSyncAllAndConfirm(syncAPage);
      await waitForCondition(() => syncBackend.files.has(`notes/${syncImgNoteId}.json`)
        && syncBackend.files.has(`notes/assets/${syncImgRef.sha256}.png`), "note and image asset uploaded", 12000);
      const remoteAsset = syncBackend.files.get(`notes/assets/${syncImgRef.sha256}.png`);
      assert(remoteAsset && remoteAsset.bytes.equals(TINY_PNG), "remote asset bytes mismatch");

      await closeSettings(syncAPage);
      await syncBPage.evaluate(() => window.__openSettings("sync"));
      await syncBPage.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
      await clickSyncAllAndConfirm(syncBPage);
      const bImgDb = await waitDb(syncBPage, (data) => data.notes.some((item) => item.id === syncImgNoteId)
        && data.assets.some((asset) => asset.sha256 === syncImgRef.sha256
          && asset.dataLength === TINY_PNG.length), "image note and asset imported on B", 12000);
      assert(bImgDb.notes.some((item) => item.id === syncImgNoteId
        && docOf(item).refs.some((ref) => ref.kind === "asset" && ref.sha256 === syncImgRef.sha256)),
      "imported note should keep its asset ref");
    });

    await runStep("notes: not-here snapshot pulls a single remote project and opens it", async () => {
      const sourceContext = await makeContext(ctx);
      const sourcePage = await sourceContext.newPage();
      await attachPage(sourcePage, ctx, "sync-source");
      let source;
      try {
        await sourcePage.goto(`${ctx.base}/?debug=1`);
        await waitSession(sourcePage);
        await newCanvas(sourcePage, 32, 32, "远端工程");
        await drawStroke(sourcePage);
        await saveNow(sourcePage);
        source = await sourcePage.evaluate(() => {
          const session = window.__pt.session();
          return {
            projectId: session.project_id(),
            bytes: Array.from(session.to_bytes()),
            frameId: JSON.parse(session.frames_json())[0].id,
          };
        });
      } finally {
        await sourceContext.close();
      }
      syncBackend.files.set(`projects/${source.projectId}.pxproj`, {
        bytes: Buffer.from(source.bytes), sha: "project-sha-1",
      });
      const pullNoteId = "00000000-0000-4000-8000-0000000000c3";
      const pullRefId = "00000000-0000-4000-8000-0000000000c4";
      const pullBlockId = "00000000-0000-4000-8000-0000000000c5";
      const now = Date.now();
      const pullRef = {
        id: pullRefId, kind: "snapshot", projectId: source.projectId, frameId: source.frameId,
        layerId: null, frameIndex: 0, canvasW: 32, canvasH: 32, labelSnapshot: "远端工程",
      };
      const pullDoc = {
        format: "pixweft-note", schemaVersion: 1, id: pullNoteId, title: "远端快照笔记", revision: 1,
        createdAt: now, updatedAt: now,
        blocks: [{ id: pullBlockId, type: "snapshot", ref: pullRefId }],
        refs: [pullRef],
      };
      await seedRecords(syncBPage, { notes: [{
        id: pullNoteId, title: "远端快照笔记", excerpt: "", fallbackTitle: "",
        createdAt: now, updatedAt: now, refs: [pullRef], doc: JSON.stringify(pullDoc),
      }] });
      await syncBPage.reload();
      await waitSession(syncBPage);
      await goHome(syncBPage);
      await showNotesHome(syncBPage);
      await clickNoteByTitle(syncBPage, "远端快照笔记");
      await syncBPage.waitForSelector(`.notes-ref-card[data-ref-id="${pullRefId}"]`);
      await syncBPage.waitForFunction((refId) => {
        const card = document.querySelector(`.notes-ref-card[data-ref-id="${refId}"]`);
        return card && card.dataset.status === "not-here";
      }, pullRefId, { timeout: 10000 });
      await syncBPage.locator(`.notes-ref-card[data-ref-id="${pullRefId}"]`).click();
      await syncBPage.waitForSelector("#noteReturnChip:not([hidden])", { timeout: 15000 });
      await syncBPage.waitForFunction(() => document.querySelector("#notesLayer").hidden);
      const pulledDb = await dbAll(syncBPage);
      const pulledProject = pulledDb.projects.find((item) => item.id === source.projectId);
      assert(Boolean(pulledProject), "single-project pull did not import the remote project into the library");
      assert(syncBackend.requests.some((item) => item.method === "GET" && item.path === `projects/${source.projectId}.pxproj`),
        "single-project pull did not read the remote .pxproj file");
    });
  } finally {
    await syncAContext.close();
    await syncBContext.close();
  }

  // --- Right-panel notes tab, project lookup and new-note entries ---
  const entryContext = await makeContext(ctx);
  const entryPage = await entryContext.newPage();
  await attachPage(entryPage, ctx, "entry");
  try {
    await runStep("notes: right-panel notes tab, project info lookup and project/frame/layer new-note entries", async () => {
      await entryPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(entryPage);
      await newCanvas(entryPage, 32, 32, "页签工程");
      await drawStroke(entryPage);
      await saveNow(entryPage);
      const projectId = await entryPage.evaluate(() => window.__pt.session().project_id());
      assert(typeof projectId === "string" && projectId.length > 0, "project id missing");

      const closeHomeIfOpen = async () => {
        if (!(await entryPage.locator("#projects-dialog").evaluate((el) => el.hidden))) {
          await entryPage.keyboard.press("Escape");
          await entryPage.waitForFunction(() => document.querySelector("#projects-dialog").hidden, undefined, { timeout: 8000 });
        }
      };

      // Panel tab is registered, visible by default and shows the filtered view.
      assert(await entryPage.locator("#panel-tab-notes").isVisible(), "notes panel tab should be visible by default");
      assert((await entryPage.locator("#panel-tab-notes").getAttribute("aria-label")) === "笔记", "notes tab aria label mismatch");
      await entryPage.locator("#panel-tab-notes").click();
      await entryPage.waitForSelector("#panel-notes:not([hidden])");
      await entryPage.waitForFunction(() => document.querySelector("#panel-notes .notes-panel-sub")?.textContent === "引用了「页签工程」· 0 篇");
      assert((await entryPage.locator("#panel-notes .notes-panel-empty").innerText()).includes("还没有笔记引用「页签工程」"),
        "empty notes panel copy mismatch");
      assert((await entryPage.locator(".notes-panel-first").innerText()).trim() === "新建第一篇笔记",
        "empty notes panel should offer the first referencing note entry");

      // Project/frame entry: new draft with project-name title snapshot and a frame snapshot block.
      await entryPage.locator(".notes-panel-first").click();
      await entryPage.waitForSelector("#notesLayer:not([hidden]) .notes-ref-card");
      assert((await entryPage.locator(".notes-title").inputValue()) === "页签工程",
        "project entry should pre-fill the project name snapshot as title");
      await entryPage.waitForFunction(() => document.querySelector(".notes-ref-card")?.dataset.status === "ok", undefined, { timeout: 8000 });
      assert((await entryPage.locator(".notes-ref-card").getAttribute("aria-label")) === "页签工程 · 第 1 帧 · 可用",
        "project entry snapshot card aria mismatch");
      const frameId = await entryPage.evaluate(() => JSON.parse(window.__pt.session().frames_json())[0].id);

      // Closing the snapshot-only draft commits it (atomic block is effective content).
      await closeNote(entryPage);
      await closeHomeIfOpen();
      let data = await waitDb(entryPage, (d) => d.notes.length === 1 && d.drafts.length === 0, "snapshot draft committed");
      const firstDoc = docOf(data.notes[0]);
      assert(firstDoc.title === "页签工程" && firstDoc.schemaVersion === 2, "committed referencing note shape mismatch");
      assert(firstDoc.blocks.length === 2 && firstDoc.blocks[0].type === "snapshot"
        && firstDoc.blocks[0].ref === firstDoc.refs[0].id, "committed note should seed a snapshot block first");
      assert(firstDoc.refs.length === 1 && firstDoc.refs[0].kind === "snapshot"
        && firstDoc.refs[0].projectId === projectId && firstDoc.refs[0].layerId === null
        && firstDoc.refs[0].frameId === frameId, `committed snapshot ref mismatch: ${JSON.stringify(firstDoc.refs)}`);

      // Panel list shows the referencing note, opens it, and the header link opens the filtered library.
      await entryPage.waitForFunction(() => document.querySelector("#panel-notes .notes-panel-sub")?.textContent === "引用了「页签工程」· 1 篇");
      const panelItems = entryPage.locator("#panel-notes .notes-panel-item");
      assert((await panelItems.count()) === 1, "panel should list exactly one referencing note");
      assert((await panelItems.first().locator(".notes-panel-item-title").innerText()).trim() === "页签工程",
        "panel item title mismatch");
      await panelItems.first().click();
      await entryPage.waitForSelector("#notesLayer:not([hidden]) .note-editor-root");
      await closeNote(entryPage);
      await closeHomeIfOpen();
      await entryPage.locator("#panel-notes .notes-panel-link").click();
      await entryPage.waitForSelector("#notes-home-view:not([hidden])");
      await entryPage.waitForFunction((pid) => {
        const chip = document.querySelector(".notes-filter-chip.is-on");
        return Boolean(chip && chip.dataset.projectId === pid);
      }, projectId);
      assert((await entryPage.locator("#notes-home-view .notes-card").count()) === 1,
        "all-notes link should land on the project-filtered library");

      // Reload returns to the saved project in the editor.
      await entryPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(entryPage);
      assert(await entryPage.evaluate(() => window.__pt.session().project_id()) === projectId,
        "debug reload should reopen the saved project");

      // Project info reverse lookup row derives the count from listNotes refs.
      await entryPage.locator("#btn-more").click();
      await entryPage.locator("#btn-project-info").click();
      await entryPage.waitForSelector("#project-info-dialog:not([hidden])");
      await entryPage.waitForFunction((pid) => document.querySelector("#project-info-notes")?.dataset.projectId === pid, projectId);
      assert((await entryPage.locator("#project-info-notes").textContent()).trim() === "被 1 篇笔记引用 ›",
        "project info notes row should show the referencing count");
      await entryPage.locator("#project-info-notes").click();
      await entryPage.waitForFunction(() => document.querySelector("#project-info-dialog").hidden);
      await entryPage.waitForSelector("#notes-home-view:not([hidden])");
      await entryPage.waitForFunction((pid) => {
        const chip = document.querySelector(".notes-filter-chip.is-on");
        return Boolean(chip && chip.dataset.projectId === pid);
      }, projectId);
      await entryPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(entryPage);

      // Header new-note button creates another referencing draft from the current project/frame.
      await entryPage.locator("#panel-tab-notes").click();
      await entryPage.waitForSelector("#panel-notes .notes-panel-new");
      await entryPage.locator(".notes-panel-new").click();
      await entryPage.waitForSelector("#notesLayer:not([hidden]) .notes-ref-card");
      assert((await entryPage.locator(".notes-title").inputValue()) === "页签工程", "panel new button title mismatch");
      await entryPage.locator(".note-editor-root p").first().click();
      await entryPage.keyboard.type("从工程按钮");
      await entryPage.waitForFunction(() => document.querySelector(".notes-save-status")?.dataset.state === "saved");
      await closeNote(entryPage);
      await closeHomeIfOpen();
      data = await waitDb(entryPage, (d) => d.notes.length === 2 && d.drafts.length === 0
        && noteText(d.notes.find((rec) => noteText(rec) === "从工程按钮")) === "从工程按钮", "panel new button note committed");

      // Layer entry: layer menu seeds a layer snapshot ref.
      await entryPage.locator("#panel-tab-layers").click();
      await entryPage.locator(".layer-row .more").first().click();
      const layerNoteBtn = entryPage.locator(".layer-menu button").filter({ hasText: "从此图层新建笔记" });
      assert(await layerNoteBtn.isVisible(), "layer menu should offer new note from this layer");
      await layerNoteBtn.click();
      await entryPage.waitForSelector("#notesLayer:not([hidden]) .notes-ref-card");
      assert((await entryPage.locator(".notes-title").inputValue()) === "页签工程", "layer entry title mismatch");
      await closeNote(entryPage);
      await closeHomeIfOpen();
      data = await waitDb(entryPage, (d) => d.notes.length === 3 && d.drafts.length === 0
        && d.notes.some((rec) => docOf(rec).refs.some((ref) => ref.projectId === projectId && ref.layerId !== null)), "layer referencing note committed");
      const layerNote = data.notes.find((rec) => docOf(rec).refs.some((ref) => ref.layerId !== null));
      const layerRef = docOf(layerNote).refs[0];
      assert(docOf(layerNote).title === "页签工程" && layerRef.kind === "snapshot" && layerRef.projectId === projectId,
        "layer snapshot ref fields mismatch");

      // Frame entry: timeline more menu seeds a frame snapshot ref (layerId null).
      await entryPage.evaluate(() => window.__setTimelineOpen(true));
      await entryPage.waitForSelector("#timeline.open");
      await entryPage.locator("#timeline-more-btn").click();
      await entryPage.waitForSelector("#timeline-more:not([hidden])");
      await entryPage.locator('#timeline-more [data-tl-action="new-note"]').click();
      await entryPage.waitForSelector("#notesLayer:not([hidden]) .notes-ref-card");
      assert((await entryPage.locator(".notes-title").inputValue()) === "页签工程", "frame entry title mismatch");
      await closeNote(entryPage);
      await closeHomeIfOpen();
      data = await waitDb(entryPage, (d) => d.notes.length === 4 && d.drafts.length === 0
        && d.notes.filter((rec) => docOf(rec).refs.some((ref) => ref.projectId === projectId && ref.layerId === null)).length >= 2, "frame referencing note committed");
      const frameNote = data.notes.find((rec) => docOf(rec).refs.some((ref) => ref.layerId === null && ref.frameId === frameId));
      assert(Boolean(frameNote) && docOf(frameNote).title === "页签工程", "frame snapshot ref missing");

      // More menu notes switch and the n:note library command.
      await entryPage.locator("#btn-more").click();
      await entryPage.locator("#btn-notes-toggle").click();
      await entryPage.waitForSelector("#panel-notes:not([hidden])");
      assert((await entryPage.locator("#panels").getAttribute("data-active-tab")) === "notes",
        "more menu notes switch should select the notes tab");
      await entryPage.waitForFunction(() => document.querySelector("#panel-notes .notes-panel-sub")?.textContent === "引用了「页签工程」· 4 篇");
      await entryPage.keyboard.press("Control+Shift+P");
      await entryPage.waitForSelector("#command-palette:not([hidden])");
      await entryPage.locator("#command-input").fill("笔记库");
      await wait(120);
      await entryPage.keyboard.press("Enter");
      await entryPage.waitForSelector("#notes-home-view:not([hidden])", { timeout: 10000 });
      await entryPage.waitForFunction(() => document.querySelectorAll("#notes-home-view .notes-card").length === 4);
    });
  } finally {
    await entryContext.close();
  }

  // --- Performance budgets ---
  const perfContext = await makeContext(ctx);
  const perfPage = await perfContext.newPage();
  await attachPage(perfPage, ctx, "perf");
  try {
    await runStep("notes: performance budgets for 500 notes and 500-block normalize", async () => {
      await perfPage.goto(`${ctx.base}/?debug=1`);
      await waitSession(perfPage);
      await goHome(perfPage);
      const now = Date.now();
      await perfPage.evaluate(async (now) => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool");
          req.onerror = () => reject(req.error);
          req.onsuccess = () => resolve(req.result);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction("notes", "readwrite");
          const store = tx.objectStore("notes");
          for (let i = 0; i < 500; i += 1) {
            const id = crypto.randomUUID();
            const title = `批量笔记 ${String(i).padStart(3, "0")}`;
            const doc = {
              format: "pixweft-note", schemaVersion: 1, id, title, revision: 1,
              createdAt: now, updatedAt: now + i,
              blocks: [{ id: crypto.randomUUID(), type: "text", text: `正文内容 ${i}` }], refs: [],
            };
            store.put({ id, title, excerpt: `正文内容 ${i}`, fallbackTitle: `正文内容 ${i}`,
              createdAt: now, updatedAt: now + i, refs: [], doc: JSON.stringify(doc) });
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      }, now);

      const listTimes = await perfPage.evaluate(async () => {
        const mod = await import("/storage.js");
        await mod.listNotes();
        const times = [];
        for (let i = 0; i < 5; i += 1) {
          const started = performance.now();
          const rows = await mod.listNotes();
          times.push(performance.now() - started);
          if (rows.length !== 500) throw new Error(`listNotes count ${rows.length}`);
        }
        return times;
      });
      const sortedList = [...listTimes].sort((a, b) => a - b);
      const listMedian = sortedList[2];
      assert(listMedian < 100, `listNotes(500) median ${listMedian.toFixed(1)}ms exceeds 100ms`);

      const uiPaint = await perfPage.evaluate(() => new Promise((resolve) => {
        const button = document.querySelector("#libSegNotes");
        const started = performance.now();
        button.click();
        const check = () => {
          if (document.querySelectorAll(".notes-card").length === 500) resolve(performance.now() - started);
          else if (performance.now() - started > 5000) resolve(-1);
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }));
      assert(uiPaint > 0 && uiPaint < 150, `500-note first paint ${uiPaint.toFixed(1)}ms exceeds 150ms`);

      const norm = await perfPage.evaluate(async () => {
        const wasm = await import("/pkg/pixel_wasm.js");
        await wasm.default();
        const blocks = Array.from({ length: 500 }, (_, index) => ({
          id: crypto.randomUUID(), type: "text", text: `块${index}` + "字".repeat(120),
        }));
        const doc = {
          format: "pixweft-note", schemaVersion: 1, id: crypto.randomUUID(), title: "norm", revision: 1,
          createdAt: 1, updatedAt: 1, blocks, refs: [],
        };
        const json = JSON.stringify(doc);
        const out = wasm.note_normalize_json(json);
        const times = [];
        for (let i = 0; i < 20; i += 1) {
          const started = performance.now();
          wasm.note_normalize_json(json);
          times.push(performance.now() - started);
        }
        times.sort((a, b) => a - b);
        return { bytes: new TextEncoder().encode(json).length, median: times[10], outBytes: new TextEncoder().encode(out).length };
      });
      assert(norm.bytes <= 256 * 1024 && norm.outBytes <= 256 * 1024,
        `normalize fixture should stay within 256KiB (${norm.bytes} -> ${norm.outBytes})`);
      assert(norm.median < 50, `note_normalize_json 500 blocks median ${norm.median.toFixed(1)}ms exceeds 50ms`);
    });
  } finally {
    await perfContext.close();
  }
}