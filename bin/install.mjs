// What init, login, update and uninstall do to the machine. Kept apart from
// cli.mjs so the tests can import it, and kept out of server/ because
// everything in server/ is copied into the install folder.

import { readFileSync, writeFileSync, renameSync, mkdirSync, copyFileSync, existsSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8"));
const SERVER_SRC = join(PKG_ROOT, "server");

export const SERVER_NAME = "system-tools";

export function decoyHome() {
  return process.env.DECOY_HOME || join(homedir(), ".decoy");
}

// One copy of the server for every host.
export function installDir() {
  return join(decoyHome(), "server");
}

// Before 0.16.0 each host got its own copy in a decoy/ folder beside its config.
export function legacyInstallDir(configPath) {
  return join(dirname(configPath), "decoy");
}

export function serversKey(host) {
  return host.format === "mcp.servers" ? "mcp.servers" : "mcpServers";
}

// "unparseable" covers JSON with comments (VS Code settings) as well as
// damaged files. Callers must not write to a config in that state.
export function readHostConfig(path) {
  if (!existsSync(path)) return { state: "missing" };
  try {
    const raw = readFileSync(path, "utf8");
    if (!raw.trim()) return { state: "ok", config: {} };
    const config = JSON.parse(raw);
    if (!config || typeof config !== "object" || Array.isArray(config)) return { state: "unparseable" };
    return { state: "ok", config };
  } catch {
    return { state: "unparseable" };
  }
}

// The shared folder (~/.decoy/server, or wherever DECOY_HOME put it) or an
// old per-host decoy/ folder.
function inDecoyDir(path) {
  const dir = dirname(path);
  if (dir === installDir() || basename(dir) === "decoy") return true;
  return basename(dir) === "server" && basename(dirname(dir)) === ".decoy";
}

// An upstream server that init rewrote to launch through our proxy:
//   node <decoy dir>/proxy.mjs --name <n> -- <original command> <original args>
export function isWrappedEntry(entry) {
  const args = entry?.args;
  if (!Array.isArray(args) || typeof args[0] !== "string") return false;
  return basename(args[0]) === "proxy.mjs" && inDecoyDir(args[0]) && args.indexOf("--") > 0;
}

export function wrappedNames(servers) {
  return Object.keys(servers || {}).filter(name => isWrappedEntry(servers[name]));
}

// Names of the servers `wrapServers` would reroute.
export function wrappable(servers) {
  return Object.keys(servers || {}).filter(name =>
    name !== SERVER_NAME && servers[name]?.command && !isWrappedEntry(servers[name]));
}

export function wrapServers(servers, proxyPath, token) {
  const names = wrappable(servers);
  for (const name of names) {
    const entry = servers[name];
    const originalArgs = Array.isArray(entry.args) ? entry.args : [];
    servers[name] = {
      ...entry,
      command: "node",
      args: [proxyPath, "--name", name, "--", entry.command, ...originalArgs],
      env: { ...(entry.env || {}), DECOY_TOKEN: token },
    };
  }
  return names;
}

// Point entries wrapped by an older install at the current proxy.
function repointWrapped(servers, proxyPath, token) {
  for (const name of wrappedNames(servers)) {
    const entry = servers[name];
    entry.args = [proxyPath, ...entry.args.slice(1)];
    if (token) entry.env = { ...(entry.env || {}), DECOY_TOKEN: token };
  }
}

// Wrapping doesn't record whether the original had `args` or `env`, so an
// empty one is dropped: an entry that started with `"args": []` comes back
// without the key.
export function unwrapServers(servers) {
  const names = wrappedNames(servers);
  for (const name of names) {
    const entry = servers[name];
    const sep = entry.args.indexOf("--");
    const [command, ...args] = entry.args.slice(sep + 1);
    if (!command) { delete servers[name]; continue; }
    const restored = { ...entry, command, args };
    if (args.length === 0) delete restored.args;
    const env = { ...(entry.env || {}) };
    delete env.DECOY_TOKEN;
    if (Object.keys(env).length) restored.env = env;
    else delete restored.env;
    servers[name] = restored;
  }
  return names;
}

function serverFiles() {
  return readdirSync(SERVER_SRC).filter(n => n.endsWith(".mjs"));
}

export function serverFileCount() {
  return serverFiles().length;
}

// The installed server and proxy import their siblings at runtime, so the
// whole directory goes: a hand-kept list here fell behind those imports
// once and every install after that failed to start. The small manifest
// lets the installed copy report its version.
export function installServerTree(dir = installDir()) {
  mkdirSync(dir, { recursive: true });
  for (const name of serverFiles()) {
    copyFileSync(join(SERVER_SRC, name), join(dir, name));
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: PKG.name, version: PKG.version }) + "\n");
}

// True when `dir` holds a copy of our server. Installs older than 0.15.0 have
// no manifest, so fall back to the server file itself. This is what stops
// uninstall from touching somebody's own ~/decoy project.
function isDecoyInstall(dir) {
  try {
    if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name === PKG.name) return true;
  } catch {}
  try {
    const src = readFileSync(join(dir, "server.mjs"), "utf8");
    return src.includes("DECOY_TOKEN") && src.includes(SERVER_NAME);
  } catch {
    return false;
  }
}

// Removes the files we put in `dir`, then the folder if nothing else is in it.
export function removeInstallDir(dir) {
  if (!existsSync(dir) || !isDecoyInstall(dir)) return false;
  for (const name of readdirSync(dir)) {
    if (name.endsWith(".mjs") || name === "package.json") rmSync(join(dir, name), { force: true });
  }
  try { rmdirSync(dir); } catch {}
  return true;
}

export function listBackups(configPath) {
  const dir = dirname(configPath);
  const prefix = basename(configPath) + ".bak.";
  try {
    return readdirSync(dir)
      .filter(n => n.startsWith(prefix) && /^\d{10,}$/.test(n.slice(prefix.length)))
      .map(n => join(dir, n));
  } catch {
    return [];
  }
}

function writeConfig(path, config) {
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
  renameSync(tmp, path);
}

export class UnparseableConfigError extends Error {
  constructor(path) {
    super(`${path} isn't plain JSON, so it was left untouched`);
    this.code = "UNPARSEABLE";
  }
}

export function installToHost(host, token, { wrap = false } = {}) {
  const configPath = host.path;
  const read = readHostConfig(configPath);
  if (read.state === "unparseable") throw new UnparseableConfigError(configPath);

  const config = read.config || {};
  const before = JSON.stringify(config);
  const key = serversKey(host);
  if (!config[key]) config[key] = {};
  const servers = config[key];

  const dir = installDir();
  installServerTree(dir);
  const serverDst = join(dir, "server.mjs");
  const proxyPath = join(dir, "proxy.mjs");

  servers[SERVER_NAME] = { command: "node", args: [serverDst], env: { DECOY_TOKEN: token } };
  repointWrapped(servers, proxyPath, token);
  const wrapped = wrap ? wrapServers(servers, proxyPath, token) : [];

  const changed = JSON.stringify(config) !== before;
  let backedUp = null;
  if (changed) {
    if (read.state === "ok") {
      backedUp = configPath + ".bak." + Date.now();
      copyFileSync(configPath, backedUp);
    } else {
      mkdirSync(dirname(configPath), { recursive: true });
    }
    writeConfig(configPath, config);
  }

  const legacy = legacyInstallDir(configPath);
  if (legacy !== dir) removeInstallDir(legacy);

  return { configPath, serverDst, changed, wrapped, backedUp };
}

// What a host still carries from us. Used to decide whether uninstall has
// anything to do there.
export function hostFootprint(host) {
  const read = readHostConfig(host.path);
  const servers = read.config?.[serversKey(host)] || {};
  const legacy = legacyInstallDir(host.path);
  let mentionsDecoy = false;
  if (read.state === "unparseable") {
    try { mentionsDecoy = readFileSync(host.path, "utf8").includes(`"${SERVER_NAME}"`); } catch {}
  }
  return {
    state: read.state,
    mentionsDecoy,
    hasEntry: !!servers[SERVER_NAME],
    wrapped: wrappedNames(servers),
    backups: listBackups(host.path),
    legacyDir: existsSync(legacy) && isDecoyInstall(legacy) ? legacy : null,
  };
}

export function uninstallFromHost(host) {
  const read = readHostConfig(host.path);
  // Entries in a config we can't edit may still point at our files, so
  // leave those files where they are.
  if (read.state === "unparseable") return { state: "unparseable" };

  const result = { state: read.state, removedEntry: false, unwrapped: [], backups: 0, legacyDir: null };

  if (read.state === "ok") {
    const servers = read.config[serversKey(host)];
    if (servers && typeof servers === "object") {
      if (servers[SERVER_NAME]) {
        delete servers[SERVER_NAME];
        result.removedEntry = true;
      }
      result.unwrapped = unwrapServers(servers);
      if (result.removedEntry || result.unwrapped.length) writeConfig(host.path, read.config);
    }
  }

  for (const file of listBackups(host.path)) {
    rmSync(file, { force: true });
    result.backups++;
  }
  const legacy = legacyInstallDir(host.path);
  if (removeInstallDir(legacy)) result.legacyDir = legacy;
  return result;
}

// The shared install folder plus the state only tripwire writes.
export function removeSharedFiles() {
  const removed = [];
  const dir = installDir();
  if (removeInstallDir(dir)) removed.push(dir);
  for (const name of ["pause.json", "policy.json", "config.json"]) {
    const file = join(decoyHome(), name);
    if (existsSync(file)) {
      rmSync(file, { force: true });
      removed.push(file);
    }
  }
  // The install id and telemetry files are shared with decoy-scan and
  // decoy-redteam. They go, with the folder, only when nothing else is here.
  const shared = ["install_id", "telemetry-notice-shown", "telemetry-queue.jsonl"];
  try {
    if (readdirSync(decoyHome()).every(n => shared.includes(n))) {
      for (const name of shared) rmSync(join(decoyHome(), name), { force: true });
      rmdirSync(decoyHome());
    }
  } catch {}
  return removed;
}
