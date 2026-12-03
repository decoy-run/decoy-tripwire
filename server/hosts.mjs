// Canonical MCP-host config-path table for decoy-tripwire, shared by
// bin/cli.mjs and server/server.mjs so the two can't drift.
//
// homedir()/platform() are fixed for a process lifetime, so paths are
// resolved eagerly at import. Shape: { slug: { name, path, format } }, where
// `format` is the key in that file that holds the MCP servers.

import { homedir, platform } from "node:os";
import { join } from "node:path";

function resolve(darwin, win32, linux) {
  const p = platform();
  if (p === "darwin") return darwin();
  if (p === "win32") return win32();
  return linux();
}

const home = homedir();

// The folder VS Code-family editors keep per-user files in.
function userDir(app) {
  return resolve(
    () => join(home, "Library", "Application Support", app, "User"),
    () => join(home, "AppData", "Roaming", app, "User"),
    () => join(home, ".config", app, "User"),
  );
}

export const HOSTS = {
  "claude-desktop": {
    name: "Claude Desktop",
    format: "mcpServers",
    path: resolve(
      () => join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
      () => join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json"),
      () => join(home, ".config", "Claude", "claude_desktop_config.json"),
    ),
  },
  "cursor": {
    name: "Cursor",
    format: "mcpServers",
    path: join(home, ".cursor", "mcp.json"),
  },
  // Where `code --add-mcp` writes (checked against VS Code 1.136).
  "vscode": {
    name: "VS Code",
    format: "servers",
    path: join(userDir("Code"), "mcp.json"),
  },
  "claude-code": {
    name: "Claude Code",
    format: "mcpServers",
    path: join(home, ".claude.json"),
  },
};

// Files that versions before 0.16.0 wrote to. None of these editors reads MCP
// servers from them any more, so init no longer offers them; uninstall still
// cleans them. Windsurf (now Devin Desktop) moved its config and is not
// offered until someone has tested the new location.
export const LEGACY_HOSTS = [
  { name: "Cursor (old location)", format: "mcpServers", path: join(userDir("Cursor"), "globalStorage", "anysphere.cursor-mcp", "mcp.json") },
  { name: "Windsurf", format: "mcpServers", path: join(userDir("Windsurf"), "globalStorage", "codeium.windsurf-mcp", "mcp.json") },
  { name: "VS Code (old location)", format: "mcp.servers", path: join(userDir("Code"), "settings.json") },
];

// Array view for callers that iterate hosts without needing the slug key.
export function getHostConfigs() {
  return Object.values(HOSTS);
}
