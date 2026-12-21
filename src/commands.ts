import { spawn } from "node:child_process";
import { existsSync, type FSWatcher, watch } from "node:fs";
import { homedir } from "node:os";
import { relative, sep } from "node:path";
import { configPath, readConfig } from "./config.js";
import { GitError } from "./git.js";
import { AGENTS, type AgentName } from "./hook.js";
import {
  type AgentTarget,
  agentTargets,
  hasOurHooks,
  installedCommandPaths,
  installHooks,
  installRuntime,
  uninstallHooks,
} from "./install.js";
import { findProjectRoot, isTooBroad, unwreckHome } from "./paths.js";
import { type Snapshot, Store } from "./store.js";
import { ago, bytes, c, plural, truncate } from "./ui.js";

export type Out = (line?: string) => void;

export class UserError extends Error {}

function openStore(cwd: string): Store {
  const root = findProjectRoot(cwd);
  labelRoot = root;
  return new Store(root, { maxFileBytes: readConfig().maxFileBytes });
}

function tildify(p: string): string {
  const home = homedir();
  return p === home || p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p;
}

function visible(store: Store): Snapshot[] {
  return store.list().filter((s) => s.meta.kind !== "pre-restore");
}

let labelRoot = "";

function label(s: Snapshot): string {
  const m = s.meta;
  const who = m.agent === "cli" ? "you" : m.agent;
  let detail = m.detail ?? "";
  if (labelRoot && detail.startsWith(labelRoot + sep)) detail = detail.slice(labelRoot.length + 1);
  const what = m.tool ? `${m.tool}: ${detail}` : detail || m.event;
  return `${who} · ${what}`.trim();
}

function summary(d: { added: string[]; modified: string[]; deleted: string[] }): string {
  const parts: string[] = [];
  if (d.added.length) parts.push(c.green(`+${d.added.length}`));
  if (d.modified.length) parts.push(c.yellow(`~${d.modified.length}`));
  if (d.deleted.length) parts.push(c.red(`-${d.deleted.length}`));
  return parts.length ? parts.join(" ") : c.dim("no change");
}

export function cmdList(cwd: string, out: Out, opts: { limit: number; all: boolean }): void {
  const store = openStore(cwd);
  const snaps = opts.all ? store.list() : visible(store);
  if (snaps.length === 0) {
    out(`No snapshots yet for ${store.root}.`);
    out(`Run ${c.bold("unwreck init")} once, then use your agent as usual.`);
    return;
  }
  const current = store.currentTree();
  out(`${c.bold(`Timeline for ${tildify(store.root)}`)} ${c.dim("(newest first)")}`);
  const shown = snaps.slice(0, opts.limit);
  const width = Math.min(60, Math.max(20, ...shown.map((s) => label(s).length)));
  let n = 0;
  for (let i = 0; i < shown.length; i++) {
    const s = shown[i] as Snapshot;
    const newer = i === 0 ? current : (snaps[i - 1] as Snapshot).tree;
    const diff = store.diffTrees(s.tree, newer);
    const isRestore = s.meta.kind === "pre-restore";
    if (!isRestore) n++;
    const num = isRestore ? c.dim("  r") : c.bold(String(n).padStart(3));
    const risk = s.meta.risk ? c.red(" ⚠ ") : "   ";
    const text = truncate(label(s), width).padEnd(width);
    out(
      `${num}  ${c.dim(ago(s.meta.time).padEnd(10))}${s.id.slice(0, 7)}${risk}${text}  ${summary(diff)}`,
    );
    if (s.meta.risk) out(`     ${c.red(`⚠ ${s.meta.risk}: unwreck can't undo that part`)}`);
  }
  if (snaps.length > shown.length)
    out(c.dim(`  … ${snaps.length - shown.length} older (use -n to show more)`));
  out();
  out(c.dim("The last column is what changed right after each point: +added ~modified -deleted."));
  out(
    c.dim(
      `${c.bold("unwreck undo")} goes back one step · ${c.bold("unwreck undo <n>")} jumps to step n · ${c.bold("unwreck diff <n>")} shows the changes`,
    ),
  );
}

function pickUndoTarget(store: Store, spec: string | undefined): Snapshot {
  const snaps = visible(store);
  if (snaps.length === 0) throw new UserError("No snapshots yet, so there is nothing to undo.");
  if (spec) {
    if (/^\d{1,6}$/.test(spec)) {
      const t = snaps[Number.parseInt(spec, 10) - 1];
      if (!t) throw new UserError(`There is no step ${spec}. Run unwreck list to see the steps.`);
      return t;
    }
    const t = store.resolve(spec);
    if (!t) throw new UserError(`No snapshot matches "${spec}".`);
    return t;
  }
  const current = store.currentTree();
  const idx = snaps.findIndex((s) => s.tree === current);
  const from = idx >= 0 ? idx + 1 : 0;
  const t = snaps.slice(from).find((s) => s.tree !== current);
  if (!t) throw new UserError("Nothing to undo: your files already match the oldest snapshot.");
  return t;
}

function reportRestore(
  out: Out,
  res: { written: string[]; deleted: string[] },
  headline: string,
): void {
  if (res.written.length + res.deleted.length === 0) {
    out("Your files already match that point. Nothing changed.");
    return;
  }
  out(`${c.green("✓")} ${headline}`);
  const parts: string[] = [];
  if (res.written.length) parts.push(`restored ${plural(res.written.length, "file")}`);
  if (res.deleted.length) {
    parts.push(`removed ${plural(res.deleted.length, "file")} that weren't there before`);
  }
  out(`  ${parts.join(", ")}`);
  const sample = [
    ...res.written.map((p) => c.green(`  ↺ ${p}`)),
    ...res.deleted.map((p) => c.red(`  ✕ ${p}`)),
  ];
  for (const line of sample.slice(0, 12)) out(line);
  if (sample.length > 12) out(c.dim(`  … and ${sample.length - 12} more`));
}

export function cmdUndo(
  cwd: string,
  out: Out,
  opts: { step?: string; paths: string[]; dryRun: boolean },
): void {
  const store = openStore(cwd);
  const target = pickUndoTarget(store, opts.step);
  const paths = opts.paths.map((p) => store.toRootRelative(cwd, p));
  if (opts.dryRun) {
    const diff = store.diffTrees(
      store.currentTree(),
      target.tree,
      paths.filter((p) => p !== "."),
    );
    out(
      `Dry run: undo to ${target.id.slice(0, 7)} (${ago(target.meta.time)}, before: ${label(target)}) would`,
    );
    out(
      `  restore ${plural(diff.added.length + diff.modified.length, "file")} and remove ${plural(diff.deleted.length, "file")}.`,
    );
    for (const p of [...diff.added, ...diff.modified].slice(0, 20)) out(c.green(`  ↺ ${p}`));
    for (const p of diff.deleted.slice(0, 20)) out(c.red(`  ✕ ${p}`));
    return;
  }
  const res = store.restore(target, paths, "undo");
  reportRestore(
    out,
    res,
    `Back to before ${c.bold(truncate(label(target), 80))} ${c.dim(`(${ago(target.meta.time)}, ${target.id.slice(0, 7)})`)}`,
  );
  if (res.written.length + res.deleted.length > 0) {
    out(
      c.dim(
        `  Changed your mind? ${c.bold("unwreck redo")} puts it back. Run ${c.bold("unwreck undo")} again to go further back.`,
      ),
    );
  }
}

export function cmdRedo(cwd: string, out: Out): void {
  const store = openStore(cwd);
  const last = store.list().find((s) => s.meta.kind === "pre-restore");
  if (!last)
    throw new UserError("Nothing to redo: you haven't run unwreck undo in this project yet.");
  const res = store.restore(last, [], "redo");
  reportRestore(
    out,
    res,
    `Redone: your files are back to how they were before your last undo ${c.dim(`(${ago(last.meta.time)})`)}`,
  );
}

export function cmdDiff(
  cwd: string,
  out: Out,
  opts: { step?: string; stat: boolean; paths: string[] },
): void {
  const store = openStore(cwd);
  const snaps = visible(store);
  if (snaps.length === 0) throw new UserError("No snapshots yet.");
  const target = opts.step ? pickUndoTarget(store, opts.step) : (snaps[0] as Snapshot);
  const current = store.currentTree();
  const paths = opts.paths.map((p) => store.toRootRelative(cwd, p)).filter((p) => p !== ".");
  const text = store.patch(target.tree, current, { stat: opts.stat, paths });
  if (!text.trim()) {
    out(`No changes since ${target.id.slice(0, 7)} (${ago(target.meta.time)}).`);
    return;
  }
  out(
    c.dim(
      `Changes since ${target.id.slice(0, 7)} (${ago(target.meta.time)}, before: ${truncate(label(target), 80)})`,
    ),
  );
  out(text);
}

export function cmdSnap(cwd: string, out: Out, message: string | undefined): void {
  const store = openStore(cwd);
  if (isTooBroad(store.root)) {
    throw new UserError(
      `${store.root} is too broad to snapshot. Run unwreck inside a project folder.`,
    );
  }
  const { created, snapshot } = store.snapshot({
    kind: "manual",
    agent: "cli",
    event: "snap",
    detail: message ?? "manual snapshot",
  });
  out(
    created
      ? `${c.green("✓")} Saved snapshot ${snapshot.id.slice(0, 7)}.`
      : `No changes since the last snapshot (${snapshot.id.slice(0, 7)}).`,
  );
}

export function cmdPrune(cwd: string, out: Out, opts: { days: number; keep: number }): void {
  const store = openStore(cwd);
  const n = store.prune({
    maxAgeDays: opts.days,
    maxCount: opts.keep,
    keepMin: Math.min(50, opts.keep),
  });
  out(n ? `Removed ${plural(n, "old snapshot")}.` : "Nothing to prune.");
}

function chooseTargets(
  scope: "user" | "project",
  root: string,
  agents: string[] | null,
): AgentTarget[] {
  const all = agentTargets(scope, root);
  if (agents && agents.length > 0) {
    const bad = agents.filter((a) => !(AGENTS as readonly string[]).includes(a));
    if (bad.length)
      throw new UserError(`Unknown agent: ${bad.join(", ")}. Use: ${AGENTS.join(", ")}.`);
    return all.filter((t) => agents.includes(t.agent));
  }
  return all.filter((t) => t.detected);
}

export function cmdInit(
  cwd: string,
  out: Out,
  opts: { agents: string[] | null; project: boolean },
): void {
  const root = findProjectRoot(cwd);
  const targets = chooseTargets(opts.project ? "project" : "user", root, opts.agents);
  if (targets.length === 0) {
    out("I couldn't find Claude Code, Codex CLI or Gemini CLI on this machine.");
    out(
      `Pick one by hand, e.g. ${c.bold("unwreck init --agent claude")}, or wrap any agent with ${c.bold("unwreck run -- <command>")}.`,
    );
    return;
  }
  const cli = installRuntime();
  const changes = installHooks(targets, cli);
  out(c.bold("unwreck is on."));
  for (const ch of changes) {
    const state = ch.action === "unchanged" ? c.dim("already set up") : c.green("hooked");
    out(`  ${c.green("✓")} ${ch.target.label.padEnd(12)} ${state}  ${c.dim(ch.target.file)}`);
    if (ch.backup) out(c.dim(`      backup of your old settings: ${ch.backup}`));
    if (ch.target.agent === "codex") {
      out(
        c.yellow(
          "      Codex asks you to trust new hooks once: open Codex and run /hooks to review and trust unwreck.",
        ),
      );
    }
  }
  out();
  out(
    `From now on, every time your agent is about to change files, unwreck takes a snapshot (outside your repo, in ${unwreckHome()}).`,
  );
  out(`If something goes wrong:  ${c.bold("unwreck list")}  →  ${c.bold("unwreck undo")}`);
  out(c.dim("Restart any agent session that is already open so it picks up the hooks."));
}

export function cmdUninstall(
  cwd: string,
  out: Out,
  opts: { agents: string[] | null; project: boolean },
): void {
  const root = findProjectRoot(cwd);
  const all = agentTargets(opts.project ? "project" : "user", root);
  const targets = opts.agents?.length ? all.filter((t) => opts.agents?.includes(t.agent)) : all;
  const changes = uninstallHooks(targets);
  for (const ch of changes) {
    if (ch.action === "removed")
      out(`${c.green("✓")} removed unwreck hooks from ${ch.target.label} (${ch.target.file})`);
  }
  if (!changes.some((ch) => ch.action === "removed")) out("No unwreck hooks were installed.");
  out(c.dim(`Your snapshots are still in ${unwreckHome()}. Delete that folder to remove them.`));
}

export function cmdStatus(cwd: string, out: Out): void {
  const root = findProjectRoot(cwd);
  const store = new Store(root);
  out(c.bold("unwreck status"));
  out(`  data folder   ${unwreckHome()}`);
  out(
    `  config        ${existsSync(configPath()) ? configPath() : c.dim("defaults (no config.json)")}`,
  );
  const cfg = readConfig();
  out(
    `  blockRisky    ${cfg.blockRisky ? "on (risky commands are denied)" : "off (risky commands are flagged)"}`,
  );
  out();
  out(c.bold("Agents"));
  for (const scope of ["user", "project"] as const) {
    for (const t of agentTargets(scope, root)) {
      if (!hasOurHooks(t.file)) {
        if (scope === "user")
          out(
            `  ${c.dim("·")} ${t.label.padEnd(12)} ${c.dim(t.detected ? "found, not hooked" : "not found")}`,
          );
        continue;
      }
      const missing = installedCommandPaths(t.file).filter((p) => !existsSync(p));
      const ok = missing.length === 0;
      out(
        `  ${ok ? c.green("✓") : c.red("✗")} ${t.label.padEnd(12)} hooked (${scope})  ${c.dim(t.file)}${ok ? "" : c.red(`\n      missing: ${missing.join(", ")} — run unwreck init again`)}`,
      );
    }
  }
  out();
  out(c.bold("This project"));
  out(
    `  root          ${root}${isTooBroad(root) ? c.red("  (too broad: unwreck skips this folder)") : ""}`,
  );
  const snaps = store.list();
  out(
    `  snapshots     ${snaps.length}${snaps[0] ? c.dim(`, latest ${ago(snaps[0].meta.time)}`) : ""}`,
  );
  if (store.exists) out(`  storage       ${bytes(store.sizeBytes())}  ${c.dim(store.dir)}`);
}

export function cmdHookFor(agent: string): AgentName {
  if (!(AGENTS as readonly string[]).includes(agent)) throw new UserError(`unknown agent ${agent}`);
  return agent as AgentName;
}

/**
 * Wrap any agent or command: snapshot before it starts, after every burst of file changes, and when
 * it exits. Works with agents that have no hook system.
 */
export async function cmdRun(cwd: string, out: Out, argv: string[]): Promise<number> {
  if (argv.length === 0) throw new UserError("Usage: unwreck run -- <command> [args...]");
  const store = openStore(cwd);
  if (isTooBroad(store.root))
    throw new UserError(`${store.root} is too broad to watch. Run inside a project folder.`);
  const name = argv.join(" ");
  const snap = (event: string) => {
    try {
      store.snapshot({ kind: "watch", agent: "run", event, detail: truncate(name, 120) });
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
    }
  };
  snap("start");
  out(c.dim(`unwreck: watching ${store.root} while "${truncate(name, 60)}" runs`));
  let timer: NodeJS.Timeout | null = null;
  let watcher: FSWatcher | null = null;
  try {
    watcher = watch(store.root, { recursive: true }, (_ev, file) => {
      if (!file) return;
      const f = String(file);
      if (f.startsWith(`.git${sep}`) || f === ".git" || f.includes(`node_modules${sep}`)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => snap("change"), 750);
    });
  } catch {
    out(
      c.yellow(
        "unwreck: file watching isn't available here; snapshots are taken only at start and exit.",
      ),
    );
  }
  const [cmd, ...args] = argv as [string, ...string[]];
  const code = await new Promise<number>((resolveCode) => {
    const child = spawn(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
    child.on("error", (err) => {
      out(c.red(`unwreck: could not start ${cmd}: ${err.message}`));
      resolveCode(127);
    });
    child.on("exit", (code, signal) => resolveCode(code ?? (signal ? 1 : 0)));
  });
  if (timer) clearTimeout(timer);
  watcher?.close();
  snap("exit");
  const rel = relative(cwd, store.root) || ".";
  out(c.dim(`unwreck: done. ${c.bold("unwreck list")} shows the timeline for ${rel}.`));
  return code;
}
