import { appendFileSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readConfig } from "./config.js";
import { canonicalPath, findProjectRoot, isDirectory, isTooBroad, unwreckHome } from "./paths.js";
import { classifyCommand, deletionTargets, type Risk } from "./risk.js";
import { HEAVY_DIRS, Store } from "./store.js";

export const AGENTS = ["claude", "codex", "gemini"] as const;
export type AgentName = (typeof AGENTS)[number];

export function isAgent(name: string): name is AgentName {
  return (AGENTS as readonly string[]).includes(name);
}

interface HookInput {
  hook_event_name?: string;
  cwd?: string;
  session_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  prompt?: string;
}

/** Tools that can change files, per agent. Everything else (reads, searches) is skipped. */
export const MUTATING_TOOLS: Record<AgentName, string> = {
  claude: "Bash|Edit|Write|MultiEdit|NotebookEdit",
  codex: "Bash|apply_patch",
  gemini: "run_shell_command|write_file|replace",
};

const SHELL_TOOLS = new Set(["Bash", "run_shell_command"]);
const PRE_TOOL_EVENTS = new Set(["PreToolUse", "BeforeTool"]);
const TURN_EVENTS = new Set(["UserPromptSubmit", "BeforeAgent"]);

export interface HookResult {
  stdout: string;
  exitCode: number;
  /** Set when a snapshot was taken (for tests and logs). */
  snapshotId?: string;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function oneLine(s: string, max = 200): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A short description of what the tool is about to do. */
export function describeTool(
  tool: string,
  input: Record<string, unknown> = {},
): string | undefined {
  const command = str(input.command);
  if (tool === "apply_patch" && command) {
    const files = [...command.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(
      (m) => m[1],
    );
    if (files.length > 0) return oneLine(`patch ${files.join(", ")}`);
  }
  if (command) return oneLine(command);
  const file =
    str(input.file_path) ?? str(input.notebook_path) ?? str(input.path) ?? str(input.absolute_path);
  return file ? oneLine(isAbsolute(file) ? canonicalPath(file) : file) : undefined;
}

function logError(err: unknown): void {
  try {
    const home = unwreckHome();
    mkdirSync(home, { recursive: true });
    const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    appendFileSync(join(home, "errors.log"), `${new Date().toISOString()} ${msg}\n`);
  } catch {
    // never let logging break an agent
  }
}

function warnOutput(agent: AgentName, risk: Risk, block: boolean): HookResult {
  const why = `unwreck: this command ${risk.reason}. ${
    risk.kind === "remote"
      ? "That part can't be undone from your local files."
      : "unwreck can't undo that part."
  }`;
  if (block) {
    if (agent === "gemini") {
      return { stdout: JSON.stringify({ decision: "deny", reason: why }), exitCode: 0 };
    }
    return {
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `${why} Blocked because blockRisky is on in unwreck's config.`,
        },
      }),
      exitCode: 0,
    };
  }
  if (agent === "claude") {
    return { stdout: JSON.stringify({ systemMessage: why }), exitCode: 0 };
  }
  return { stdout: "", exitCode: 0 };
}

function deletesIgnored(
  store: Store,
  command: string | undefined,
  root: string,
  cwd: string,
): boolean {
  if (!command) return false;
  const targets = deletionTargets(command, root, cwd).filter(
    (t) => !t.split("/").some((seg) => HEAVY_DIRS.has(seg)),
  );
  if (targets.length === 0) return false;
  return store.ignoredAmong(targets).length > 0;
}

/**
 * Handle one hook call from an agent. It never throws and never fails the agent's tool call
 * because of an unwreck problem: errors are written to unwreck's errors.log instead.
 */
export function handleHook(agent: AgentName, rawInput: string): HookResult {
  try {
    if (process.env.UNWRECK_DISABLE === "1") return { stdout: "", exitCode: 0 };
    let input: HookInput = {};
    try {
      input = rawInput.trim() ? (JSON.parse(rawInput) as HookInput) : {};
    } catch {
      return { stdout: "", exitCode: 0 };
    }
    const event = input.hook_event_name ?? "";
    const cwd = input.cwd && isDirectory(input.cwd) ? input.cwd : process.cwd();
    const root = findProjectRoot(cwd);
    if (isTooBroad(root)) return { stdout: "", exitCode: 0 };

    const config = readConfig();
    const store = new Store(root, { maxFileBytes: config.maxFileBytes });

    const session = input.session_id ?? "default";

    if (PRE_TOOL_EVENTS.has(event)) {
      const tool = input.tool_name ?? "";
      const pattern = new RegExp(`^(${MUTATING_TOOLS[agent]}|Edit|Write)$`);
      if (!pattern.test(tool)) return { stdout: "", exitCode: 0 };
      const detail = describeTool(tool, input.tool_input);
      const command = str(input.tool_input?.command);
      const risk = SHELL_TOOLS.has(tool) && command ? classifyCommand(command, root, cwd) : null;
      const turn = store.exists ? store.currentTurn(session) : null;
      const { created, snapshot } = store.snapshot(
        {
          kind: "auto",
          agent,
          event,
          tool,
          detail,
          session: input.session_id,
          turnId: turn?.turnId,
          turn: turn?.prompt,
          risk: risk && risk.kind !== "ignored" ? risk.reason : undefined,
        },
        // Commands that delete gitignored files get a deep snapshot that includes them.
        { deep: risk?.kind === "ignored" || deletesIgnored(store, command, root, cwd) },
      );
      if (created && Math.random() < 0.02) {
        store.prune({ maxAgeDays: config.keepDays, maxCount: config.keepCount });
      }
      if (risk && risk.kind !== "ignored") {
        return { ...warnOutput(agent, risk, config.blockRisky), snapshotId: snapshot.id };
      }
      return { stdout: "", exitCode: 0, snapshotId: snapshot.id };
    }

    if (TURN_EVENTS.has(event)) {
      const prompt = str(input.prompt);
      store.ensure();
      const short = prompt ? oneLine(prompt, 120) : undefined;
      const turnId = store.startTurn(session, short);
      const { snapshot } = store.snapshot({
        kind: "auto",
        agent,
        event,
        detail: short ? `you: ${short}` : "new turn",
        session: input.session_id,
        turnId,
        turn: short,
      });
      return { stdout: "", exitCode: 0, snapshotId: snapshot.id };
    }
    return { stdout: "", exitCode: 0 };
  } catch (err) {
    logError(err);
    return { stdout: "", exitCode: 0 };
  }
}
