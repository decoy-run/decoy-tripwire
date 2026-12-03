// What init and uninstall do to a machine: which files they write, and that
// uninstall puts a config back the way it found it.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SERVER_NAME,
  installDir,
  readHostConfig,
  isWrappedEntry,
  wrapServers,
  unwrapServers,
  installToHost,
  hostFootprint,
  uninstallFromHost,
  removeSharedFiles,
} from "../bin/install.mjs";

const PROXY = "/home/u/.decoy/server/proxy.mjs";
const TOKEN = "t0k3n";

describe("wrapServers", () => {
  it("wraps a plain upstream through the proxy", () => {
    const servers = {
      filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
    };
    const wrapped = wrapServers(servers, PROXY, TOKEN);
    assert.deepStrictEqual(wrapped, ["filesystem"]);
    assert.strictEqual(servers.filesystem.command, "node");
    assert.deepStrictEqual(servers.filesystem.args, [
      PROXY, "--name", "filesystem", "--",
      "npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp",
    ]);
    assert.strictEqual(servers.filesystem.env.DECOY_TOKEN, TOKEN);
  });

  it("preserves the upstream's env vars and other keys", () => {
    const servers = {
      stripe: { command: "npx", args: ["@stripe/mcp"], env: { STRIPE_API_KEY: "sk_test" }, cwd: "/work" },
    };
    wrapServers(servers, PROXY, TOKEN);
    assert.strictEqual(servers.stripe.env.STRIPE_API_KEY, "sk_test");
    assert.strictEqual(servers.stripe.env.DECOY_TOKEN, TOKEN);
    assert.strictEqual(servers.stripe.cwd, "/work");
  });

  it("skips our own tripwire server", () => {
    const servers = {
      [SERVER_NAME]: { command: "node", args: ["/home/u/.decoy/server/server.mjs"], env: { DECOY_TOKEN: TOKEN } },
      filesystem: { command: "npx", args: ["-y", "fs"] },
    };
    assert.deepStrictEqual(wrapServers(servers, PROXY, TOKEN), ["filesystem"]);
    assert.deepStrictEqual(servers[SERVER_NAME].args, ["/home/u/.decoy/server/server.mjs"]);
  });

  it("does not double-wrap an already-proxied entry", () => {
    const servers = { filesystem: { command: "npx", args: ["-y", "fs"] } };
    wrapServers(servers, PROXY, TOKEN);
    const once = structuredClone(servers);
    assert.deepStrictEqual(wrapServers(servers, PROXY, TOKEN), []);
    assert.deepStrictEqual(servers, once);
  });

  it("leaves entries without a command alone (remote servers)", () => {
    const servers = {
      remote: { type: "http", url: "https://example.com/mcp" },
      ok: { command: "npx", args: ["-y", "fs"] },
    };
    assert.deepStrictEqual(wrapServers(servers, PROXY, TOKEN), ["ok"]);
    assert.deepStrictEqual(servers.remote, { type: "http", url: "https://example.com/mcp" });
  });
});

describe("unwrapServers", () => {
  it("puts back exactly what wrapServers changed", () => {
    const original = {
      filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
      stripe: { command: "npx", args: ["@stripe/mcp"], env: { STRIPE_API_KEY: "sk_test" }, cwd: "/work" },
      bare: { command: "my-server" },
      remote: { type: "http", url: "https://example.com/mcp" },
    };
    const servers = structuredClone(original);
    wrapServers(servers, PROXY, TOKEN);
    assert.deepStrictEqual(unwrapServers(servers).sort(), ["bare", "filesystem", "stripe"]);
    assert.deepStrictEqual(servers, original);
  });

  it("recognises entries wrapped by the old per-host install", () => {
    const servers = {
      fs: {
        command: "node",
        args: ["/Users/u/Library/Application Support/Cursor/decoy/proxy.mjs", "--name", "fs", "--", "npx", "-y", "fs"],
        env: { DECOY_TOKEN: TOKEN },
      },
    };
    assert.ok(isWrappedEntry(servers.fs));
    unwrapServers(servers);
    assert.deepStrictEqual(servers.fs, { command: "npx", args: ["-y", "fs"] });
  });

  it("ignores somebody else's proxy.mjs", () => {
    const entry = { command: "node", args: ["/opt/tools/proxy.mjs", "--", "npx", "x"] };
    assert.ok(!isWrappedEntry(entry));
  });
});

describe("install and uninstall on disk", () => {
  let root;
  let host;
  const savedHome = process.env.DECOY_HOME;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "decoy-install-"));
    process.env.DECOY_HOME = join(root, ".decoy");
    mkdirSync(join(root, "app"));
    host = { name: "Test Host", format: "mcpServers", path: join(root, "app", "mcp.json") };
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.DECOY_HOME;
    else process.env.DECOY_HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  });

  const original = {
    theme: "dark",
    mcpServers: {
      filesystem: { command: "npx", args: ["-y", "fs", "/tmp"] },
      stripe: { command: "npx", args: ["@stripe/mcp"], env: { STRIPE_API_KEY: "sk_test" } },
    },
  };
  const writeOriginal = () => writeFileSync(host.path, JSON.stringify(original, null, 2) + "\n");
  const readConfig = () => JSON.parse(readFileSync(host.path, "utf8"));

  it("adds one server and leaves the others alone by default", () => {
    writeOriginal();
    const result = installToHost(host, TOKEN);
    const config = readConfig();
    assert.deepStrictEqual(result.wrapped, []);
    assert.deepStrictEqual(config.mcpServers.filesystem, original.mcpServers.filesystem);
    assert.deepStrictEqual(config.mcpServers.stripe, original.mcpServers.stripe);
    assert.deepStrictEqual(config.mcpServers[SERVER_NAME].args, [join(installDir(), "server.mjs")]);
    assert.strictEqual(config.theme, "dark");
    assert.ok(existsSync(join(installDir(), "server.mjs")));
    assert.ok(existsSync(join(installDir(), "proxy.mjs")));
    assert.ok(!existsSync(join(root, "app", "decoy")), "no per-host copy of the server");
  });

  it("doesn't write or back up again when nothing changed", () => {
    writeOriginal();
    installToHost(host, TOKEN);
    const second = installToHost(host, TOKEN);
    assert.strictEqual(second.changed, false);
    assert.strictEqual(second.backedUp, null);
    assert.strictEqual(hostFootprint(host).backups.length, 1);
  });

  it("refuses to rewrite a config it can't parse", () => {
    const jsonc = `{\n  // my settings\n  "editor.fontSize": 14,\n}\n`;
    writeFileSync(host.path, jsonc);
    assert.strictEqual(readHostConfig(host.path).state, "unparseable");
    assert.throws(() => installToHost(host, TOKEN), { code: "UNPARSEABLE" });
    assert.strictEqual(readFileSync(host.path, "utf8"), jsonc);
    assert.deepStrictEqual(readdirSync(join(root, "app")), ["mcp.json"]);
    assert.ok(!existsSync(installDir()), "nothing installed for a host we skipped");
  });

  it("uninstall after init --wrap restores the config and removes every file", () => {
    writeOriginal();
    const result = installToHost(host, TOKEN, { wrap: true });
    assert.deepStrictEqual(result.wrapped.sort(), ["filesystem", "stripe"]);

    const removed = uninstallFromHost(host);
    assert.ok(removed.removedEntry);
    assert.deepStrictEqual(removed.unwrapped.sort(), ["filesystem", "stripe"]);
    removeSharedFiles();

    assert.deepStrictEqual(readConfig(), original);
    assert.deepStrictEqual(readdirSync(join(root, "app")), ["mcp.json"]);
    assert.ok(!existsSync(installDir()));
  });

  it("cleans up an install made by an older version", () => {
    const legacy = join(root, "app", "decoy");
    mkdirSync(legacy);
    writeFileSync(join(legacy, "server.mjs"), `// DECOY_TOKEN "${SERVER_NAME}"\n`);
    writeFileSync(join(legacy, "proxy.mjs"), "");
    writeFileSync(host.path + ".bak.1760000000000", "{}");
    writeFileSync(host.path, JSON.stringify({
      mcpServers: {
        [SERVER_NAME]: { command: "node", args: [join(legacy, "server.mjs")], env: { DECOY_TOKEN: TOKEN } },
        filesystem: {
          command: "node",
          args: [join(legacy, "proxy.mjs"), "--name", "filesystem", "--", "npx", "-y", "fs", "/tmp"],
          env: { DECOY_TOKEN: TOKEN },
        },
      },
    }));

    uninstallFromHost(host);

    assert.deepStrictEqual(readConfig(), { mcpServers: { filesystem: { command: "npx", args: ["-y", "fs", "/tmp"] } } });
    assert.deepStrictEqual(readdirSync(join(root, "app")), ["mcp.json"]);
  });

  it("leaves a decoy/ folder that isn't ours", () => {
    const theirs = join(root, "app", "decoy");
    mkdirSync(theirs);
    writeFileSync(join(theirs, "notes.txt"), "duck hunting trip");
    writeFileSync(join(theirs, "server.mjs"), "export default 1;\n");
    writeOriginal();
    installToHost(host, TOKEN);
    uninstallFromHost(host);
    assert.deepStrictEqual(readdirSync(theirs).sort(), ["notes.txt", "server.mjs"]);
  });
});
