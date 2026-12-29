import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  checkServerEntry,
  defaultConfigPath,
  mergePixweftServer,
  removePixweftServer,
  serverEntry,
} from "./mcp-install.mjs";

const fakeBinary = (command) => ({ type: "stdio", command: path.resolve(command), args: ["--stdio"], timeoutMs: 60000 });

test("server entry stores only a stdio binary path", () => {
  const entry = serverEntry("/opt/pixweft/bin/pixel-ai");
  assert.deepEqual(entry, fakeBinary("/opt/pixweft/bin/pixel-ai"));
  assert.ok(!/token|pair|secret/i.test(JSON.stringify(entry)));
});

test("merge keeps other servers, other keys and unrelated top-level config", () => {
  const config = {
    telemetry: false,
    mcp: {
      enabled: true,
      servers: {
        other: { type: "stdio", command: "/bin/other", args: ["--mcp"] },
        pixweft: { type: "stdio", command: "/old/debug/pixel-ai", args: [] },
      },
    },
  };
  const entry = fakeBinary("/stable/pixel-ai");
  const merged = mergePixweftServer(config, entry);
  assert.equal(merged.changed, true);
  assert.deepEqual(merged.config.mcp.servers.other, config.mcp.servers.other);
  assert.deepEqual(merged.config.mcp.servers.pixweft, entry);
  assert.equal(merged.config.mcp.enabled, true);
  assert.equal(merged.config.telemetry, false);
  // Input config is not mutated.
  assert.equal(config.mcp.servers.pixweft.command, "/old/debug/pixel-ai");
});

test("merge is idempotent and creates mcp/servers when absent", () => {
  const entry = fakeBinary("/stable/pixel-ai");
  const first = mergePixweftServer({}, entry);
  assert.deepEqual(first.config, { mcp: { servers: { pixweft: entry } } });
  assert.equal(first.changed, true);
  const second = mergePixweftServer(first.config, entry);
  assert.equal(second.changed, false);
  // Key order in the existing entry does not matter for equality.
  const reordered = { mcp: { servers: { pixweft: { timeoutMs: 60000, args: ["--stdio"], command: path.resolve("/stable/pixel-ai"), type: "stdio" } } } };
  assert.equal(mergePixweftServer(reordered, entry).changed, false);
});

test("merge rejects malformed container shapes instead of overwriting", () => {
  assert.throws(() => mergePixweftServer([], fakeBinary("/bin/a")), /root must be a JSON object/);
  assert.throws(() => mergePixweftServer({ mcp: "bad" }, fakeBinary("/bin/a")), /`mcp` must be a JSON object/);
  assert.throws(() => mergePixweftServer({ mcp: { servers: [] } }, fakeBinary("/bin/a")), /`mcp\.servers` must be a JSON object/);
});

test("uninstall removes only the pixweft server", () => {
  const config = {
    mcp: {
      servers: {
        other: { type: "stdio", command: "/bin/other", args: [] },
        pixweft: fakeBinary("/stable/pixel-ai"),
      },
    },
  };
  const removed = removePixweftServer(config);
  assert.equal(removed.changed, true);
  assert.deepEqual(removed.config.mcp.servers, { other: config.mcp.servers.other });
  const again = removePixweftServer(removed.config);
  assert.equal(again.changed, false);
  assert.equal(removePixweftServer({}).changed, false);
});

test("checkServerEntry reports missing fields and credential keys", () => {
  const missing = checkServerEntry(undefined);
  assert.equal(missing.issues.length, 1);

  const bad = checkServerEntry({ type: "http", command: "pixel-ai", args: ["--port", "0"], env: { PIXWEFT_MCP_TOKEN: "x" } });
  assert.ok(bad.issues.some((issue) => issue.includes(`type "stdio"`)));
  assert.ok(bad.issues.some((issue) => issue.includes("absolute")));
  assert.ok(bad.issues.some((issue) => issue.includes("--stdio")));
  assert.ok(bad.issues.some((issue) => issue.includes("credentials")));

  const nonStable = checkServerEntry(fakeBinary(process.execPath), { aiBinary: "/other/pixel-ai" });
  assert.equal(nonStable.issues.length, 0);
  assert.ok(nonStable.warnings.some((warning) => warning.includes("stable path")));
});

test("defaultConfigPath targets the ZCode config under an arbitrary home", () => {
  assert.equal(defaultConfigPath(path.join(path.sep, "home", "tester")), path.join(path.sep, "home", "tester", ".zcode", "cli", "config.json"));
});
