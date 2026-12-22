import { createInterface } from "node:readline";
import { cmdDiff, cmdFind, cmdList, cmdRedo, cmdUndo, type Out } from "./commands.js";
import { UserError } from "./timeline.js";
import { VERSION } from "./version.js";

const SUPPORTED = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
  run: (args: Record<string, unknown>, cwd: string, out: Out) => void;
}

const cwdProp = {
  cwd: { type: "string", description: "Project folder. Defaults to the folder the agent runs in." },
};

const TOOLS: Tool[] = [
  {
    name: "unwreck_timeline",
    description:
      "List the snapshots unwreck took before each file-changing tool call in this project, newest first, with what changed after each one. Use it to find the step to go back to after a mistake (deleted or broken files).",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "How many steps (default 20)",
        },
        ...cwdProp,
      },
    },
    annotations: { title: "Show unwreck timeline", readOnlyHint: true, openWorldHint: false },
    run: (a, cwd, out) => cmdList(cwd, out, { limit: num(a.limit, 20), all: false, json: false }),
  },
  {
    name: "unwreck_diff",
    description:
      "Show what changed in the project since a step of the unwreck timeline (1 = newest).",
    inputSchema: {
      type: "object",
      properties: {
        step: { type: "integer", minimum: 1 },
        stat: { type: "boolean", description: "Only file names and line counts" },
        paths: { type: "array", items: { type: "string" } },
        ...cwdProp,
      },
      required: ["step"],
    },
    annotations: {
      title: "Show changes since a snapshot",
      readOnlyHint: true,
      openWorldHint: false,
    },
    run: (a, cwd, out) =>
      cmdDiff(cwd, out, {
        step: String(num(a.step, 1)),
        stat: a.stat === true,
        paths: strs(a.paths),
      }),
  },
  {
    name: "unwreck_undo",
    description:
      "Restore project files to how they were at a step of the unwreck timeline. Without arguments it goes back one step. With turn=true it undoes everything changed since the user's last message. Optionally limit to some paths. The current state is saved first, so unwreck_redo can reverse this. Only restores local files, never databases or remote changes.",
    inputSchema: {
      type: "object",
      properties: {
        step: { type: "integer", minimum: 1, description: "Step number from unwreck_timeline" },
        turn: {
          type: "boolean",
          description: "Undo everything since the start of the latest turn",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Only restore these files or folders",
        },
        ...cwdProp,
      },
    },
    annotations: {
      title: "Undo file changes",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    run: (a, cwd, out) =>
      cmdUndo(cwd, out, {
        step: a.step === undefined ? undefined : String(num(a.step, 1)),
        turn: a.turn === true,
        paths: strs(a.paths),
        dryRun: false,
      }),
  },
  {
    name: "unwreck_redo",
    description: "Reverse the last unwreck undo.",
    inputSchema: { type: "object", properties: { ...cwdProp } },
    annotations: {
      title: "Redo",
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    run: (_a, cwd, out) => cmdRedo(cwd, out),
  },
  {
    name: "unwreck_find_deleted",
    description:
      "Find files that were deleted at some point and that unwreck can bring back. Set restore=true to bring them back.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Part of the path, or a glob like *.ts" },
        restore: { type: "boolean" },
        ...cwdProp,
      },
    },
    annotations: {
      title: "Find deleted files",
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: (a, cwd, out) =>
      cmdFind(cwd, out, {
        pattern: typeof a.pattern === "string" ? a.pattern : "",
        restore: a.restore === true,
        json: false,
      }),
  },
];

function num(v: unknown, def: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number.parseInt(v, 10) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}

function strs(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

interface Request {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/** Handle one JSON-RPC message. Returns the response, or null for notifications. */
export function handleMessage(msg: Request, baseCwd: string): Record<string, unknown> | null {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
  const fail = (code: number, message: string) => ({
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: { code, message },
  });
  const isNotification = msg.id === undefined || msg.id === null;

  switch (msg.method) {
    case "initialize": {
      const asked =
        typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      return reply({
        protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "unwreck", title: "unwreck", version: VERSION },
        instructions:
          "unwreck snapshots this project before every file-changing tool call. If you deleted or broke files by mistake, call unwreck_timeline, then unwreck_undo with the right step, and tell the user what you restored.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: TOOLS.map(({ run: _run, ...t }) => t),
      });
    case "tools/call": {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return fail(-32602, `Unknown tool: ${String(name)}`);
      const lines: string[] = [];
      const out: Out = (line = "") => lines.push(line);
      const cwd = typeof args.cwd === "string" && args.cwd ? args.cwd : baseCwd;
      try {
        tool.run(args, cwd, out);
        const text = lines.join("\n");
        return reply({
          content: [
            {
              type: "text",
              text: text.length > 40000 ? `${text.slice(0, 40000)}\n… (truncated)` : text,
            },
          ],
        });
      } catch (err) {
        const message =
          err instanceof UserError ? err.message : err instanceof Error ? err.message : String(err);
        return reply({ content: [{ type: "text", text: message }], isError: true });
      }
    }
    default:
      if (isNotification) return null;
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

/** Run the MCP server on stdin/stdout until stdin closes. */
export function runMcpServer(cwd: string): Promise<void> {
  process.env.NO_COLOR = "1";
  return new Promise((resolveDone) => {
    const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: Request;
      try {
        msg = JSON.parse(line) as Request;
      } catch {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
        );
        return;
      }
      const res = handleMessage(msg, cwd);
      if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
    });
    rl.on("close", () => resolveDone());
  });
}
