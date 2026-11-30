// Install + anonymous telemetry tests.
// Run: node --test test/telemetry.test.mjs

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { readFileSync, readdirSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";

const exec = promisify(execFile);
const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "bin", "cli.mjs");
const SERVER = join(ROOT, "server", "server.mjs");
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

const INITIALIZE = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2024-11-05", clientInfo: { name: "claude-ai", version: "1.2.3" }, capabilities: {} },
};

function tmpHome() {
  const dir = join(tmpdir(), `decoy-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Collects every event POSTed to /api/telemetry.
async function collector() {
  const events = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", () => {
      if (req.url === "/api/telemetry") {
        const parsed = JSON.parse(body);
        events.push(...(Array.isArray(parsed) ? parsed : [parsed]));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { events, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = check();
    if (hit) return hit;
    await new Promise(r => setTimeout(r, 25));
  }
  return null;
}

// Send `initialize` to an MCP server process and return its first reply.
function initialize(file, env) {
  return new Promise((resolve, reject) => {
    const proc = spawn("node", [file], { stdio: ["pipe", "pipe", "pipe"], env });
    let out = "", err = "";
    const timer = setTimeout(() => { proc.kill(); reject(new Error(`no reply. stderr: ${err.slice(0, 400)}`)); }, 5000);
    proc.stderr.on("data", d => err += d);
    proc.stdout.on("data", d => {
      out += d;
      const nl = out.indexOf("\n");
      if (nl === -1) return;
      clearTimeout(timer);
      resolve({ reply: JSON.parse(out.slice(0, nl)), proc });
    });
    proc.on("exit", code => { if (!out) { clearTimeout(timer); reject(new Error(`exited ${code}. stderr: ${err.slice(0, 400)}`)); } });
    proc.stdin.write(JSON.stringify(INITIALIZE) + "\n");
  });
}

function findInstallDir(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = join(dir, entry.name);
    if (entry.name === "decoy" && existsSync(join(full, "server.mjs"))) return full;
    const nested = findInstallDir(full);
    if (nested) return nested;
  }
  return null;
}

describe("init install", () => {
  it("installs a server that starts and knows its version", async () => {
    const home = tmpHome();
    const env = { ...process.env, HOME: home, USERPROFILE: home, DECOY_URL: "http://localhost:0", DECOY_TELEMETRY: "0" };
    try {
      await exec("node", [CLI, "init", "--token=fake-test-token-000000000000", "--host=cursor", "--no-input"], { env, timeout: 30000 });
      const installDir = findInstallDir(home);
      assert.ok(installDir, "init should create a decoy/ install dir");

      // Every sibling an installed module imports must have been copied.
      for (const name of readdirSync(installDir).filter(n => n.endsWith(".mjs"))) {
        const src = readFileSync(join(installDir, name), "utf8");
        for (const m of src.matchAll(/(?:from\s+|import\()"\.\/([\w.-]+\.mjs)"/g)) {
          assert.ok(existsSync(join(installDir, m[1])), `${name} imports ${m[1]}, which was not installed`);
        }
      }

      const { reply, proc } = await initialize(join(installDir, "server.mjs"), { ...env, DECOY_TOKEN: "fake-test-token-000000000000" });
      proc.kill();
      assert.equal(reply.result.serverInfo.version, VERSION);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("anonymous telemetry", () => {
  it("server sends one tripwire.session.start on initialize", async () => {
    const home = tmpHome();
    const sink = await collector();
    try {
      const { proc } = await initialize(SERVER, {
        ...process.env, HOME: home, USERPROFILE: home, DECOY_URL: sink.url,
        DECOY_TELEMETRY: "1", DECOY_TOKEN: "fake-test-token-000000000000", DECOY_HONEY_TOOLS: "2",
      });
      const ev = await waitFor(() => sink.events.find(e => e.event === "tripwire.session.start"));
      proc.kill();
      assert.ok(ev, "expected a tripwire.session.start event");
      assert.equal(ev.tool, "decoy-tripwire");
      assert.equal(ev.version, VERSION);
      assert.equal(ev.env.host, "claude-desktop");
      assert.deepEqual(ev.payload, {
        mode: "server", clientName: "claude-ai", clientVersion: "1.2.3", protocolVersion: "2024-11-05", hasToken: true,
      });
      assert.ok(!JSON.stringify(ev).includes("fake-test-token"), "the token must never be sent");
    } finally {
      sink.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("server sends nothing when DECOY_TELEMETRY=0", async () => {
    const home = tmpHome();
    const sink = await collector();
    try {
      const { proc } = await initialize(SERVER, {
        ...process.env, HOME: home, USERPROFILE: home, DECOY_URL: sink.url,
        DECOY_TELEMETRY: "0", DECOY_TOKEN: "fake-test-token-000000000000", DECOY_HONEY_TOOLS: "2",
      });
      await new Promise(r => setTimeout(r, 400));
      proc.kill();
      assert.deepEqual(sink.events, []);
    } finally {
      sink.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("CLI sends cli.invoked with the command name and prints the notice once", async () => {
    const home = tmpHome();
    const sink = await collector();
    const env = { ...process.env, HOME: home, USERPROFILE: home, DECOY_URL: sink.url, DECOY_TELEMETRY: "1", DECOY_TOKEN: "" };
    try {
      const first = await exec("node", [CLI, "update"], { env, timeout: 30000 });
      const ev = sink.events.find(e => e.event === "cli.invoked");
      assert.ok(ev, "expected a cli.invoked event");
      assert.deepEqual(ev.payload, { command: "update", json: false });
      assert.match(first.stderr, /reports anonymized usage/);

      const second = await exec("node", [CLI, "update"], { env, timeout: 30000 });
      assert.doesNotMatch(second.stderr, /reports anonymized usage/);
    } finally {
      sink.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--no-telemetry sends nothing", async () => {
    const home = tmpHome();
    const sink = await collector();
    const env = { ...process.env, HOME: home, USERPROFILE: home, DECOY_URL: sink.url, DECOY_TELEMETRY: "1", DECOY_TOKEN: "" };
    try {
      const { stderr } = await exec("node", [CLI, "update", "--no-telemetry"], { env, timeout: 30000 });
      assert.deepEqual(sink.events, []);
      assert.doesNotMatch(stderr, /reports anonymized usage/);
    } finally {
      sink.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
