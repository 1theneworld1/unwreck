import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENTS, type AgentName, MUTATING_TOOLS } from "./hook.js";
import { unwreckHome } from "./paths.js";

const MARKER = "unwreck-hook";

type Json = Record<string, unknown>;
interface HookHandler {
  type: string;
  command?: string;
  timeout?: number;
  name?: string;
  statusMessage?: string;
  [k: string]: unknown;
}
interface MatcherGroup {
  matcher?: string;
  hooks?: HookHandler[];
  [k: string]: unknown;
}

export interface AgentTarget {
  agent: AgentName;
  label: string;
  /** Settings file that holds the hooks. */
  file: string;
  /** Agent looks installed on this machine. */
  detected: boolean;
}

function onPath(cmd: string): boolean {
  const res = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], {
    stdio: "ignore",
  });
  return res.status === 0;
}

export function agentTargets(scope: "user" | "project", projectRoot: string): AgentTarget[] {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const codexDir = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const geminiDir = join(homedir(), ".gemini");
  const user = scope === "user";
  return [
    {
      agent: "claude",
      label: "Claude Code",
      file: user
        ? join(claudeDir, "settings.json")
        : join(projectRoot, ".claude", "settings.local.json"),
      detected: existsSync(claudeDir) || onPath("claude"),
    },
    {
      agent: "codex",
      label: "Codex CLI",
      file: user ? join(codexDir, "hooks.json") : join(projectRoot, ".codex", "hooks.json"),
      detected: existsSync(codexDir) || onPath("codex"),
    },
    {
      agent: "gemini",
      label: "Gemini CLI",
      file: user ? join(geminiDir, "settings.json") : join(projectRoot, ".gemini", "settings.json"),
      detected: existsSync(geminiDir) || onPath("gemini"),
    },
  ];
}

/** Folder of the running unwreck build (dist/). */
function distDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/**
 * Copy the running build to unwreck's home, so hooks keep working after an `npx` cache is
 * cleaned or a global install moves. Returns the path of the copied cli.js.
 */
export function installRuntime(): string {
  const src = distDir();
  const target = join(unwreckHome(), "runtime");
  const staging = `${target}.new-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  for (const name of readdirSync(src)) {
    if (name.endsWith(".js")) copyFileSync(join(src, name), join(staging, name));
  }
  writeFileSync(join(staging, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  return join(target, "cli.js");
}

function quote(p: string): string {
  return `"${p.replace(/"/g, '\\"')}"`;
}

export function hookCommand(cliPath: string, agent: AgentName): string {
  return `${quote(process.execPath)} ${quote(cliPath)} hook --agent ${agent} --${MARKER}`;
}

function readJson(file: string): Json {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Json;
  } catch {
    // fall through
  }
  throw new Error(`${file} is not valid JSON, so unwreck left it alone. Fix it and run again.`);
}

function writeJsonWithBackup(file: string, data: Json): string | null {
  mkdirSync(dirname(file), { recursive: true });
  let backup: string | null = null;
  if (existsSync(file)) {
    backup = `${file}.unwreck-backup`;
    if (!existsSync(backup)) copyFileSync(file, backup);
  }
  const tmp = `${file}.unwreck-tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
  return backup;
}

function isOurs(h: HookHandler): boolean {
  return typeof h.command === "string" && h.command.includes(MARKER);
}

/** Remove unwreck's handlers from a hooks object, dropping groups and events that end up empty. */
function stripOurs(hooks: Json): Json {
  const out: Json = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      out[event] = groups;
      continue;
    }
    const kept: MatcherGroup[] = [];
    for (const g of groups as MatcherGroup[]) {
      if (!g || typeof g !== "object" || !Array.isArray(g.hooks)) {
        kept.push(g);
        continue;
      }
      const handlers = g.hooks.filter((h) => !isOurs(h));
      if (handlers.length > 0) kept.push({ ...g, hooks: handlers });
    }
    if (kept.length > 0) out[event] = kept;
  }
  return out;
}

function ourGroups(agent: AgentName, command: string): Record<string, MatcherGroup[]> {
  // Gemini takes timeouts in milliseconds, Claude Code and Codex in seconds.
  const timeout = agent === "gemini" ? 30000 : 30;
  const handler = (extra: Partial<HookHandler> = {}): HookHandler => ({
    type: "command",
    command,
    timeout,
    ...extra,
  });
  if (agent === "gemini") {
    return {
      BeforeTool: [{ matcher: MUTATING_TOOLS.gemini, hooks: [handler({ name: "unwreck" })] }],
      BeforeAgent: [{ hooks: [handler({ name: "unwreck" })] }],
    };
  }
  return {
    PreToolUse: [{ matcher: MUTATING_TOOLS[agent], hooks: [handler()] }],
    UserPromptSubmit: [{ hooks: [handler()] }],
  };
}

export interface InstallChange {
  target: AgentTarget;
  action: "installed" | "removed" | "unchanged";
  backup: string | null;
}

export function installHooks(targets: AgentTarget[], cliPath: string): InstallChange[] {
  return targets.map((target) => {
    const data = readJson(target.file);
    const existing = (data.hooks && typeof data.hooks === "object" ? data.hooks : {}) as Json;
    const hooks = stripOurs(existing);
    for (const [event, groups] of Object.entries(
      ourGroups(target.agent, hookCommand(cliPath, target.agent)),
    )) {
      const current = Array.isArray(hooks[event]) ? (hooks[event] as MatcherGroup[]) : [];
      hooks[event] = [...current, ...groups];
    }
    const before = JSON.stringify(data.hooks ?? null);
    data.hooks = hooks;
    if (JSON.stringify(data.hooks) === before) return { target, action: "unchanged", backup: null };
    const backup = writeJsonWithBackup(target.file, data);
    return { target, action: "installed", backup };
  });
}

export function uninstallHooks(targets: AgentTarget[]): InstallChange[] {
  return targets.map((target) => {
    if (!existsSync(target.file)) return { target, action: "unchanged", backup: null };
    const data = readJson(target.file);
    if (!data.hooks || typeof data.hooks !== "object")
      return { target, action: "unchanged", backup: null };
    const stripped = stripOurs(data.hooks as Json);
    if (JSON.stringify(stripped) === JSON.stringify(data.hooks)) {
      return { target, action: "unchanged", backup: null };
    }
    if (Object.keys(stripped).length === 0) delete data.hooks;
    else data.hooks = stripped;
    const backup = writeJsonWithBackup(target.file, data);
    return { target, action: "removed", backup };
  });
}

/** Whether a settings file currently contains unwreck's hooks. */
export function hasOurHooks(file: string): boolean {
  try {
    return readFileSync(file, "utf8").includes(MARKER);
  } catch {
    return false;
  }
}

/** The command string in an installed hook, if any (to check that its paths still exist). */
export function installedCommandPaths(file: string): string[] {
  try {
    const text = readFileSync(file, "utf8");
    const m = text.match(/"command":\s*"((?:[^"\\]|\\.)*unwreck-hook[^"]*)"/);
    if (!m?.[1]) return [];
    const cmd = JSON.parse(`"${m[1]}"`) as string;
    return [...cmd.matchAll(/"([^"]+)"/g)].map((x) => x[1] ?? "");
  } catch {
    return [];
  }
}

export { AGENTS };

export interface McpResult {
  label: string;
  ok: boolean;
  message: string;
}

function tomlString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

const CODEX_MCP_START = "# >>> unwreck mcp >>>";
const CODEX_MCP_END = "# <<< unwreck mcp <<<";

/**
 * Register `unwreck mcp` as an MCP server, so agents can read the timeline and undo their own
 * mistakes. Claude Code goes through its own `claude mcp` command; Codex and Gemini settings files
 * are edited directly (with a backup).
 */
export function installMcp(
  targets: AgentTarget[],
  cliPath: string,
  scope: "user" | "project",
  projectRoot: string,
): McpResult[] {
  const results: McpResult[] = [];
  for (const t of targets) {
    try {
      if (t.agent === "claude") {
        if (scope === "project") {
          const file = join(projectRoot, ".mcp.json");
          const data = readJson(file);
          const servers = (
            data.mcpServers && typeof data.mcpServers === "object" ? data.mcpServers : {}
          ) as Json;
          servers.unwreck = { command: process.execPath, args: [cliPath, "mcp"] };
          data.mcpServers = servers;
          writeJsonWithBackup(file, data);
          results.push({ label: t.label, ok: true, message: `MCP server added to ${file}` });
        } else if (onPath("claude")) {
          spawnSync("claude", ["mcp", "remove", "--scope", "user", "unwreck"], { stdio: "ignore" });
          const res = spawnSync(
            "claude",
            ["mcp", "add", "--scope", "user", "unwreck", "--", process.execPath, cliPath, "mcp"],
            { encoding: "utf8" },
          );
          if (res.status === 0)
            results.push({
              label: t.label,
              ok: true,
              message: "MCP server added (claude mcp add)",
            });
          else
            results.push({
              label: t.label,
              ok: false,
              message: `couldn't run claude mcp add: ${(res.stderr || res.stdout || "").trim().slice(0, 200)}`,
            });
        } else {
          results.push({
            label: t.label,
            ok: false,
            message: `add it with: claude mcp add --scope user unwreck -- "${process.execPath}" "${cliPath}" mcp`,
          });
        }
      } else if (t.agent === "codex") {
        const file = join(dirname(t.file), "config.toml");
        const current = existsSync(file) ? readFileSync(file, "utf8") : "";
        const stripped = stripCodexMcp(current);
        if (/^\s*\[mcp_servers\.unwreck\]/m.test(stripped)) {
          results.push({ label: t.label, ok: true, message: `MCP server already set in ${file}` });
          continue;
        }
        const block = [
          CODEX_MCP_START,
          "[mcp_servers.unwreck]",
          `command = ${tomlString(process.execPath)}`,
          `args = [${tomlString(cliPath)}, "mcp"]`,
          CODEX_MCP_END,
          "",
        ].join("\n");
        mkdirSync(dirname(file), { recursive: true });
        if (existsSync(file) && !existsSync(`${file}.unwreck-backup`))
          copyFileSync(file, `${file}.unwreck-backup`);
        writeFileSync(
          file,
          `${stripped.replace(/\s*$/, "")}${stripped.trim() ? "\n\n" : ""}${block}`,
        );
        results.push({ label: t.label, ok: true, message: `MCP server added to ${file}` });
      } else {
        const data = readJson(t.file);
        const servers = (
          data.mcpServers && typeof data.mcpServers === "object" ? data.mcpServers : {}
        ) as Json;
        servers.unwreck = { command: process.execPath, args: [cliPath, "mcp"] };
        data.mcpServers = servers;
        writeJsonWithBackup(t.file, data);
        results.push({ label: t.label, ok: true, message: `MCP server added to ${t.file}` });
      }
    } catch (err) {
      results.push({
        label: t.label,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

function stripCodexMcp(text: string): string {
  const start = text.indexOf(CODEX_MCP_START);
  const end = text.indexOf(CODEX_MCP_END);
  if (start === -1 || end === -1 || end < start) return text;
  return `${text.slice(0, start)}${text.slice(end + CODEX_MCP_END.length)}`.replace(
    /\n{3,}/g,
    "\n\n",
  );
}

/** Remove unwreck's MCP registration from every agent. */
export function uninstallMcp(targets: AgentTarget[], projectRoot: string): string[] {
  const removed: string[] = [];
  for (const t of targets) {
    try {
      if (t.agent === "claude") {
        const file = join(projectRoot, ".mcp.json");
        if (existsSync(file)) {
          const data = readJson(file);
          const servers = data.mcpServers as Json | undefined;
          if (servers && "unwreck" in servers) {
            delete servers.unwreck;
            writeJsonWithBackup(file, data);
            removed.push(`${t.label} (${file})`);
          }
        }
        if (onPath("claude")) {
          const res = spawnSync("claude", ["mcp", "remove", "--scope", "user", "unwreck"], {
            stdio: "ignore",
          });
          if (res.status === 0) removed.push(`${t.label} (claude mcp)`);
        }
      } else if (t.agent === "codex") {
        const file = join(dirname(t.file), "config.toml");
        if (!existsSync(file)) continue;
        const text = readFileSync(file, "utf8");
        const stripped = stripCodexMcp(text);
        if (stripped !== text) {
          writeFileSync(file, stripped);
          removed.push(`${t.label} (${file})`);
        }
      } else if (existsSync(t.file)) {
        const data = readJson(t.file);
        const servers = data.mcpServers as Json | undefined;
        if (servers && "unwreck" in servers) {
          delete servers.unwreck;
          if (Object.keys(servers).length === 0) delete data.mcpServers;
          writeJsonWithBackup(t.file, data);
          removed.push(`${t.label} (${t.file})`);
        }
      }
    } catch {
      // leave files we can't parse alone
    }
  }
  return removed;
}
