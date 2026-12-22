import { spawnSync } from "node:child_process";
import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { assertGitAvailable, type GitEnv, git, gitRaw, projectGit, splitZ } from "./git.js";
import { canonicalPath, findProjectRoot, projectStoreDir } from "./paths.js";

export type SnapshotKind = "auto" | "manual" | "watch" | "pre-restore";

export interface GitInfo {
  /** Commit HEAD pointed to in the project's own repo. */
  head: string;
  /** Branch name, when HEAD is on a branch. */
  branch?: string;
}

export interface SnapshotMeta {
  v: 1;
  /** Milliseconds since the epoch. */
  time: number;
  kind: SnapshotKind;
  /** Which agent triggered it: claude, codex, gemini, run, cli, mcp. */
  agent: string;
  /** Hook event or command that triggered it. */
  event: string;
  /** Tool the agent was about to run (Bash, Edit, apply_patch, run_shell_command, ...). */
  tool?: string;
  /** Short human description: the shell command, the file being edited, a user message. */
  detail?: string;
  session?: string;
  /** Id of the user turn (one prompt and everything the agent did for it). */
  turnId?: string;
  /** The user message of that turn, when known. */
  turn?: string;
  /** Set when the command about to run can change things outside what unwreck can restore. */
  risk?: string;
  /** Where the project's own git HEAD pointed at this moment. */
  git?: GitInfo;
  /** Tree of gitignored files saved for this snapshot (taken before commands like git clean -x). */
  extraTree?: string;
  /** Number of files in extraTree. */
  extraCount?: number;
}

export interface Snapshot {
  /** Commit id of the snapshot. */
  id: string;
  ref: string;
  tree: string;
  meta: SnapshotMeta;
}

export interface TreeDiff {
  added: string[];
  modified: string[];
  deleted: string[];
}

export interface RestoreResult {
  written: string[];
  deleted: string[];
  /** Files that exist now but not in the snapshot, kept because they are gitignored. */
  keptIgnored: string[];
  /** Gitignored files brought back from the snapshot's extra tree. */
  extraWritten: string[];
  /** Snapshot of the state just before the restore, so the restore itself can be undone. */
  before: Snapshot | null;
}

const REF_PREFIX = "refs/unwreck/snaps/";

const DEFAULT_EXCLUDES = [
  "# unwreck default excludes (your .gitignore files are respected too)",
  "node_modules/",
  ".venv/",
  "__pycache__/",
  "*.pyc",
  ".DS_Store",
  ".next/",
  ".nuxt/",
  ".turbo/",
  ".cache/",
  ".parcel-cache/",
  ".gradle/",
  "",
].join("\n");

/** Ignored folders that are never worth copying, even before git clean -x. */
export const HEAVY_DIRS = new Set([
  "node_modules",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".gradle",
  "target",
  ".git",
  ".terraform",
  "vendor",
  "Pods",
  "DerivedData",
  ".pnpm-store",
  ".yarn",
]);

/** Ignored files that are painful to lose, so they are snapshotted anyway. */
const ALWAYS_KEEP: { re: RegExp; maxBytes: (maxFileBytes: number) => number }[] = [
  { re: /(^|\/)\.env(\.[^/]+)?$/, maxBytes: () => 1024 * 1024 },
  { re: /\.(sqlite3?|db)(-wal)?$/, maxBytes: (max) => max },
];

const EXTRA_MAX_BYTES = 250 * 1024 * 1024;
const EXTRA_MAX_FILES = 20000;

export interface StoreOptions {
  /** Files larger than this are left out of snapshots. Default 50 MB. */
  maxFileBytes?: number;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function nulInput(paths: string[]): string {
  return `${paths.join("\0")}\0`;
}

export class Store {
  readonly root: string;
  readonly dir: string;
  readonly env: GitEnv;
  readonly maxFileBytes: number;

  constructor(root: string, opts: StoreOptions = {}) {
    this.root = resolve(root);
    this.dir = projectStoreDir(this.root);
    this.env = {
      gitDir: join(this.dir, "repo.git"),
      workTree: this.root,
      indexFile: join(this.dir, "index"),
    };
    this.maxFileBytes = opts.maxFileBytes ?? 50 * 1024 * 1024;
  }

  static forCwd(cwd: string, opts: StoreOptions = {}): Store {
    return new Store(findProjectRoot(cwd), opts);
  }

  get exists(): boolean {
    return existsSync(join(this.env.gitDir, "HEAD"));
  }

  private git(args: string[], opts: Parameters<typeof git>[2] = {}): string {
    const extra: string[] = [];
    const custom = join(this.root, ".unwreckignore");
    if (existsSync(custom)) extra.push("-c", `core.excludesFile=${custom}`);
    return git(this.env, [...extra, ...args], opts);
  }

  private gitBuf(args: string[], opts: Parameters<typeof git>[2] = {}): Buffer {
    const extra: string[] = [];
    const custom = join(this.root, ".unwreckignore");
    if (existsSync(custom)) extra.push("-c", `core.excludesFile=${custom}`);
    return gitRaw(this.env, [...extra, ...args], opts);
  }

  ensure(): void {
    assertGitAvailable();
    // project.json is written last, so its presence means a fully set up store.
    if (existsSync(join(this.dir, "project.json"))) return;
    // Parallel hooks can race to create the store; only one may run git init and git config.
    this.withLock(() => {
      if (existsSync(join(this.dir, "project.json"))) return;
      this.create();
    });
  }

  private create(): void {
    mkdirSync(this.dir, { recursive: true });
    const init = spawnSync("git", ["init", "--bare", "--quiet", this.env.gitDir], {
      encoding: "utf8",
    });
    if (init.status !== 0) throw new Error(`could not create unwreck store: ${init.stderr ?? ""}`);
    git(this.env, ["config", "core.bare", "false"]);
    git(this.env, ["config", "core.logAllRefUpdates", "false"]);
    git(this.env, ["config", "gc.auto", "2000"]);
    git(this.env, ["config", "core.symlinks", process.platform === "win32" ? "false" : "true"]);
    mkdirSync(join(this.env.gitDir, "info"), { recursive: true });
    writeFileSync(join(this.env.gitDir, "info", "exclude"), DEFAULT_EXCLUDES);
    writeFileSync(
      join(this.dir, "project.json"),
      `${JSON.stringify({ root: this.root, created: new Date().toISOString() }, null, 2)}\n`,
    );
  }

  /** Run fn while holding the store lock, so parallel hooks never corrupt the shadow index. */
  withLock<T>(fn: () => T, timeoutMs = 15000): T {
    mkdirSync(this.dir, { recursive: true });
    const lock = join(this.dir, "lock");
    const start = Date.now();
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        try {
          if (Date.now() - statSync(lock).mtimeMs > 120_000) {
            rmSync(lock, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() - start > timeoutMs) {
          throw new Error(
            `unwreck store is locked (${lock}). If no unwreck process is running, delete that folder.`,
          );
        }
        sleepSync(25);
      }
    }
    try {
      return fn();
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }

  private ignoredEntries(): string[] {
    return splitZ(
      this.gitBuf(
        ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
        {
          allowFail: true,
        },
      ),
    );
  }

  /** Stage the current state of the project into the shadow index and return its tree id. */
  private writeTree(): string {
    // New files that are too large are left out of the snapshot.
    const untracked = splitZ(
      this.gitBuf(["ls-files", "-z", "--others", "--exclude-standard"], { allowFail: true }),
    );
    const tooBig: string[] = [];
    for (const rel of untracked) {
      try {
        if (statSync(join(this.root, rel)).size > this.maxFileBytes) tooBig.push(rel);
      } catch {
        // vanished between listing and stat
      }
    }
    const pathspecs = [".", ...tooBig.map((p) => `:(exclude,literal)${p}`)];
    this.git(["add", "--all", "--ignore-errors", "--", ...pathspecs], { allowFail: true });

    // .env files and local SQLite databases are usually gitignored, but losing one hurts.
    const keep = this.ignoredEntries().filter((p) => {
      if (p.endsWith("/")) return false;
      const rule = ALWAYS_KEEP.find((r) => r.re.test(p));
      if (!rule) return false;
      try {
        return statSync(join(this.root, p)).size <= rule.maxBytes(this.maxFileBytes);
      } catch {
        return false;
      }
    });
    if (keep.length > 0) {
      this.git(
        [
          "--literal-pathspecs",
          "add",
          "--force",
          "--ignore-errors",
          "--pathspec-from-file=-",
          "--pathspec-file-nul",
        ],
        { input: nulInput(keep), allowFail: true },
      );
    }
    return this.git(["write-tree"]);
  }

  /**
   * Gitignored files worth saving before a command that deletes them (git clean -x): everything
   * ignored except heavy folders like node_modules, within a size budget.
   */
  private collectIgnoredFiles(): string[] {
    const out: string[] = [];
    let bytes = 0;
    const consider = (rel: string): boolean => {
      if (out.length >= EXTRA_MAX_FILES) return false;
      let size = 0;
      try {
        const st = statSync(join(this.root, rel));
        if (!st.isFile()) return true;
        size = st.size;
      } catch {
        return true;
      }
      if (size > this.maxFileBytes || bytes + size > EXTRA_MAX_BYTES) return true;
      bytes += size;
      out.push(rel);
      return true;
    };
    const walk = (relDir: string): boolean => {
      let entries: Dirent[];
      try {
        entries = readdirSync(join(this.root, relDir), { withFileTypes: true });
      } catch {
        return true;
      }
      for (const e of entries) {
        const rel = `${relDir}${e.name}`;
        if (e.isDirectory()) {
          if (HEAVY_DIRS.has(e.name)) continue;
          if (!walk(`${rel}/`)) return false;
        } else if (e.isFile() || e.isSymbolicLink()) {
          if (!consider(rel)) return false;
        }
      }
      return true;
    };
    for (const entry of this.ignoredEntries()) {
      if (entry.endsWith("/")) {
        const name = entry.slice(0, -1).split("/").pop() ?? "";
        if (HEAVY_DIRS.has(name)) continue;
        if (!walk(entry)) break;
      } else if (!consider(entry)) break;
    }
    return out;
  }

  /** Build a tree of the given files using a throwaway index, so the main index is untouched. */
  private buildTree(paths: string[]): string | null {
    if (paths.length === 0) return null;
    const indexFile = join(this.dir, "index-extra");
    rmSync(indexFile, { force: true });
    try {
      this.git(
        [
          "--literal-pathspecs",
          "add",
          "--force",
          "--ignore-errors",
          "--pathspec-from-file=-",
          "--pathspec-file-nul",
        ],
        { input: nulInput(paths), allowFail: true, indexFile },
      );
      return this.git(["write-tree"], { indexFile });
    } finally {
      rmSync(indexFile, { force: true });
    }
  }

  /** The tree of the project as it is on disk right now (stages into the shadow index only). */
  currentTree(): string {
    this.ensure();
    return this.withLock(() => this.writeTree());
  }

  latest(): Snapshot | null {
    return this.list(1)[0] ?? null;
  }

  /** Where the project's own git HEAD points now (read-only). */
  gitInfo(): GitInfo | undefined {
    if (!existsSync(join(this.root, ".git"))) return undefined;
    const head = projectGit(this.root, ["rev-parse", "--verify", "-q", "HEAD"]);
    if (!head) return undefined;
    const branch = projectGit(this.root, ["symbolic-ref", "--short", "-q", "HEAD"]) ?? undefined;
    return branch ? { head, branch } : { head };
  }

  /**
   * Take a snapshot. If nothing changed since the latest snapshot, no new snapshot is made and the
   * latest one is returned (or relabelled) with created=false.
   * With `deep`, gitignored files (except heavy folders) are saved too.
   */
  snapshot(
    meta: Omit<SnapshotMeta, "v" | "time">,
    opts: { deep?: boolean } = {},
  ): { created: boolean; snapshot: Snapshot } {
    this.ensure();
    const gitInfo = meta.git ?? this.gitInfo();
    return this.withLock(() => {
      const tree = this.writeTree();
      const last = this.latest();
      const full: SnapshotMeta = { v: 1, time: Date.now(), ...meta };
      if (gitInfo) full.git = gitInfo;
      if (opts.deep) {
        const files = this.collectIgnoredFiles();
        const extra = this.buildTree(files);
        if (extra) {
          full.extraTree = extra;
          full.extraCount = files.length;
        }
      }
      const sameGit = !last || last.meta.git?.head === full.git?.head;
      if (last && last.tree === tree && meta.kind !== "pre-restore" && sameGit && !full.extraTree) {
        // Nothing changed since the latest snapshot. If both are automatic, relabel the latest one
        // with this newer action, so each row names the action that came right after it.
        // Rows that carry a risk warning are kept, so the warning stays visible in the timeline.
        const auto = meta.kind === "auto" || meta.kind === "watch";
        const replaceable =
          auto && last.meta.kind === meta.kind && !last.meta.risk && !last.meta.extraTree;
        const keepRow = auto && Boolean(last.meta.risk || last.meta.extraTree);
        if (!replaceable && !keepRow) return { created: false, snapshot: last };
        if (keepRow) return { created: true, snapshot: this.commit(tree, full) };
        if (!full.turn && full.tool && last.meta.turnId === full.turnId) {
          full.turn = last.meta.turn ?? (last.meta.tool ? undefined : last.meta.detail);
        }
        const next = this.commit(tree, full);
        this.git(["update-ref", "-d", last.ref]);
        return { created: false, snapshot: next };
      }
      const snap = this.commit(tree, full);
      // Packs loose objects in the background once there are enough of them (git detaches itself).
      this.git(["gc", "--auto", "--quiet"], { allowFail: true });
      return { created: true, snapshot: snap };
    });
  }

  private commit(tree: string, meta: SnapshotMeta): Snapshot {
    const message = `${JSON.stringify(meta)}\n`;
    const id = this.git(["commit-tree", tree], { input: message });
    const stamp = String(meta.time).padStart(15, "0");
    const rand = Math.floor(Math.random() * 0xffff)
      .toString(16)
      .padStart(4, "0");
    const ref = `${REF_PREFIX}${stamp}-${rand}`;
    this.git(["update-ref", ref, id]);
    // Keep extra trees reachable, so gc never drops them.
    if (meta.extraTree)
      this.git(["update-ref", `refs/unwreck/extra/${stamp}-${rand}`, meta.extraTree]);
    return { id, ref, tree, meta };
  }

  /** Snapshots, newest first. */
  list(limit?: number): Snapshot[] {
    if (!this.exists) return [];
    const args = [
      "for-each-ref",
      "--sort=-refname",
      "--format=%(objectname)%00%(refname)%00%(tree)%00%(contents)%1e",
    ];
    if (limit !== undefined) args.push(`--count=${limit}`);
    args.push(REF_PREFIX);
    const out = this.git(args);
    const snaps: Snapshot[] = [];
    for (const rec of out.split("\x1e")) {
      const trimmed = rec.replace(/^\n/, "");
      if (!trimmed) continue;
      const [id, ref, tree, contents] = trimmed.split("\0");
      if (!id || !ref || !tree) continue;
      let meta: SnapshotMeta;
      try {
        meta = JSON.parse(contents ?? "") as SnapshotMeta;
      } catch {
        meta = { v: 1, time: 0, kind: "manual", agent: "unknown", event: "unknown" };
      }
      snaps.push({ id, ref, tree, meta });
    }
    return snaps;
  }

  /** Resolve a commit id prefix. */
  resolve(spec: string): Snapshot | null {
    const matches = this.list().filter((s) => s.id.startsWith(spec.toLowerCase()));
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }

  diffTrees(from: string, to: string, paths: string[] = []): TreeDiff {
    const args = ["diff-tree", "-r", "-z", "--no-renames", "--name-status", from, to];
    if (paths.length > 0) args.push("--", ...paths);
    const parts = splitZ(gitRaw(this.env, ["--literal-pathspecs", ...args]));
    const diff: TreeDiff = { added: [], modified: [], deleted: [] };
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i] ?? "";
      const file = parts[i + 1] ?? "";
      if (status.startsWith("A")) diff.added.push(file);
      else if (status.startsWith("D")) diff.deleted.push(file);
      else diff.modified.push(file);
    }
    return diff;
  }

  /** Unified diff text between two trees. */
  patch(from: string, to: string, opts: { stat?: boolean; paths?: string[] } = {}): string {
    const args = [
      "diff",
      "--no-renames",
      "--no-color",
      opts.stat ? "--stat=100" : "--patch",
      from,
      to,
    ];
    if (opts.paths && opts.paths.length > 0) args.push("--", ...opts.paths);
    return this.git(["--literal-pathspecs", ...args]);
  }

  /** Blob id of a path inside a tree, or null when the path isn't there. */
  blobAt(tree: string, path: string): string | null {
    const out = this.git(["--literal-pathspecs", "ls-tree", "-z", tree, "--", path], {
      allowFail: true,
    });
    const first = out.split("\0")[0] ?? "";
    const m = first.match(/^\d+ blob ([0-9a-f]+)\t/);
    return m?.[1] ?? null;
  }

  /** Content of a file in a tree. */
  readFile(tree: string, path: string): Buffer | null {
    const blob = this.blobAt(tree, path);
    if (!blob) return null;
    return this.gitBuf(["cat-file", "blob", blob]);
  }

  /** All file paths in a tree. */
  paths(tree: string): string[] {
    return splitZ(this.gitBuf(["ls-tree", "-r", "-z", "--name-only", tree]));
  }

  /**
   * Make the project match a snapshot. Only files unwreck tracks are touched: files that are
   * gitignored now are never deleted. The state before the restore is saved first, so a restore can
   * always be reversed.
   */
  restore(
    target: Snapshot,
    pathsIn: string[] = [],
    via = "undo",
    /** Saved gitignored files to bring back (default: the target's own). */
    extraTreeIn?: string,
  ): RestoreResult {
    this.ensure();
    const paths = pathsIn.filter((p) => p !== "." && p !== "");
    const extraTree = extraTreeIn ?? target.meta.extraTree;
    return this.withLock(() => {
      const nowTree = this.writeTree();
      const diff = this.diffTrees(nowTree, target.tree, paths);
      const extra = extraTree ? this.extraChanges(extraTree, paths) : [];
      const empty: RestoreResult = {
        written: [],
        deleted: [],
        keptIgnored: [],
        extraWritten: [],
        before: null,
      };
      if (diff.added.length + diff.modified.length + diff.deleted.length + extra.length === 0) {
        return empty;
      }
      const ignoredNow = new Set(this.checkIgnored(diff.deleted));
      const toDelete = diff.deleted.filter((p) => !ignoredNow.has(p));
      const keptIgnored = diff.deleted.filter((p) => ignoredNow.has(p));

      const beforeMeta: SnapshotMeta = {
        v: 1,
        time: Date.now(),
        kind: "pre-restore",
        agent: "cli",
        event: via,
        detail: `state before ${via} to ${target.id.slice(0, 7)}`,
      };
      const extraNow = this.buildTree(extra.filter((p) => existsSync(join(this.root, p))));
      if (extraNow) {
        beforeMeta.extraTree = extraNow;
        beforeMeta.extraCount = extra.length;
      }
      const gi = this.gitInfo();
      if (gi) beforeMeta.git = gi;
      const before = this.commit(nowTree, beforeMeta);

      // Deletions first, so a file can replace a folder of the same name and vice versa.
      for (const rel of toDelete) this.removeFile(rel);
      const toWrite = [...diff.added, ...diff.modified];
      if (toWrite.length > 0) {
        this.git(
          [
            "--literal-pathspecs",
            "checkout",
            "--force",
            target.id,
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ],
          { input: nulInput(toWrite) },
        );
      }
      if (extra.length > 0 && extraTree) this.writeExtra(extraTree, extra);
      return { written: toWrite, deleted: toDelete, keptIgnored, extraWritten: extra, before };
    });
  }

  /** Paths (from the list) that match the project's ignore rules right now. */
  ignoredAmong(paths: string[]): string[] {
    this.ensure();
    return this.checkIgnored(paths);
  }

  private checkIgnored(paths: string[]): string[] {
    if (paths.length === 0) return [];
    const keep = (p: string) => ALWAYS_KEEP.some((r) => r.re.test(p));
    const out = this.gitBuf(["check-ignore", "-z", "--no-index", "--stdin"], {
      input: nulInput(paths),
      allowFail: true,
    });
    return splitZ(out).filter((p) => !keep(p));
  }

  /** Files of an extra tree whose content on disk differs or is missing. */
  extraChanges(extraTree: string, paths: string[] = []): string[] {
    const args = ["--literal-pathspecs", "ls-tree", "-r", "-z", extraTree];
    if (paths.length > 0) args.push("--", ...paths);
    const entries = splitZ(this.gitBuf(args));
    const changed: string[] = [];
    const present: { path: string; blob: string }[] = [];
    for (const e of entries) {
      const m = e.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/s);
      if (!m?.[1] || !m[2]) continue;
      if (existsSync(join(this.root, m[2]))) present.push({ path: m[2], blob: m[1] });
      else changed.push(m[2]);
    }
    if (present.length > 0) {
      const hashes = this.git(["hash-object", "--no-filters", "--stdin-paths"], {
        input: `${present.map((p) => p.path).join("\n")}\n`,
        allowFail: true,
      }).split("\n");
      present.forEach((p, i) => {
        if (hashes[i] !== p.blob) changed.push(p.path);
      });
    }
    return changed;
  }

  private writeExtra(extraTree: string, paths: string[]): void {
    const indexFile = join(this.dir, "index-extra");
    rmSync(indexFile, { force: true });
    try {
      this.git(["read-tree", extraTree], { indexFile });
      this.git(["--literal-pathspecs", "checkout-index", "--force", "-z", "--stdin"], {
        indexFile,
        input: nulInput(paths),
      });
    } finally {
      rmSync(indexFile, { force: true });
    }
  }

  private removeFile(rel: string): void {
    const abs = join(this.root, rel);
    if (!abs.startsWith(this.root + sep) && abs !== this.root) return;
    rmSync(abs, { force: true, recursive: false });
    // Remove folders that the deletion left empty, up to the project root.
    let dir = dirname(abs);
    while (dir.startsWith(this.root + sep)) {
      try {
        if (readdirSync(dir).length > 0) break;
        rmdirSync(dir);
      } catch {
        break;
      }
      dir = dirname(dir);
    }
  }

  /** Copy a snapshot into another folder without touching the project. */
  exportTo(target: Snapshot, dest: string): number {
    this.ensure();
    mkdirSync(dest, { recursive: true });
    if (readdirSync(dest).length > 0) throw new Error(`${dest} is not empty`);
    const indexFile = join(this.dir, `index-export-${process.pid}`);
    try {
      this.git(["read-tree", target.tree], { indexFile, workTree: dest });
      this.git(["checkout-index", "--all", "--force"], { indexFile, workTree: dest });
      if (target.meta.extraTree) {
        this.git(["read-tree", target.meta.extraTree], { indexFile, workTree: dest });
        this.git(["checkout-index", "--all", "--force"], { indexFile, workTree: dest });
      }
    } finally {
      rmSync(indexFile, { force: true });
    }
    return this.paths(target.tree).length + (target.meta.extraCount ?? 0);
  }

  /** Delete old snapshots. Keeps at least `keepMin` and drops ones older than maxAgeDays or beyond maxCount. */
  prune(opts: { maxCount?: number; maxAgeDays?: number; keepMin?: number } = {}): number {
    if (!this.exists) return 0;
    const maxCount = opts.maxCount ?? 2000;
    const maxAgeMs = (opts.maxAgeDays ?? 30) * 86_400_000;
    const keepMin = opts.keepMin ?? 50;
    return this.withLock(() => {
      const all = this.list();
      const now = Date.now();
      const drop = all.filter(
        (s, i) => i >= keepMin && (i >= maxCount || now - s.meta.time > maxAgeMs),
      );
      if (drop.length === 0) return 0;
      const lines = drop.map((s) => `delete ${s.ref}\n`);
      for (const s of drop) {
        if (s.meta.extraTree) lines.push(`delete ${s.ref.replace("/snaps/", "/extra/")}\n`);
      }
      this.git(["update-ref", "--stdin"], { input: lines.join(""), allowFail: true });
      this.git(["gc", "--auto", "--quiet"], { allowFail: true });
      return drop.length;
    });
  }

  /** Remember the user's latest prompt for an agent session, so tool calls can be grouped by turn. */
  startTurn(session: string, prompt: string | undefined): string {
    const turnId = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296)
      .toString(36)
      .padStart(2, "0")}`;
    const dir = join(this.dir, "turns");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${safeName(session)}.json`), JSON.stringify({ turnId, prompt }));
    return turnId;
  }

  currentTurn(session: string): { turnId: string; prompt?: string } | null {
    try {
      return JSON.parse(readFileSync(join(this.dir, "turns", `${safeName(session)}.json`), "utf8"));
    } catch {
      return null;
    }
  }

  /** Disk usage of the store in bytes. */
  sizeBytes(): number {
    let total = 0;
    const walk = (d: string) => {
      let entries: Dirent[];
      try {
        entries = readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else {
          try {
            total += statSync(p).size;
          } catch {
            // ignore
          }
        }
      }
    };
    walk(this.dir);
    return total;
  }

  /** Path relative to the project root, for pathspecs given relative to the current directory. */
  toRootRelative(cwd: string, p: string): string {
    const rel = relative(this.root, canonicalPath(resolve(cwd, p)));
    return rel.split(sep).join("/") || ".";
  }

  readProjectInfo(): { root: string; created: string } | null {
    try {
      return JSON.parse(readFileSync(join(this.dir, "project.json"), "utf8"));
    } catch {
      return null;
    }
  }
}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100) || "default";
}
