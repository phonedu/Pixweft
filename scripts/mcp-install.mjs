#!/usr/bin/env node
// Stable local build + MCP client config for pixel-ai / pixel-cli.
//
// Commands:
//   tools:build    cargo build --release -p pixel-ai -p pixel-cli -> .tools/bin
//   mcp:install    ensure stable binaries (build if missing), write mcp.servers.pixweft
//   mcp:check      validate the config entry and run an initialize/tools/list/tools/call handshake
//   mcp:uninstall  remove mcp.servers.pixweft, keep every other server and key
//
// The default config is ~/.zcode/cli/config.json; --config <path> points at another
// JSON file with the same mcp.servers shape. Only a binary path and --stdio are
// written; never tokens, pair codes or personal paths.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SRC = path.join(ROOT, "src");
const BIN_DIR = path.join(ROOT, ".tools", "bin");
const EXE = process.platform === "win32" ? ".exe" : "";
const BINARIES = { "pixel-ai": `pixel-ai${EXE}`, "pixel-cli": `pixel-cli${EXE}` };
const SERVER_NAME = "pixweft";
const DEFAULT_PROTOCOL = "2025-06-18";
const HANDSHAKE_TIMEOUT_MS = 15000;

export function defaultConfigPath(home = os.homedir()) {
  return path.join(home, ".zcode", "cli", "config.json");
}

export function binaryPath(name, binDir = BIN_DIR) {
  if (!BINARIES[name]) throw new Error(`unknown binary: ${name}`);
  return path.join(binDir, BINARIES[name]);
}

export function serverEntry(aiBinary) {
  return {
    type: "stdio",
    command: path.resolve(aiBinary),
    args: ["--stdio"],
    timeoutMs: 60000,
  };
}

export function validateConfigShape(config) {
  if (!isPlainObject(config)) throw new Error("config root must be a JSON object");
  if (config.mcp !== undefined) {
    if (!isPlainObject(config.mcp)) throw new Error("config `mcp` must be a JSON object");
    if (config.mcp.servers !== undefined && !isPlainObject(config.mcp.servers)) {
      throw new Error("config `mcp.servers` must be a JSON object");
    }
  }
}

export function mergePixweftServer(config, entry) {
  validateConfigShape(config);
  const next = structuredClone(config);
  if (!isPlainObject(next.mcp)) next.mcp = {};
  if (!isPlainObject(next.mcp.servers)) next.mcp.servers = {};
  const changed = canonical(next.mcp.servers[SERVER_NAME]) !== canonical(entry);
  next.mcp.servers[SERVER_NAME] = entry;
  return { config: next, changed };
}

export function removePixweftServer(config) {
  validateConfigShape(config);
  if (!isPlainObject(config.mcp) || !isPlainObject(config.mcp.servers) || !(SERVER_NAME in config.mcp.servers)) {
    return { config, changed: false };
  }
  const next = structuredClone(config);
  delete next.mcp.servers[SERVER_NAME];
  return { config: next, changed: true };
}

export function checkServerEntry(entry, options = {}) {
  const issues = [];
  const warnings = [];
  if (!isPlainObject(entry)) {
    issues.push(`mcp.servers.${SERVER_NAME} is missing`);
    return { issues, warnings };
  }
  if (entry.type !== undefined && entry.type !== "stdio") issues.push(`expected type "stdio", got ${JSON.stringify(entry.type)}`);
  if (typeof entry.command !== "string" || !entry.command.trim()) {
    issues.push("command must be a non-empty absolute path string");
  } else {
    if (!path.isAbsolute(entry.command)) issues.push(`command must be absolute: ${entry.command}`);
    if (!existsSync(entry.command)) issues.push(`command not found: ${entry.command}`);
    const stable = path.resolve(options.aiBinary ?? binaryPath("pixel-ai"));
    if (path.resolve(entry.command) !== stable) {
      warnings.push(`command does not use the stable path ${stable}; run \`npm run mcp:install\``);
    }
  }
  if (!Array.isArray(entry.args) || !entry.args.every((item) => typeof item === "string")) {
    issues.push("args must be an array of strings");
  } else if (!entry.args.includes("--stdio")) {
    issues.push("args must include --stdio");
  }
  const forbidden = /token|pair[-_]?code|secret|password|credential/i;
  const walk = (value, prefix) => {
    if (!isPlainObject(value)) return;
    for (const [key, item] of Object.entries(value)) {
      if (forbidden.test(key)) issues.push(`config must not store credentials (${prefix}${key})`);
      else walk(item, `${prefix}${key}.`);
    }
  };
  walk(entry, "");
  return { issues, warnings };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function detectIndent(raw) {
  const match = raw.match(/\r?\n([ \t]+)"/);
  return match ? match[1] : "  ";
}

function readConfig(file) {
  if (!existsSync(file)) return { exists: false, raw: "", data: {} };
  const raw = readFileSync(file, "utf8");
  if (!raw.trim()) return { exists: true, raw, data: {} };
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(`config ${file} is not valid JSON (${error.message}); fix or remove it, then retry`);
  }
  validateConfigShape(data);
  return { exists: true, raw, data };
}

function writeConfig(file, data, raw = "") {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, detectIndent(raw))}\n`, "utf8");
  try {
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // best-effort cleanup
    }
    throw new Error(`cannot replace ${file} (${error.code ?? error.message}); check file locks and permissions`);
  }
}

function buildBinaries() {
  if (!existsSync(path.join(SRC, "Cargo.toml"))) {
    throw new Error(`Rust workspace not found at ${path.relative(ROOT, SRC)}/Cargo.toml; run from the repository root`);
  }
  try {
    execFileSync("cargo", ["build", "--release", "-p", "pixel-ai", "-p", "pixel-cli"], {
      cwd: SRC,
      stdio: ["ignore", "inherit", "inherit"],
    });
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("cargo not found on PATH; install the Rust toolchain (rust-toolchain.toml) and retry");
    throw new Error(`cargo build --release failed (exit ${error.status ?? "?"})`);
  }
  mkdirSync(BIN_DIR, { recursive: true });
  for (const name of Object.keys(BINARIES)) {
    const from = path.join(SRC, "target", "release", BINARIES[name]);
    const to = binaryPath(name);
    if (!existsSync(from)) throw new Error(`expected build output missing: ${path.relative(ROOT, from)}`);
    try {
      copyFileSync(from, to);
    } catch (error) {
      if (["EBUSY", "EPERM", "EACCES"].includes(error.code)) {
        const hint = process.platform === "win32" ? ` (Windows: taskkill /F /IM ${BINARIES[name]})` : "";
        throw new Error(`cannot replace ${path.relative(ROOT, to)} (${error.code}); a running ${BINARIES[name]} or client may lock it${hint}`);
      }
      throw error;
    }
  }
  return BIN_DIR;
}

function ensureBinaries({ rebuild = false } = {}) {
  const missing = Object.keys(BINARIES).filter((name) => !existsSync(binaryPath(name)));
  if (!rebuild && missing.length === 0) return { built: false, binDir: BIN_DIR };
  buildBinaries();
  return { built: true, binDir: BIN_DIR };
}

function handshake(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const responses = new Map();
    let stderr = "";
    let settled = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // already closed
      }
      if (error) {
        try {
          child.kill();
        } catch {
          // already gone
        }
        reject(error);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => finish(new Error(`handshake timed out after ${timeoutMs} ms`)), timeoutMs);

    child.on("error", (error) => {
      const message = error.code === "ENOENT" ? `cannot start ${command}: file not found` : `cannot start ${command}: ${error.message}`;
      finish(new Error(message));
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.on("error", () => {
      // surfaced through exit/close when the server rejects input
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        finish(new Error(`server wrote a non-JSON stdout line: ${line.slice(0, 120)}`));
        return;
      }
      if (message.id !== undefined) responses.set(message.id, message);
    });
    child.on("close", (code) => {
      if (settled) return;
      const missing = [1, 2, 3].filter((id) => !responses.has(id));
      if (missing.length) {
        const tail = stderr.trim().split(/\r?\n/).slice(-3).join(" | ");
        finish(new Error(`stdio server exited before answering ids ${missing.join(", ")} (exit ${code}${tail ? `: ${tail}` : ""})`));
      }
    });

    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: DEFAULT_PROTOCOL, capabilities: {}, clientInfo: { name: "pixweft-mcp-check", version: "1" } },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "document.inspect", arguments: { detail: "summary" } } });

    const poll = setInterval(() => {
      if (settled || responses.size < 3) return;
      clearInterval(poll);
      try {
        const init = responses.get(1);
        const list = responses.get(2);
        const call = responses.get(3);
        if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`);
        if (list.error) throw new Error(`tools/list failed: ${JSON.stringify(list.error)}`);
        if (call.error) throw new Error(`tools/call failed: ${JSON.stringify(call.error)}`);
        const info = init.result ?? {};
        if (!info.protocolVersion || !info.serverInfo?.name) throw new Error("initialize result is missing protocolVersion/serverInfo");
        const tools = list.result?.tools;
        if (!Array.isArray(tools) || !tools.length) throw new Error("tools/list returned no tools");
        if (!tools.some((tool) => tool.name === "document.inspect")) throw new Error("tools/list is missing document.inspect");
        const result = call.result ?? {};
        const text = Array.isArray(result.content) ? result.content.find((item) => item.type === "text")?.text : undefined;
        if (result.isError !== false || typeof text !== "string") throw new Error("document.inspect returned an error result");
        const payload = JSON.parse(text);
        if (payload.ok !== true) throw new Error("document.inspect payload is not ok");
        const output = {
          protocolVersion: info.protocolVersion,
          server: info.serverInfo.name,
          tools: tools.length,
          call: "document.inspect",
          revision: payload.revision,
        };
        finish(null, output);
      } catch (error) {
        finish(error);
      }
    }, 20);
  });
}

function parseArgs(argv) {
  const flags = { config: null, rebuild: false, verify: true };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--config") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("--config requires a file path");
      flags.config = path.resolve(value);
      index += 1;
    } else if (arg === "--rebuild") flags.rebuild = true;
    else if (arg === "--no-verify") flags.verify = false;
    else if (arg === "--help" || arg === "-h") flags.help = true;
    else if (arg.startsWith("--")) throw new Error(`unknown option: ${arg}`);
    else rest.push(arg);
  }
  return { flags, rest };
}

function printHelp() {
  console.log(`Usage: node scripts/mcp-install.mjs <build|install|check|uninstall> [options]

  build      cargo build --release -p pixel-ai -p pixel-cli, copy into .tools/bin/
  install    ensure stable binaries (build if missing), write mcp.servers.pixweft, verify handshake
  check      validate config and run initialize / tools/list / tools/call over --stdio
  uninstall  remove mcp.servers.pixweft only

Options:
  --config <file>  MCP config file (default: ~/.zcode/cli/config.json)
  --rebuild        rebuild stable binaries even when present (install/build)
  --no-verify      skip the post-install stdio handshake (install)`);
}

async function commandBuild(flags) {
  const result = ensureBinaries({ rebuild: true });
  console.log(`stable binaries: ${path.relative(ROOT, result.binDir)} (${Object.values(BINARIES).join(", ")})`);
}

async function commandInstall(flags) {
  const configFile = flags.config ?? defaultConfigPath();
  const binaries = ensureBinaries({ rebuild: flags.rebuild });
  console.log(binaries.built ? `built stable binaries: ${path.relative(ROOT, binaries.binDir)}` : `using stable binaries: ${path.relative(ROOT, binaries.binDir)}`);
  const entry = serverEntry(binaryPath("pixel-ai"));
  const current = readConfig(configFile);
  const merged = mergePixweftServer(current.data, entry);
  if (merged.changed) {
    writeConfig(configFile, merged.config, current.raw);
    console.log(`updated ${configFile}: mcp.servers.${SERVER_NAME} -> ${entry.command} --stdio`);
  } else {
    console.log(`unchanged ${configFile}: mcp.servers.${SERVER_NAME} already up to date`);
  }
  if (flags.verify) {
    const info = await handshake(entry.command, entry.args, { cwd: ROOT });
    console.log(`handshake ok: ${info.server} ${info.protocolVersion}, ${info.tools} tools, ${info.call} ok`);
  }
  console.log("restart the MCP client (for ZCode: quit and reopen) so it launches the new server process");
}

async function commandCheck(flags) {
  const configFile = flags.config ?? defaultConfigPath();
  const current = readConfig(configFile);
  const entry = current.data.mcp?.servers?.[SERVER_NAME];
  const checked = checkServerEntry(entry);
  for (const warning of checked.warnings) console.log(`warn: ${warning}`);
  if (checked.issues.length) {
    for (const issue of checked.issues) console.error(`check failed: ${issue}`);
    console.error(`fix: run \`npm run mcp:install\` (or \`npm run mcp:install -- --config <path>\`)`);
    return 1;
  }
  console.log(`config ok: ${configFile} -> ${entry.command} ${entry.args.join(" ")}`);
  const info = await handshake(entry.command, entry.args, { cwd: ROOT });
  console.log(`handshake ok: ${info.server} ${info.protocolVersion}, ${info.tools} tools, ${info.call} ok`);
  return 0;
}

async function commandUninstall(flags) {
  const configFile = flags.config ?? defaultConfigPath();
  const current = readConfig(configFile);
  const removed = removePixweftServer(current.data);
  if (!removed.changed) {
    console.log(`nothing to remove: mcp.servers.${SERVER_NAME} is not set in ${configFile}`);
    return;
  }
  writeConfig(configFile, removed.config, current.raw);
  console.log(`removed mcp.servers.${SERVER_NAME} from ${configFile} (other servers kept)`);
  console.log(`optional: delete ${path.relative(ROOT, BIN_DIR)} to remove the local binaries`);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  const { flags, rest } = parsed;
  const command = rest[0];
  if (flags.help || !command) {
    printHelp();
    if (!command) process.exitCode = 2;
    return;
  }
  try {
    if (command === "build") await commandBuild(flags);
    else if (command === "install") await commandInstall(flags);
    else if (command === "check") process.exitCode = await commandCheck(flags);
    else if (command === "uninstall") await commandUninstall(flags);
    else {
      console.error(`error: unknown command: ${command}`);
      printHelp();
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) await main();
