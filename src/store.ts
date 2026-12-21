import { spawnSync } from "node:child_process";
import {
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
import { assertGitAvailable, type GitEnv, git, gitRaw, splitZ } from "./git.js";
import { findProjectRoot, projectStoreDir } from "./paths.js";

export type SnapshotKind = "auto" | "manual" | "watch" | "pre-restore";

export interface SnapshotMeta {
  v: 1;
  /** Milliseconds since the epoch. */
  time: number;
  kind: SnapshotKind;
  /** Which agent triggered it: claude, codex, gemini, run, cli. */
  agent: string;
  /** Hook event or command that triggered it. */
  event: string;
  /** Tool the agent was about to run (Bash, Edit, apply_patch, run_shell_command, ...). */
  tool?: string;
  /** Short human description: the shell command, the file being edited, a user message. */
  detail?: string;
  session?: string;
  /** The user message of the turn this action belongs to, when known. */
  turn?: string;
  /** Set when the command about to run can change things outside what unwreck can restore. */
  risk?: string;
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
  /** Snapshot of the state just before the restore, so the restore itself can be undone. */
  before: Snapshot | null;
}

const REF_PREFIX = "refs/unwreck/snaps/";
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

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

/** Ignored files that are small and painful to lose, so they are snapshotted anyway. */
const ALWAYS_KEEP = /(^|\/)\.env(\.[^/]+)?$/;
const ALWAYS_KEEP_MAX_BYTES = 1024 * 1024;

export interface StoreOptions {
  /** Files larger than this are left out of snapshots. Default 50 MB. */
  maxFileBytes?: number;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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

  ensure(): void {
    assertGitAvailable();
    if (this.exists) return;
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

  /** Stage the current state of the project into the shadow index and return its tree id. */
  private writeTree(): string {
    // New files that are too large are left out of the snapshot.
    const untracked = splitZ(
      gitRaw(this.env, ["ls-files", "-z", "--others", "--exclude-standard"], { allowFail: true }),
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

    // .env files are usually gitignored, but losing one hurts. Keep small ones.
    const ignored = splitZ(
      gitRaw(
        this.env,
        ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
        {
          allowFail: true,
        },
      ),
    );
    const keep = ignored.filter((p) => !p.endsWith("/") && ALWAYS_KEEP.test(p));
    const keepSmall = keep.filter((p) => {
      try {
        return statSync(join(this.root, p)).size <= ALWAYS_KEEP_MAX_BYTES;
      } catch {
        return false;
      }
    });
    if (keepSmall.length > 0) {
      this.git(["--literal-pathspecs", "add", "--force", "--ignore-errors", "--", ...keepSmall], {
        allowFail: true,
      });
    }
    return this.git(["write-tree"]);
  }

  /** The tree of the project as it is on disk right now (stages into the shadow index only). */
  currentTree(): string {
    this.ensure();
    return this.withLock(() => this.writeTree());
  }

  latest(): Snapshot | null {
    return this.list(1)[0] ?? null;
  }

  /**
   * Take a snapshot. If nothing changed since the latest snapshot, no new snapshot is made and the
   * latest one is returned with created=false.
   */
  snapshot(meta: Omit<SnapshotMeta, "v" | "time">): { created: boolean; snapshot: Snapshot } {
    this.ensure();
    return this.withLock(() => {
      const tree = this.writeTree();
      const last = this.latest();
      const full: SnapshotMeta = { v: 1, time: Date.now(), ...meta };
      if (last && last.tree === tree && meta.kind !== "pre-restore") {
        // Nothing changed since the latest snapshot. If both are automatic, relabel the latest one
        // with this newer action, so each row names the action that came right after it.
        // Rows that carry a risk warning are kept, so the warning stays visible in the timeline.
        const replaceable =
          (meta.kind === "auto" || meta.kind === "watch") &&
          last.meta.kind === meta.kind &&
          !last.meta.risk;
        const keepRiskyRow =
          (meta.kind === "auto" || meta.kind === "watch") && Boolean(last.meta.risk);
        if (!replaceable && !keepRiskyRow) return { created: false, snapshot: last };
        if (keepRiskyRow) {
          const added = this.commit(tree, full);
          return { created: true, snapshot: added };
        }
        if (!full.turn && full.tool) {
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

  /** Resolve "1", "3" (position, newest = 1) or a commit id prefix. */
  resolve(spec: string): Snapshot | null {
    const all = this.list();
    if (/^\d{1,6}$/.test(spec)) {
      const n = Number.parseInt(spec, 10);
      return all[n - 1] ?? null;
    }
    const matches = all.filter((s) => s.id.startsWith(spec.toLowerCase()));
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

  /**
   * Make the project match a snapshot. Only files unwreck tracks are touched: ignored files (like
   * node_modules) are never deleted. The state before the restore is saved first, so a restore can
   * always be reversed.
   */
  restore(target: Snapshot, pathsIn: string[] = [], via = "undo"): RestoreResult {
    this.ensure();
    const paths = pathsIn.filter((p) => p !== "." && p !== "");
    return this.withLock(() => {
      const nowTree = this.writeTree();
      const diff = this.diffTrees(nowTree, target.tree, paths);
      if (diff.added.length + diff.modified.length + diff.deleted.length === 0) {
        return { written: [], deleted: [], before: null };
      }
      const before = this.commit(nowTree, {
        v: 1,
        time: Date.now(),
        kind: "pre-restore",
        agent: "cli",
        event: via,
        detail: `state before ${via} to ${target.id.slice(0, 7)}`,
      });

      // Deletions first, so a file can replace a folder of the same name and vice versa.
      for (const rel of diff.deleted) this.removeFile(rel);
      const toWrite = [...diff.added, ...diff.modified];
      if (toWrite.length > 0) {
        const input = `${toWrite.join("\0")}\0`;
        this.git(
          [
            "--literal-pathspecs",
            "checkout",
            "--force",
            target.id,
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ],
          { input },
        );
      }
      return { written: toWrite, deleted: diff.deleted, before };
    });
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
      const input = drop.map((s) => `delete ${s.ref}\n`).join("");
      this.git(["update-ref", "--stdin"], { input });
      this.git(["gc", "--auto", "--quiet"], { allowFail: true });
      return drop.length;
    });
  }

  /** Disk usage of the store in bytes. */
  sizeBytes(): number {
    let total = 0;
    const walk = (d: string) => {
      let entries: import("node:fs").Dirent[];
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
    const rel = relative(this.root, resolve(cwd, p));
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

export { EMPTY_TREE };
