import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";

/** Where unwreck keeps its data. Outside every project, so `rm -rf .` can't take the snapshots with it. */
export function unwreckHome(): string {
  const override = process.env.UNWRECK_HOME;
  if (override) return resolve(override);
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    return join(base, "unwreck");
  }
  const xdg = process.env.XDG_STATE_HOME;
  if (xdg) return join(xdg, "unwreck");
  return join(homedir(), ".local", "state", "unwreck");
}

function safeRealpath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

/**
 * The canonical form of an absolute path, as findProjectRoot gives it, even when the path itself
 * doesn't exist yet: the deepest existing ancestor goes through realpath and the rest is appended.
 * Without this, Windows short names (C:\\Users\\RUNNER~1) or macOS /var vs /private/var make a path
 * inside the project look like it is outside.
 */
export function canonicalPath(p: string): string {
  const abs = resolve(p);
  const rest: string[] = [];
  let dir = abs;
  for (;;) {
    if (existsSync(dir)) {
      const real = safeRealpath(dir);
      return rest.length > 0 ? join(real, ...rest.reverse()) : real;
    }
    const parent = dirname(dir);
    if (parent === dir) return abs;
    rest.push(basename(dir));
    dir = parent;
  }
}

/**
 * The directory unwreck protects for a given working directory: the nearest ancestor that holds a
 * `.git` entry, or the directory itself when there is none.
 */
export function findProjectRoot(cwd: string): string {
  const start = safeRealpath(cwd);
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

/** Stable id for a project directory. */
export function projectId(root: string): string {
  const real = safeRealpath(root);
  const key =
    process.platform === "win32" || process.platform === "darwin" ? real.toLowerCase() : real;
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

export function projectStoreDir(root: string): string {
  return join(unwreckHome(), "projects", projectId(root));
}

/**
 * Directories that are far too broad to snapshot as one project (the filesystem root, the home
 * directory). A hook running there does nothing rather than copying a whole disk.
 */
export function isTooBroad(root: string): boolean {
  const real = safeRealpath(root);
  if (real === parse(real).root) return true;
  if (real === safeRealpath(homedir())) return true;
  return false;
}

export function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
