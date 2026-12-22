import { spawn } from "node:child_process";
import { existsSync, type FSWatcher, readdirSync, watch } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { CONFIG_KEYS, configPath, readConfig, writeConfigValue } from "./config.js";
import { GitError } from "./git.js";
import { AGENTS, type AgentName } from "./hook.js";
import {
  type AgentTarget,
  agentTargets,
  hasOurHooks,
  installedCommandPaths,
  installHooks,
  installMcp,
  installRuntime,
  uninstallHooks,
  uninstallMcp,
} from "./install.js";
import { canonicalPath, findProjectRoot, isTooBroad, unwreckHome } from "./paths.js";
import { type Snapshot, Store, type TreeDiff } from "./store.js";
import {
  changeCount,
  fileHistory,
  findDeleted,
  label,
  pickTarget,
  stats,
  steps,
  tildify,
  timeline,
  type UndoChoice,
  type UndoOutcome,
  UserError,
  undo,
} from "./timeline.js";
import { ago, bytes, c, plural, truncate } from "./ui.js";

export { UserError };
export type Out = (line?: string) => void;

export function openStore(cwd: string): Store {
  const root = findProjectRoot(cwd);
  return new Store(root, { maxFileBytes: readConfig().maxFileBytes });
}

function summary(d: TreeDiff): string {
  const parts: string[] = [];
  if (d.added.length) parts.push(c.green(`+${d.added.length}`));
  if (d.modified.length) parts.push(c.yellow(`~${d.modified.length}`));
  if (d.deleted.length) parts.push(c.red(`-${d.deleted.length}`));
  return parts.length ? parts.join(" ") : c.dim("no change");
}

function snapJson(s: Snapshot, root: string) {
  return {
    id: s.id,
    time: new Date(s.meta.time).toISOString(),
    kind: s.meta.kind,
    agent: s.meta.agent,
    tool: s.meta.tool ?? null,
    detail: s.meta.detail ?? null,
    label: label(s, root),
    session: s.meta.session ?? null,
    turnId: s.meta.turnId ?? null,
    turn: s.meta.turn ?? null,
    risk: s.meta.risk ?? null,
    git: s.meta.git ?? null,
    savedIgnoredFiles: s.meta.extraCount ?? 0,
  };
}

export function cmdList(
  cwd: string,
  out: Out,
  opts: { limit: number; all: boolean; json: boolean },
): void {
  const store = openStore(cwd);
  const entries = timeline(store, { all: opts.all, limit: opts.limit });
  if (opts.json) {
    out(
      JSON.stringify(
        {
          root: store.root,
          steps: entries.map((e) => ({
            step: e.n,
            ...snapJson(e.snap, store.root),
            after: { added: e.after.added, modified: e.after.modified, deleted: e.after.deleted },
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (entries.length === 0) {
    out(`No snapshots yet for ${tildify(store.root)}.`);
    out(`Run ${c.bold("unwreck init")} once, then use your agent as usual.`);
    return;
  }
  const total = opts.all ? store.list().length : steps(store).length;
  out(`${c.bold(`Timeline for ${tildify(store.root)}`)} ${c.dim("(newest first)")}`);
  const width = Math.min(60, Math.max(20, ...entries.map((e) => label(e.snap, store.root).length)));
  let lastTurn: string | undefined;
  for (const e of entries) {
    const s = e.snap;
    const turnKey = s.meta.turnId;
    if (turnKey && turnKey !== lastTurn && s.meta.turn) {
      out(c.dim(`  ┄ turn: “${truncate(s.meta.turn, 90)}”`));
    }
    lastTurn = turnKey;
    const num = e.n === null ? c.dim("  r") : c.bold(String(e.n).padStart(3));
    const mark = s.meta.risk ? c.red(" ⚠ ") : s.meta.extraCount ? c.cyan(" ◆ ") : "   ";
    const text = truncate(label(s, store.root), width).padEnd(width);
    out(
      `${num}  ${c.dim(ago(s.meta.time).padEnd(10))}${s.id.slice(0, 7)}${mark}${text}  ${summary(e.after)}`,
    );
    if (s.meta.risk) out(`     ${c.red(`⚠ ${s.meta.risk}: unwreck can't undo that part`)}`);
    if (s.meta.extraCount) {
      out(
        `     ${c.cyan(`◆ also saved ${plural(s.meta.extraCount, "gitignored file")} before this command`)}`,
      );
    }
  }
  if (total > entries.length)
    out(c.dim(`  … ${total - entries.length} older (use -n to show more)`));
  out();
  out(c.dim("The last column is what changed right after each point: +added ~modified -deleted."));
  out(
    c.dim(
      `${c.bold("unwreck undo")} goes back one step · ${c.bold("undo --turn")} undoes the agent's whole last reply · ${c.bold("unwreck pick")} to browse`,
    ),
  );
}

function reportUndo(
  out: Out,
  store: Store,
  o: UndoOutcome,
  verb: "undo" | "redo" | "restore",
): void {
  const touched = o.written.length + o.deleted.length + o.extraWritten.length;
  if (touched === 0) {
    out("Your files already match that point. Nothing changed.");
    return;
  }
  const head =
    verb === "redo"
      ? `Redone: your files are back to how they were before your last undo ${c.dim(`(${ago(o.target.meta.time)})`)}`
      : `Back to before ${c.bold(truncate(label(o.target, store.root), 80))} ${c.dim(`(${ago(o.target.meta.time)}, ${o.target.id.slice(0, 7)})`)}`;
  out(`${c.green("✓")} ${head}`);
  const parts: string[] = [];
  if (o.written.length) parts.push(`restored ${plural(o.written.length, "file")}`);
  if (o.deleted.length)
    parts.push(`removed ${plural(o.deleted.length, "file")} that weren't there before`);
  if (o.extraWritten.length)
    parts.push(`brought back ${plural(o.extraWritten.length, "gitignored file")}`);
  out(`  ${parts.join(", ")}`);
  const sample = [
    ...o.written.map((p) => c.green(`  ↺ ${p}`)),
    ...o.extraWritten.map((p) => c.cyan(`  ↺ ${p}`)),
    ...o.deleted.map((p) => c.red(`  ✕ ${p}`)),
  ];
  for (const line of sample.slice(0, 12)) out(line);
  if (sample.length > 12) out(c.dim(`  … and ${sample.length - 12} more`));
  if (o.keptIgnored.length) {
    out(
      c.dim(
        `  kept ${plural(o.keptIgnored.length, "gitignored file")} that appeared since (unwreck never deletes ignored files)`,
      ),
    );
  }
  if (o.gitMoved) {
    const b = o.gitMoved.branch ? `Your branch ${c.bold(o.gitMoved.branch)}` : "HEAD";
    out(
      c.yellow(
        `  ${b} moved since then (${o.gitMoved.from.slice(0, 7)} → ${o.gitMoved.to.slice(0, 7)}). Your files are restored; to move the branch back too: ${c.bold(`git reset ${o.gitMoved.from.slice(0, 12)}`)}`,
      ),
    );
  }
  if (verb !== "redo") {
    out(c.dim(`  Changed your mind? ${c.bold("unwreck redo")} puts it back.`));
  }
}

export function cmdUndo(
  cwd: string,
  out: Out,
  opts: UndoChoice & { paths: string[]; dryRun: boolean; json?: boolean },
): void {
  const store = openStore(cwd);
  const paths = opts.paths.map((p) => store.toRootRelative(cwd, p)).filter((p) => p !== ".");
  const target = pickTarget(store, { ...opts, paths: opts.step ? [] : paths });
  if (opts.dryRun) {
    const diff = store.diffTrees(store.currentTree(), target.tree, paths);
    if (opts.json) {
      out(
        JSON.stringify(
          {
            target: snapJson(target, store.root),
            restore: [...diff.added, ...diff.modified],
            remove: diff.deleted,
          },
          null,
          2,
        ),
      );
      return;
    }
    out(
      `Dry run: undo to ${target.id.slice(0, 7)} (${ago(target.meta.time)}, before: ${label(target, store.root)}) would`,
    );
    out(
      `  restore ${plural(diff.added.length + diff.modified.length, "file")} and remove ${plural(diff.deleted.length, "file")}.`,
    );
    for (const p of [...diff.added, ...diff.modified].slice(0, 20)) out(c.green(`  ↺ ${p}`));
    for (const p of diff.deleted.slice(0, 20)) out(c.red(`  ✕ ${p}`));
    return;
  }
  const o = undo(store, target, paths, "undo");
  if (opts.json) {
    out(
      JSON.stringify(
        {
          target: snapJson(target, store.root),
          restored: o.written,
          removed: o.deleted,
          restoredIgnored: o.extraWritten,
          keptIgnored: o.keptIgnored,
          gitMoved: o.gitMoved ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }
  reportUndo(out, store, o, paths.length ? "restore" : "undo");
}

export function cmdRedo(cwd: string, out: Out): void {
  const store = openStore(cwd);
  const last = store.list().find((s) => s.meta.kind === "pre-restore");
  if (!last)
    throw new UserError("Nothing to redo: you haven't run unwreck undo in this project yet.");
  reportUndo(out, store, undo(store, last, [], "redo"), "redo");
}

export function cmdDiff(
  cwd: string,
  out: Out,
  opts: { step?: string; stat: boolean; paths: string[] },
): void {
  const store = openStore(cwd);
  const snaps = steps(store);
  if (snaps.length === 0) throw new UserError("No snapshots yet.");
  const target = opts.step ? pickTarget(store, { step: opts.step }) : (snaps[0] as Snapshot);
  const current = store.currentTree();
  const paths = opts.paths.map((p) => store.toRootRelative(cwd, p)).filter((p) => p !== ".");
  const text = store.patch(target.tree, current, { stat: opts.stat, paths });
  if (!text.trim()) {
    out(`No changes since ${target.id.slice(0, 7)} (${ago(target.meta.time)}).`);
    return;
  }
  out(
    c.dim(
      `Changes since ${target.id.slice(0, 7)} (${ago(target.meta.time)}, before: ${truncate(label(target, store.root), 80)})`,
    ),
  );
  out(text);
}

export function cmdLog(cwd: string, out: Out, opts: { path: string; json: boolean }): void {
  const store = openStore(cwd);
  const rel = store.toRootRelative(cwd, opts.path);
  const versions = fileHistory(store, rel);
  if (opts.json) {
    out(
      JSON.stringify(
        {
          path: rel,
          versions: versions.map((v) => ({
            step: v.n,
            exists: v.blob !== null,
            blob: v.blob,
            ...snapJson(v.snap, store.root),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (versions.length === 0 || versions.every((v) => v.blob === null)) {
    out(`unwreck has no saved version of ${rel}.`);
    return;
  }
  out(`${c.bold(`History of ${rel}`)} ${c.dim("(newest first, only points where it changed)")}`);
  for (const v of versions) {
    const state = v.blob === null ? c.red("missing") : c.green(v.blob.slice(0, 7));
    out(
      `${c.bold(String(v.n).padStart(3))}  ${c.dim(ago(v.snap.meta.time).padEnd(10))}${state.padEnd(7)}  ${truncate(label(v.snap, store.root), 70)}`,
    );
  }
  out();
  out(
    c.dim(
      `${c.bold(`unwreck show <n> ${rel}`)} prints a version · ${c.bold(`unwreck restore ${rel} --from <n>`)} brings it back`,
    ),
  );
}

export function cmdShow(
  cwd: string,
  out: Out,
  opts: { step: string; path: string },
  write: (b: Buffer) => void,
): void {
  const store = openStore(cwd);
  const target = pickTarget(store, { step: opts.step });
  const rel = store.toRootRelative(cwd, opts.path);
  const content =
    store.readFile(target.tree, rel) ??
    (target.meta.extraTree ? store.readFile(target.meta.extraTree, rel) : null);
  if (!content) throw new UserError(`${rel} isn't in step ${opts.step}.`);
  write(content);
  void out;
}

export function cmdRestore(
  cwd: string,
  out: Out,
  opts: { paths: string[]; from?: string; json: boolean },
): void {
  if (opts.paths.length === 0)
    throw new UserError("Which files? Usage: unwreck restore <path...> [--from <n>]");
  cmdUndo(cwd, out, { step: opts.from, paths: opts.paths, dryRun: false, json: opts.json });
}

export function cmdFind(
  cwd: string,
  out: Out,
  opts: { pattern: string; restore: boolean; json: boolean },
): void {
  const store = openStore(cwd);
  const found = findDeleted(store, opts.pattern);
  if (opts.restore && found.length > 0) {
    let restored = 0;
    // Group by snapshot so each restore is one operation.
    const bySnap = new Map<string, { snap: Snapshot; paths: string[] }>();
    for (const f of found) {
      const g = bySnap.get(f.snap.id) ?? { snap: f.snap, paths: [] };
      g.paths.push(f.path);
      bySnap.set(f.snap.id, g);
    }
    for (const g of bySnap.values())
      restored += store.restore(g.snap, g.paths, "find").written.length;
    if (opts.json) {
      out(JSON.stringify({ restored: found.map((f) => f.path) }, null, 2));
      return;
    }
    out(`${c.green("✓")} brought back ${plural(restored, "deleted file")}`);
    for (const f of found.slice(0, 20)) out(c.green(`  ↺ ${f.path}`));
    out(c.dim(`  Changed your mind? ${c.bold("unwreck redo")} reverses the last restore.`));
    return;
  }
  if (opts.json) {
    out(
      JSON.stringify(
        {
          deleted: found.map((f) => ({ path: f.path, step: f.n, ...snapJson(f.snap, store.root) })),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (found.length === 0) {
    out(
      opts.pattern
        ? `No deleted files matching "${opts.pattern}" in the timeline.`
        : "No deleted files in the timeline.",
    );
    return;
  }
  out(
    c.bold(
      `Deleted files unwreck can bring back${opts.pattern ? ` (matching "${opts.pattern}")` : ""}:`,
    ),
  );
  for (const f of found.slice(0, 50)) {
    out(
      `  ${c.red("✕")} ${f.path}  ${c.dim(`last seen at step ${f.n}, ${ago(f.snap.meta.time)}`)}`,
    );
  }
  if (found.length > 50) out(c.dim(`  … and ${found.length - 50} more`));
  out();
  out(
    c.dim(
      `${c.bold(`unwreck find ${opts.pattern ? `${opts.pattern} ` : ""}--restore`)} brings them all back.`,
    ),
  );
}

export function cmdExport(cwd: string, out: Out, opts: { step: string; dir: string }): void {
  const store = openStore(cwd);
  const target = pickTarget(store, { step: opts.step });
  const dest = canonicalPath(resolve(cwd, opts.dir));
  if (dest === store.root || dest.startsWith(store.root + sep)) {
    throw new UserError(
      "Export to a folder outside the project, so the copy doesn't mix with your files.",
    );
  }
  if (existsSync(dest) && readdirSync(dest).length > 0)
    throw new UserError(`${dest} is not empty.`);
  const n = store.exportTo(target, dest);
  out(
    `${c.green("✓")} copied step ${opts.step} (${plural(n, "file")}) to ${dest}. Your project was not touched.`,
  );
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

export function cmdStats(cwd: string, out: Out, opts: { json: boolean }): void {
  const store = openStore(cwd);
  const s = stats(store);
  if (opts.json) {
    out(JSON.stringify({ root: store.root, ...s }, null, 2));
    return;
  }
  out(c.bold(`unwreck stats for ${tildify(store.root)}`));
  out(
    `  snapshots        ${s.snapshots}${s.oldest ? c.dim(` (since ${new Date(s.oldest).toISOString().slice(0, 10)})`) : ""}`,
  );
  out(`  undos and redos  ${s.restores}`);
  out(`  risky commands   ${s.risky} flagged`);
  const agents = Object.entries(s.byAgent).sort((a, b) => b[1] - a[1]);
  if (agents.length) out(`  by agent         ${agents.map(([a, n]) => `${a} ${n}`).join(" · ")}`);
  out(`  storage          ${bytes(s.bytes)}`);
}

export function cmdConfig(out: Out, args: string[]): void {
  const [action, key, value] = args;
  const cfg = readConfig();
  if (!action || action === "list") {
    out(c.dim(configPath()));
    for (const k of CONFIG_KEYS) out(`${k} = ${JSON.stringify(cfg[k])}`);
    return;
  }
  if (action === "get" && key) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key))
      throw new UserError(`Unknown setting ${key}. Settings: ${CONFIG_KEYS.join(", ")}`);
    out(JSON.stringify(cfg[key as (typeof CONFIG_KEYS)[number]]));
    return;
  }
  if (action === "set" && key && value !== undefined) {
    try {
      writeConfigValue(key, value);
    } catch (err) {
      throw new UserError(err instanceof Error ? err.message : String(err));
    }
    out(`${c.green("✓")} ${key} = ${value}`);
    return;
  }
  throw new UserError("Usage: unwreck config [list | get <key> | set <key> <value>]");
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
  opts: { agents: string[] | null; project: boolean; mcp: boolean },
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
  if (opts.mcp) {
    for (const r of installMcp(targets, cli, opts.project ? "project" : "user", root)) {
      out(`  ${r.ok ? c.green("✓") : c.yellow("!")} ${r.label.padEnd(12)} ${r.message}`);
    }
  }
  out();
  out(
    `From now on, every time your agent is about to change files, unwreck takes a snapshot (outside your repo, in ${tildify(unwreckHome())}).`,
  );
  out(
    `If something goes wrong:  ${c.bold("unwreck list")}  →  ${c.bold("unwreck undo")}   (or ${c.bold("unwreck pick")} to browse)`,
  );
  if (!opts.mcp)
    out(
      c.dim(
        `Tip: ${c.bold("unwreck init --mcp")} also lets your agent look at the timeline and undo its own mistakes.`,
      ),
    );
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
  const mcp = uninstallMcp(targets, root);
  for (const m of mcp) out(`${c.green("✓")} removed unwreck's MCP server from ${m}`);
  if (!changes.some((ch) => ch.action === "removed") && mcp.length === 0)
    out("No unwreck hooks were installed.");
  out(c.dim(`Your snapshots are still in ${unwreckHome()}. Delete that folder to remove them.`));
}

export function cmdStatus(cwd: string, out: Out, opts: { json: boolean }): void {
  const root = findProjectRoot(cwd);
  const store = new Store(root);
  const cfg = readConfig();
  const agents = (["user", "project"] as const).flatMap((scope) =>
    agentTargets(scope, root).map((t) => {
      const hooked = hasOurHooks(t.file);
      const missing = hooked ? installedCommandPaths(t.file).filter((p) => !existsSync(p)) : [];
      return {
        scope,
        agent: t.agent,
        label: t.label,
        file: t.file,
        detected: t.detected,
        hooked,
        ok: hooked && missing.length === 0,
        missing,
      };
    }),
  );
  const snaps = store.list();
  if (opts.json) {
    out(
      JSON.stringify(
        {
          dataFolder: unwreckHome(),
          config: cfg,
          agents,
          project: {
            root,
            tooBroad: isTooBroad(root),
            snapshots: snaps.length,
            latest: snaps[0] ? new Date(snaps[0].meta.time).toISOString() : null,
            bytes: store.exists ? store.sizeBytes() : 0,
          },
        },
        null,
        2,
      ),
    );
    return;
  }
  out(c.bold("unwreck status"));
  out(`  data folder   ${unwreckHome()}`);
  out(
    `  config        ${existsSync(configPath()) ? configPath() : c.dim("defaults (no config.json)")}`,
  );
  out(
    `  blockRisky    ${cfg.blockRisky ? "on (risky commands are denied)" : "off (risky commands are flagged)"}`,
  );
  out();
  out(c.bold("Agents"));
  for (const a of agents) {
    if (!a.hooked) {
      if (a.scope === "user")
        out(
          `  ${c.dim("·")} ${a.label.padEnd(12)} ${c.dim(a.detected ? "found, not hooked" : "not found")}`,
        );
      continue;
    }
    out(
      `  ${a.ok ? c.green("✓") : c.red("✗")} ${a.label.padEnd(12)} hooked (${a.scope})  ${c.dim(a.file)}${a.ok ? "" : c.red(`\n      missing: ${a.missing.join(", ")} — run unwreck init again`)}`,
    );
  }
  out();
  out(c.bold("This project"));
  out(
    `  root          ${root}${isTooBroad(root) ? c.red("  (too broad: unwreck skips this folder)") : ""}`,
  );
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
  const session = `run-${Date.now().toString(36)}`;
  const snap = (event: string) => {
    try {
      store.snapshot({
        kind: "watch",
        agent: "run",
        event,
        detail: truncate(name, 120),
        session,
        turnId: session,
        turn: truncate(name, 120),
      });
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
    }
  };
  snap("start");
  out(c.dim(`unwreck: watching ${tildify(store.root)} while "${truncate(name, 60)}" runs`));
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

export { changeCount };
