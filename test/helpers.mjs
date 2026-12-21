import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CLI = join(ROOT, "dist", "cli.js");

/** A fresh project folder plus a private unwreck home, so tests never touch the real ones. */
export function sandbox(t, { git = true } = {}) {
  const base = mkdtempSync(join(tmpdir(), "unwreck-test-"));
  const project = join(base, "project");
  const home = join(base, "home");
  const unwreckHome = join(base, "unwreck-home");
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  if (git) {
    spawnSync("git", ["init", "-q"], { cwd: project });
  }
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    UNWRECK_HOME: unwreckHome,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    NO_COLOR: "1",
    XDG_STATE_HOME: "",
  };
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, project, home, unwreckHome, env };
}

export function write(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

/** Run the built CLI. */
export function cli(sb, args, { cwd = sb.project, input } = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: sb.env,
    input,
    encoding: "utf8",
  });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

export function hook(sb, agent, payload, opts = {}) {
  return cli(sb, ["hook", "--agent", agent], {
    ...opts,
    input: JSON.stringify({ cwd: sb.project, ...payload }),
  });
}

/** Map of relative path -> content for every file under dir (skips .git). */
export function tree(dir) {
  const out = {};
  const walk = (d, prefix) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const p = join(d, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, rel);
      else if (e.isSymbolicLink()) out[rel] = `-> ${readlinkSync(p)}`;
      else out[rel] = readFileSync(p, "utf8");
    }
  };
  walk(dir, "");
  return out;
}
