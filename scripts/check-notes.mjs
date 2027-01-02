#!/usr/bin/env node
// Static architecture gate for the notes module (phase 4).
//
// The notes feature is deliberately decoupled from the host shell: one public
// facade, injected ports, and four internal layers with a one-way dependency
// direction. These rules are cheap to check statically and easy to erode
// silently otherwise, so they live in `npm run check` next to check-web.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const WEB = path.join(ROOT, "src/web");
const NOTES = path.join(WEB, "notes");
const VENDOR = "vendor/lexical.mjs";
const FACADE = "notes/index.js";

const errors = [];
const fail = (message) => errors.push(message);
const read = (abs) => readFileSync(abs, "utf8");
const relToWeb = (abs) => path.relative(WEB, abs).split(path.sep).join("/");

// ---------- layer map ----------
// Facade is the assembly root. Application services are pure logic (no DOM,
// no editor). Interaction owns DOM/UI and receives the editor factory via DI.
// Editor is the only layer allowed to touch Lexical.
const APP_SERVICE = new Set(["note-store.js", "snapshot.js", "asset-store.js", "note-index.js", "markdown.js", "note-diff.js"]);
const INTERACTION = new Set(["note-page.js", "note-format-bar.js", "notes-home.js", "notes-ui.js", "note-panel.js"]);
const EDITOR = new Set(["note-editor.js"]);
const FACADE_FILE = "index.js";

function layerOf(relFromNotes) {
  const name = relFromNotes.split("/").pop();
  if (relFromNotes === FACADE_FILE) return "facade";
  if (EDITOR.has(name) || relFromNotes.startsWith("editor/")) return "editor";
  if (APP_SERVICE.has(name)) return "app";
  if (INTERACTION.has(name)) return "interaction";
  return "unknown";
}

// ---------- helpers ----------
function walk(dir, exts, skipDirs = new Set(["pkg", "node_modules"])) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (skipDirs.has(name)) continue;
      out.push(...walk(full, exts, skipDirs));
    } else if ([...exts].some((ext) => name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

// Strip JS comments while keeping strings/template literals intact. Notes code
// uses no regex literals containing comment-like sequences, so a small scanner
// is enough and avoids regex soup.
function stripJsComments(source) {
  let out = "";
  let i = 0;
  let state = "code";
  let quote = "";
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        state = "string";
        quote = ch;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += ch;
      } else {
        out += " ";
      }
      i += 1;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        i += 2;
      } else {
        out += ch === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    // string
    out += ch;
    if (ch === "\\") {
      out += source[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (ch === quote) state = "code";
    i += 1;
  }
  return out;
}

function collectImports(code) {
  const imports = [];
  const add = (spec, dynamic) => imports.push({ spec, dynamic });
  for (const m of code.matchAll(/\b(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    add(m[1], false);
  }
  for (const m of code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    add(m[1], true);
  }
  // Deduplicate exact (spec, dynamic) pairs that both regexes may match.
  const seen = new Set();
  return imports.filter((item) => {
    const key = `${item.dynamic ? "d" : "s"}:${item.spec}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function resolveSpec(fromAbs, spec) {
  if (!spec.startsWith(".")) return null;
  const abs = path.resolve(path.dirname(fromAbs), spec);
  return relToWeb(abs);
}

// ---------- collect files ----------
const noteFiles = walk(NOTES, new Set([".js", ".css"])).map(relToWeb).sort();
const allWebJs = walk(WEB, new Set([".js", ".mjs"]))
  .filter((abs) => !relToWeb(abs).startsWith("vendor/"))
  .map(relToWeb)
  .sort();

if (!noteFiles.includes(FACADE)) fail(`missing public facade ${FACADE}`);
for (const file of noteFiles.filter((f) => f.endsWith(".js"))) {
  const layer = layerOf(file.slice("notes/".length));
  if (layer === "unknown") fail(`${file}: unclassified notes module — add it to a layer in check-notes.mjs`);
}

// ---------- notes module imports ----------
for (const file of noteFiles.filter((f) => f.endsWith(".js"))) {
  const abs = path.join(WEB, file);
  const relFromNotes = file.slice("notes/".length);
  const layer = layerOf(relFromNotes);
  const raw = read(abs);
  const code = stripJsComments(raw);
  const imports = collectImports(code);

  for (const { spec, dynamic } of imports) {
    if (!spec.startsWith(".")) {
      fail(`${file}: bare import "${spec}" is not allowed in notes (no external deps)`);
      continue;
    }
    const target = resolveSpec(abs, spec);
    if (!target) {
      fail(`${file}: unresolved import "${spec}"`);
      continue;
    }
    const insideNotes = target.startsWith("notes/");
    const isVendor = target === VENDOR;
    const targetFromNotes = insideNotes ? target.slice("notes/".length) : null;
    const targetLayer = insideNotes ? layerOf(targetFromNotes) : null;

    if (!insideNotes && !isVendor) {
      fail(`${file}: imports host/outside file "${spec}" (notes may only import notes/** and vendor/lexical.mjs)`);
      continue;
    }
    if (isVendor) {
      if (layer !== "editor") {
        fail(`${file}: vendor/lexical.mjs may only be imported by the editor layer`);
      }
      continue;
    }
    if (targetLayer === "facade") {
      fail(`${file}: must not import the public facade ${target}`);
    }
    if (layer === "facade") {
      if (targetLayer === "editor" && !dynamic) {
        fail(`${file}: editor implementation must be dynamically imported, not statically imported (${spec})`);
      }
      if (targetLayer === "unknown") fail(`${file}: imports unclassified module ${spec}`);
    } else if (layer === "app") {
      if (targetLayer !== "app") {
        fail(`${file}: application-service layer must not import ${targetLayer} module ${target}`);
      }
    } else if (layer === "interaction") {
      if (targetLayer === "editor" || isVendor) {
        fail(`${file}: interaction layer must not import editor/vendor (${spec})`);
      }
      if (targetLayer !== "app" && targetLayer !== "interaction") {
        fail(`${file}: interaction layer may only import app-service/interaction modules (${spec})`);
      }
      if (dynamic) {
        fail(`${file}: interaction layer must not dynamically import modules directly (${spec})`);
      }
    } else if (layer === "editor") {
      if (targetLayer !== "editor" && targetLayer !== "app" && !isVendor) {
        fail(`${file}: editor layer may only import editor/app modules and vendor/lexical.mjs (${spec})`);
      }
    } else if (layer === "unknown") {
      fail(`${file}: imports ${target}`);
    }
  }
}

// ---------- facade must load the editor dynamically ----------
{
  const facadeAbs = path.join(WEB, FACADE);
  if (existsSync(facadeAbs)) {
    const code = stripJsComments(read(facadeAbs));
    const imports = collectImports(code);
    const hasDynamicEditor = imports.some(({ spec, dynamic }) => dynamic && resolveSpec(facadeAbs, spec)?.startsWith("notes/note-editor") === true);
    if (!hasDynamicEditor) {
      fail(`${FACADE}: must dynamically import ./note-editor.js (lazy vendor)`);
    }
  }
}

// ---------- app services must stay DOM-free ----------
for (const file of noteFiles.filter((f) => f.endsWith(".js") && layerOf(f.slice("notes/".length)) === "app")) {
  const code = stripJsComments(read(path.join(WEB, file)));
  if (/\bdocument\b/.test(code) || /\bwindow\b/.test(code)) {
    fail(`${file}: application-service layer must stay DOM-free (no document/window)`);
  }
  if (/\blocalStorage\b|\bsessionStorage\b/.test(code)) {
    fail(`${file}: application-service layer must not touch web storage directly`);
  }
}

// ---------- notes must not do dangerous HTML writes or touch host globals ----------
const WINDOW_ALLOW = new Set([
  "addEventListener",
  "removeEventListener",
  "innerWidth",
  "innerHeight",
  "matchMedia",
  "visualViewport",
]);
for (const file of noteFiles.filter((f) => f.endsWith(".js"))) {
  const raw = read(path.join(WEB, file));
  const code = stripJsComments(raw);
  if (/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(code) || /\bdocument\.write\b/.test(code)) {
    fail(`${file}: HTML string writes are forbidden in notes (use textContent / createElement)`);
  }
  if (/\b(?:eval|Function)\s*\(/.test(code)) {
    fail(`${file}: dynamic code evaluation is forbidden in notes`);
  }
  if (/\bglobalThis\b/.test(code) || /\bwindow\.__pt\b/.test(code) || /\bwindow\.state\b/.test(code)) {
    fail(`${file}: notes must not read/write host globals (state / __pt / globalThis)`);
  }
  if (/\bwindow\.[A-Za-z_$][\w$]*\s*=(?!=)/.test(code)) {
    fail(`${file}: notes must not assign properties on window`);
  }
  for (const m of code.matchAll(/\bwindow\.([A-Za-z_$][\w$]*)/g)) {
    if (!WINDOW_ALLOW.has(m[1])) {
      fail(`${file}: window.${m[1]} is outside the allowed browser-API allowlist`);
    }
  }
  const LOCAL_UI_MEMORY = new Set(["notes/notes-home.js", "notes/note-format-bar.js"]);
  if (/\blocalStorage\b|\bsessionStorage\b/.test(code) && !LOCAL_UI_MEMORY.has(file)) {
    fail(`${file}: only notes-home.js / note-format-bar.js may use localStorage for local-only UI memory`);
  }
}

// ---------- host files may only import the notes facade ----------
for (const file of allWebJs) {
  if (file.startsWith("notes/")) continue;
  const abs = path.join(WEB, file);
  const code = stripJsComments(read(abs));
  for (const { spec } of collectImports(code)) {
    const target = resolveSpec(abs, spec);
    if (!target) continue;
    if (target.startsWith("notes/") && target !== FACADE) {
      fail(`${file}: host must import notes only through ${FACADE} (found ${spec})`);
    }
    if (target === VENDOR) {
      fail(`${file}: only notes/note-editor.js may import ${VENDOR}`);
    }
  }
}

// ---------- vendor must stay lazy in the service worker ----------
{
  const swAbs = path.join(WEB, "sw.js");
  if (existsSync(swAbs)) {
    const sw = read(swAbs);
    const assetsBlock = /const ASSETS = \[([\s\S]*?)\];/.exec(sw)?.[1] || "";
    if (assetsBlock.includes("vendor/lexical.mjs")) {
      fail("sw.js: vendor/lexical.mjs must not be pre-cached in ASSETS (runtime cache only)");
    }
    for (const required of noteFiles.filter((f) => f.endsWith(".js") || f.endsWith(".css"))) {
      if (!assetsBlock.includes(`'./${required}'`)) {
        fail(`sw.js: ${required} is missing from ASSETS`);
      }
    }
  } else {
    fail("src/web/sw.js is missing");
  }
  const html = read(path.join(WEB, "index.html"));
  if (!/notes\/notes\.css/.test(html)) fail("index.html: missing notes/notes.css link");
}

// ---------- notes.css must stay inside .notes-* / .note-editor-root ----------
{
  const cssAbs = path.join(NOTES, "notes.css");
  if (existsSync(cssAbs)) {
    const css = read(cssAbs).replace(/\/\*[\s\S]*?\*\//g, "");
    const preludes = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter(Boolean);
    for (const prelude of preludes) {
      if (prelude.startsWith("@")) continue;
      for (const selector of prelude.split(",").map((s) => s.trim()).filter(Boolean)) {
        const ok =
          selector.startsWith(".notes-") ||
          selector.startsWith(".note-editor-root") ||
          selector.startsWith(":where(.note-editor-root)");
        if (!ok) fail(`notes.css: selector outside notes scope: ${selector}`);
      }
    }
    const varFallbacks = [...css.matchAll(/var\(--[^,)]*,/g)];
    if (varFallbacks.length) {
      fail(`notes.css: ${varFallbacks.length} var() call(s) carry inline fallbacks; use tokens.css values or a literal`);
    }
  }
}

// ---------- third-party registry ----------
{
  const third = path.join(ROOT, "THIRD_PARTY.md");
  if (!existsSync(third) || !/Lexical/i.test(read(third))) {
    fail("THIRD_PARTY.md: Lexical entry is missing");
  }
}

// ---------- NoteDoc v2 contract: rule coverage manifest + golden fixtures ----------
{
  const CORE_RULES = [
    "DM-01", "DM-01a", "DM-01b", "DM-10", "DM-11", "DM-12", "DM-13", "DM-14",
    "DM-20", "DM-21", "DM-22", "DM-23", "DM-30", "DM-30a",
    "IV-01", "IV-02", "IV-03", "IV-04", "IV-05", "IV-06", "IV-07", "IV-08",
    "IV-09", "IV-10", "IV-11", "IV-12", "IV-13", "IV-14", "IV-15", "IV-16",
    "IV-17", "IV-18",
    "SER-01", "SER-02", "SER-03", "SER-04", "SER-05", "SER-06", "SER-07", "SER-08",
    "MIG-01", "MIG-02", "MIG-03", "MIG-04", "MIG-05", "MIG-06",
  ];
  const crateAbs = path.join(ROOT, "src/crates/pixel-notes/src/lib.rs");
  if (!existsSync(crateAbs)) {
    fail("pixel-notes: src/lib.rs is missing");
  } else {
    const crate = read(crateAbs);
    for (const rule of CORE_RULES) {
      if (!crate.includes(rule)) {
        fail(`pixel-notes: contract rule ${rule} is missing from the rule coverage manifest`);
      }
    }
    const fixtures = path.join(ROOT, "src/crates/pixel-notes/tests/fixtures/v2");
    for (const kind of ["valid", "migrate", "degrade", "readonly"]) {
      const dir = path.join(fixtures, kind);
      const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
      if (!files.length) fail(`pixel-notes: golden fixtures missing for ${kind}`);
    }
    const markdownRules = ["MDX-12", "MDI-10", "MDI-11", "MDI-12"];
    const markdownFixture = path.join(fixtures, "markdown", "full.json");
    if (!existsSync(markdownFixture)) fail("pixel-notes: golden fixture missing for markdown");
    const markdownSources = [
      read(path.join(NOTES, "markdown.js")),
      existsSync(path.join(ROOT, "scripts/notes-markdown.test.mjs"))
        ? read(path.join(ROOT, "scripts/notes-markdown.test.mjs"))
        : "",
    ].join("\n");
    for (const rule of markdownRules) {
      if (!markdownSources.includes(rule)) {
        fail(`pixel-notes: markdown contract rule ${rule} is not covered by tests`);
      }
    }
  }
}

if (errors.length) {
  for (const error of errors) console.error(`notes: ${error}`);
  process.exit(1);
}
console.log("notes ok");