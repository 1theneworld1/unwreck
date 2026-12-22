import { spawnSync } from "node:child_process";

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly stderr: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitEnv {
  /** Path of the bare shadow repository. */
  gitDir: string;
  /** Directory whose files are snapshotted. */
  workTree: string;
  /** Private index file, so the project's own .git index is never touched. */
  indexFile: string;
}

export interface RunOptions {
  input?: string | Buffer;
  /** Return stdout as a Buffer instead of a trimmed string. */
  raw?: boolean;
  /** Do not throw on a non-zero exit code. */
  allowFail?: boolean;
  /** Use another index file than the store's main one. */
  indexFile?: string;
  /** Use another work tree than the project (for exports). */
  workTree?: string;
}

let gitChecked = false;

export function assertGitAvailable(): void {
  if (gitChecked) return;
  const res = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (res.error || res.status !== 0) {
    throw new Error(
      "unwreck needs git on your PATH (it stores snapshots with git, outside your project's own repo). Install git and try again.",
    );
  }
  gitChecked = true;
}

/**
 * Run git against the shadow repository. The project's own .git directory is never read or
 * written: GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE all point at unwreck's private store.
 */
export function git(env: GitEnv, args: string[], opts: RunOptions = {}): string {
  const out = gitRaw(env, args, opts);
  return out.toString("utf8").replace(/\n$/, "");
}

export function gitRaw(env: GitEnv, args: string[], opts: RunOptions = {}): Buffer {
  const fullArgs = ["-c", "core.quotepath=off", "-c", "core.autocrlf=false", ...args];
  const res = spawnSync("git", fullArgs, {
    cwd: opts.workTree ?? env.workTree,
    input: opts.input,
    maxBuffer: 1024 * 1024 * 512,
    env: {
      ...process.env,
      GIT_DIR: env.gitDir,
      GIT_WORK_TREE: opts.workTree ?? env.workTree,
      GIT_INDEX_FILE: opts.indexFile ?? env.indexFile,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      // Snapshots are written with a fixed identity so that a missing user.name never breaks a hook.
      GIT_AUTHOR_NAME: "unwreck",
      GIT_AUTHOR_EMAIL: "unwreck@localhost",
      GIT_COMMITTER_NAME: "unwreck",
      GIT_COMMITTER_EMAIL: "unwreck@localhost",
      LC_ALL: "C",
    },
  });
  if (res.error) {
    throw new GitError(`git failed to start: ${res.error.message}`, args, "", null);
  }
  if (res.status !== 0 && !opts.allowFail) {
    const stderr = res.stderr?.toString("utf8") ?? "";
    throw new GitError(
      `git ${args[0]} failed (${res.status}): ${stderr.trim()}`,
      args,
      stderr,
      res.status,
    );
  }
  return res.stdout ?? Buffer.alloc(0);
}

/** Split NUL-separated git output. */
export function splitZ(buf: Buffer | string): string[] {
  const s = typeof buf === "string" ? buf : buf.toString("utf8");
  return s.split("\0").filter((x) => x.length > 0);
}

/**
 * Read-only git call against the project's own repository (never the shadow store). Used only to
 * read where HEAD points, so undo can tell you when commits moved. Returns null on any failure.
 */
export function projectGit(root: string, args: string[]): string | null {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"])
    delete env[k];
  const res = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    timeout: 5000,
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout.trim();
}
