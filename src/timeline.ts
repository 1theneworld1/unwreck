import { homedir } from "node:os";
import { sep } from "node:path";
import type { RestoreResult, Snapshot, Store, TreeDiff } from "./store.js";

export class UserError extends Error {}

export interface Entry {
  /** Step number as shown to people (1 = newest). Pre-restore saves have none. */
  n: number | null;
  snap: Snapshot;
  /** What changed right after this point (until the next newer snapshot, or now). */
  after: TreeDiff;
}

export function tildify(p: string): string {
  const home = homedir();
  return p === home || p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p;
}

/** Snapshots people can undo to (the automatic saves made before each restore are hidden). */
export function steps(store: Store): Snapshot[] {
  return store.list().filter((s) => s.meta.kind !== "pre-restore");
}

export function label(s: Snapshot, root: string): string {
  const m = s.meta;
  const who = m.agent === "cli" ? "you" : m.agent;
  let detail = m.detail ?? "";
  if (root && detail.startsWith(root + sep)) detail = detail.slice(root.length + 1);
  const what = m.tool ? `${m.tool}: ${detail}` : detail || m.event;
  return `${who} · ${what}`.trim();
}

export function timeline(store: Store, opts: { all?: boolean; limit?: number } = {}): Entry[] {
  const snaps = opts.all ? store.list() : steps(store);
  if (snaps.length === 0) return [];
  const current = store.currentTree();
  const shown = opts.limit ? snaps.slice(0, opts.limit) : snaps;
  const entries: Entry[] = [];
  let n = 0;
  for (let i = 0; i < shown.length; i++) {
    const snap = shown[i] as Snapshot;
    const newer = i === 0 ? current : (snaps[i - 1] as Snapshot).tree;
    const isRestore = snap.meta.kind === "pre-restore";
    if (!isRestore) n++;
    entries.push({ n: isRestore ? null : n, snap, after: store.diffTrees(snap.tree, newer) });
  }
  return entries;
}

export function changeCount(d: TreeDiff): number {
  return d.added.length + d.modified.length + d.deleted.length;
}

export interface UndoChoice {
  step?: string;
  /** Undo everything since the start of the latest agent turn. */
  turn?: boolean;
  /** Undo everything since the start of the latest agent session. */
  session?: boolean;
  /** Only consider snapshots where these paths differ from now. */
  paths?: string[];
}

/** Decide which snapshot `undo` should go back to. */
export function pickTarget(store: Store, choice: UndoChoice = {}): Snapshot {
  const snaps = steps(store);
  if (snaps.length === 0) throw new UserError("No snapshots yet, so there is nothing to undo.");
  if (choice.step) {
    if (/^\d{1,6}$/.test(choice.step)) {
      const t = snaps[Number.parseInt(choice.step, 10) - 1];
      if (!t)
        throw new UserError(`There is no step ${choice.step}. Run unwreck list to see the steps.`);
      return t;
    }
    const t = store.resolve(choice.step);
    if (!t) throw new UserError(`No snapshot matches "${choice.step}".`);
    return t;
  }
  const current = store.currentTree();
  const paths = choice.paths ?? [];
  const extraCache = new Map<string, boolean>();
  const extraDiffers = (s: Snapshot): boolean => {
    const extra = extraTreeFor(store, s);
    if (!extra) return false;
    const key = `${extra}:${paths.join("\0")}`;
    if (!extraCache.has(key)) extraCache.set(key, store.extraChanges(extra, paths).length > 0);
    return extraCache.get(key) === true;
  };
  const differs = (s: Snapshot) =>
    (paths.length > 0
      ? changeCount(store.diffTrees(current, s.tree, paths)) > 0
      : s.tree !== current) || extraDiffers(s);

  if (choice.turn || choice.session) {
    const key = choice.turn ? "turnId" : "session";
    const idx = snaps.findIndex((s) => !differs(s));
    // If we're sitting exactly at the start of a group already, look one group further back.
    let from = 0;
    if (idx >= 0) {
      const here = snaps[idx] as Snapshot;
      const groupId = here.meta[key];
      const older = snaps.slice(idx + 1);
      const isGroupStart = !older.some((s) => groupId && s.meta[key] === groupId);
      from = isGroupStart ? idx + 1 : idx;
    }
    for (let i = from; i < snaps.length; i++) {
      const groupId = (snaps[i] as Snapshot).meta[key];
      if (!groupId) continue;
      let start = i;
      for (let j = i + 1; j < snaps.length && (snaps[j] as Snapshot).meta[key] === groupId; j++)
        start = j;
      const target = snaps[start] as Snapshot;
      if (differs(target)) return target;
      i = start;
    }
    throw new UserError(
      choice.turn
        ? "No earlier agent turn with changes to undo. (Turns are recorded from the moment unwreck was set up.)"
        : "No earlier agent session with changes to undo.",
    );
  }

  const idx = paths.length === 0 ? snaps.findIndex((s) => !differs(s)) : -1;
  const from = idx >= 0 ? idx + 1 : 0;
  const t = snaps.slice(from).find(differs);
  if (!t) {
    throw new UserError(
      paths.length > 0
        ? `No snapshot has a different version of ${paths.join(", ")}.`
        : "Nothing to undo: your files already match the oldest snapshot.",
    );
  }
  return t;
}

export interface GitMove {
  branch?: string;
  from: string;
  to: string;
}

export interface UndoOutcome extends RestoreResult {
  target: Snapshot;
  /** Set when the project's own branch moved since the snapshot (commits or a reset). */
  gitMoved?: GitMove;
}

export function undo(
  store: Store,
  target: Snapshot,
  paths: string[] = [],
  via = "undo",
): UndoOutcome {
  const res = store.restore(target, paths, via, extraTreeFor(store, target));
  const out: UndoOutcome = { ...res, target };
  const then = target.meta.git;
  const now = store.gitInfo();
  if (then && now && then.head !== now.head) {
    out.gitMoved = { branch: now.branch, from: then.head, to: now.head };
  }
  return out;
}

export interface FileVersion {
  n: number;
  snap: Snapshot;
  /** Blob id, or null when the file did not exist at that point. */
  blob: string | null;
}

/** Versions of one file across the timeline, newest first, keeping only points where it changed. */
export function fileHistory(store: Store, path: string, limit = 200): FileVersion[] {
  const snaps = steps(store).slice(0, limit);
  const out: FileVersion[] = [];
  let prev: string | null | undefined;
  snaps.forEach((snap, i) => {
    const blob = store.blobAt(snap.tree, path);
    if (blob !== prev) out.push({ n: i + 1, snap, blob });
    prev = blob;
  });
  return out;
}

export interface DeletedFile {
  path: string;
  /** Step number of the newest snapshot that still has the file. */
  n: number;
  snap: Snapshot;
}

/** Files that existed in some snapshot but are gone now. */
export function findDeleted(store: Store, pattern = "", limit = 500): DeletedFile[] {
  const snaps = steps(store).slice(0, limit);
  if (snaps.length === 0) return [];
  const current = store.currentTree();
  const seen = new Map<string, DeletedFile>();
  const needle = pattern.toLowerCase();
  const match = (p: string) => !needle || p.toLowerCase().includes(needle) || globMatch(pattern, p);
  for (let i = 0; i < snaps.length; i++) {
    const snap = snaps[i] as Snapshot;
    const newer = i === 0 ? current : (snaps[i - 1] as Snapshot).tree;
    for (const p of store.diffTrees(snap.tree, newer).deleted) {
      if (!seen.has(p) && match(p)) seen.set(p, { path: p, n: i + 1, snap });
    }
  }
  if (seen.size === 0) return [];
  const now = new Set(store.paths(current));
  return [...seen.values()].filter((d) => !now.has(d.path));
}

function globMatch(glob: string, p: string): boolean {
  if (!/[*?]/.test(glob)) return false;
  const re = new RegExp(
    `^${glob
      .split("")
      .map((ch) => {
        if (ch === "*") return "[^/]*";
        if (ch === "?") return "[^/]";
        return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      })
      .join("")
      .replace(/\[\^\/\]\*\[\^\/\]\*/g, ".*")}$`,
  );
  return re.test(p) || re.test(p.split("/").pop() ?? "");
}

export interface Stats {
  snapshots: number;
  restores: number;
  risky: number;
  byAgent: Record<string, number>;
  oldest?: number;
  newest?: number;
  bytes: number;
}

export function stats(store: Store): Stats {
  const all = store.list();
  const byAgent: Record<string, number> = {};
  let risky = 0;
  let restores = 0;
  for (const s of all) {
    if (s.meta.kind === "pre-restore") {
      restores++;
      continue;
    }
    byAgent[s.meta.agent] = (byAgent[s.meta.agent] ?? 0) + 1;
    if (s.meta.risk) risky++;
  }
  return {
    snapshots: all.length - restores,
    restores,
    risky,
    byAgent,
    newest: all[0]?.meta.time,
    oldest: all[all.length - 1]?.meta.time,
    bytes: store.exists ? store.sizeBytes() : 0,
  };
}

/**
 * Gitignored files saved for a point in time: the target's own deep snapshot, or else the first deep
 * snapshot taken after it (it holds the ignored files as they still were at the target).
 */
export function extraTreeFor(store: Store, target: Snapshot): string | undefined {
  if (target.meta.extraTree || target.meta.kind === "pre-restore") return target.meta.extraTree;
  const all = steps(store);
  const idx = all.findIndex((s) => s.id === target.id);
  for (let i = idx - 1; i >= 0; i--) {
    const extra = (all[i] as Snapshot).meta.extraTree;
    if (extra) return extra;
  }
  return undefined;
}
