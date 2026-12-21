#!/usr/bin/env node
import { readFileSync } from "node:fs";
import {
  cmdDiff,
  cmdHookFor,
  cmdInit,
  cmdList,
  cmdPrune,
  cmdRedo,
  cmdRun,
  cmdSnap,
  cmdStatus,
  cmdUndo,
  cmdUninstall,
  type Out,
  UserError,
} from "./commands.js";
import { GitError } from "./git.js";
import { handleHook } from "./hook.js";
import { c } from "./ui.js";
import { REPO_URL, VERSION } from "./version.js";

const HELP = `${c.bold("unwreck")} ${VERSION}: Ctrl-Z for AI coding agents

${c.bold("Setup")}
  unwreck init [--agent claude,codex,gemini] [--project]
                         hook into the agents on this machine (or only this project)
  unwreck uninstall      remove the hooks (your snapshots stay)
  unwreck status         what is hooked, where snapshots live, how much space they use

${c.bold("When something went wrong")}
  unwreck list [-n 20] [--all]   timeline of snapshots, newest first
  unwreck undo                   go back one step (run again to go further)
  unwreck undo <n> [-- paths]    jump to step n, optionally only for some files
  unwreck undo --dry-run         show what undo would change
  unwreck redo                   undo the last undo
  unwreck diff [n] [--stat]      what changed since step n (default: the latest)

${c.bold("Other")}
  unwreck snap [-m "note"]       take a snapshot by hand
  unwreck run -- <command>       watch any agent that has no hooks (aider, scripts, ...)
  unwreck prune [--days 30] [--keep 2000]

Snapshots are stored outside your project, never in your .git, and only on this machine.
Docs: ${REPO_URL}`;

interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
  rest: string[];
}

function parse(argv: string[], withValue: Set<string>): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  let rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--") {
      rest = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      if (v !== undefined) flags.set(k, v);
      else if (withValue.has(k) && i + 1 < argv.length) flags.set(k, argv[++i] as string);
      else flags.set(k, true);
    } else if (a.startsWith("-") && a.length === 2) {
      const k = a.slice(1);
      if (withValue.has(k) && i + 1 < argv.length) flags.set(k, argv[++i] as string);
      else flags.set(k, true);
    } else {
      positional.push(a);
    }
  }
  return { positional, flags, rest };
}

function listFlag(v: string | true | undefined): string[] | null {
  if (typeof v !== "string") return null;
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function num(v: string | true | undefined, def: number): number {
  if (typeof v !== "string") return def;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) throw new UserError(`Expected a positive number, got "${v}".`);
  return n;
}

async function main(argv: string[]): Promise<number> {
  const out: Out = (line = "") => process.stdout.write(`${line}\n`);
  const [command, ...args] = argv;
  const cwd = process.cwd();

  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      out(HELP);
      return 0;
    case "--version":
    case "-v":
    case "version":
      out(VERSION);
      return 0;
    case "hook": {
      const p = parse(args, new Set(["agent"]));
      const agent = cmdHookFor(String(p.flags.get("agent") ?? ""));
      let input = "";
      try {
        input = readFileSync(0, "utf8");
      } catch {
        input = "";
      }
      const res = handleHook(agent, input);
      if (res.stdout) process.stdout.write(res.stdout);
      return res.exitCode;
    }
    case "init": {
      const p = parse(args, new Set(["agent"]));
      cmdInit(cwd, out, {
        agents: listFlag(p.flags.get("agent")),
        project: p.flags.has("project"),
      });
      return 0;
    }
    case "uninstall": {
      const p = parse(args, new Set(["agent"]));
      cmdUninstall(cwd, out, {
        agents: listFlag(p.flags.get("agent")),
        project: p.flags.has("project"),
      });
      return 0;
    }
    case "list":
    case "ls":
    case "log": {
      const p = parse(args, new Set(["n"]));
      cmdList(cwd, out, { limit: num(p.flags.get("n"), 20), all: p.flags.has("all") });
      return 0;
    }
    case "undo": {
      const p = parse(args, new Set());
      cmdUndo(cwd, out, {
        step: p.positional[0],
        paths: [...p.positional.slice(1), ...p.rest],
        dryRun: p.flags.has("dry-run"),
      });
      return 0;
    }
    case "redo":
      cmdRedo(cwd, out);
      return 0;
    case "diff": {
      const p = parse(args, new Set());
      cmdDiff(cwd, out, { step: p.positional[0], stat: p.flags.has("stat"), paths: p.rest });
      return 0;
    }
    case "snap":
    case "snapshot": {
      const p = parse(args, new Set(["m", "message"]));
      const m = p.flags.get("m") ?? p.flags.get("message");
      cmdSnap(cwd, out, typeof m === "string" ? m : undefined);
      return 0;
    }
    case "run":
      return cmdRun(cwd, out, args[0] === "--" ? args.slice(1) : args);
    case "status":
    case "doctor":
      cmdStatus(cwd, out);
      return 0;
    case "prune": {
      const p = parse(args, new Set(["days", "keep"]));
      cmdPrune(cwd, out, {
        days: num(p.flags.get("days"), 30),
        keep: num(p.flags.get("keep"), 2000),
      });
      return 0;
    }
    default:
      throw new UserError(`Unknown command "${command}". Run unwreck --help.`);
  }
}

process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof UserError) {
      process.stderr.write(`${c.red("unwreck:")} ${err.message}\n`);
      process.exitCode = 1;
    } else if (err instanceof GitError) {
      process.stderr.write(`${c.red("unwreck: git error:")} ${err.message}\n`);
      process.exitCode = 1;
    } else {
      process.stderr.write(
        `${c.red("unwreck: unexpected error:")} ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
      process.stderr.write(`Please report it: ${REPO_URL}/issues\n`);
      process.exitCode = 1;
    }
  },
);
