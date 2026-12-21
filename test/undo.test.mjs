import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, hook, sandbox, tree, write } from "./helpers.mjs";

const bash = (command) => ({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command },
});

test("undo brings back a folder deleted with rm -rf", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "src/a.ts": "a", "src/deep/b.ts": "b", "README.md": "hi" });
  const before = tree(sb.project);
  assert.equal(hook(sb, "claude", bash("rm -rf src")).code, 0);
  rmSync(join(sb.project, "src"), { recursive: true });
  const res = cli(sb, ["undo"]);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /restored 2 files/);
  assert.deepEqual(tree(sb.project), before);
});

test("undo reverts edits and removes files the agent created", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "app.py": "print('v1')\n" });
  hook(sb, "claude", {
    hook_event_name: "PreToolUse",
    tool_name: "Edit",
    tool_input: { file_path: join(sb.project, "app.py") },
  });
  write(sb.project, { "app.py": "print('broken')\n", "junk/tmp.txt": "x" });
  cli(sb, ["undo"]);
  assert.deepEqual(tree(sb.project), { "app.py": "print('v1')\n" });
  assert.equal(existsSync(join(sb.project, "junk")), false, "empty folder left behind");
});

test("undo twice goes two steps back, redo reverses the last undo", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "f.txt": "1" });
  hook(sb, "claude", bash("step1"));
  write(sb.project, { "f.txt": "2" });
  hook(sb, "claude", bash("step2"));
  write(sb.project, { "f.txt": "3" });

  cli(sb, ["undo"]);
  assert.equal(readFileSync(join(sb.project, "f.txt"), "utf8"), "2");
  cli(sb, ["undo"]);
  assert.equal(readFileSync(join(sb.project, "f.txt"), "utf8"), "1");
  const redo = cli(sb, ["redo"]);
  assert.equal(redo.code, 0, redo.stderr);
  assert.equal(readFileSync(join(sb.project, "f.txt"), "utf8"), "2");
});

test("undo <n> jumps to a step and can be limited to some paths", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a1", "b.txt": "b1" });
  hook(sb, "codex", bash("edit both"));
  write(sb.project, { "a.txt": "a2", "b.txt": "b2" });
  const res = cli(sb, ["undo", "1", "--", "a.txt"]);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(readFileSync(join(sb.project, "a.txt"), "utf8"), "a1");
  assert.equal(readFileSync(join(sb.project, "b.txt"), "utf8"), "b2");
});

test("dry run changes nothing", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a1" });
  hook(sb, "claude", bash("x"));
  rmSync(join(sb.project, "a.txt"));
  const res = cli(sb, ["undo", "--dry-run"]);
  assert.match(res.stdout, /would/);
  assert.equal(existsSync(join(sb.project, "a.txt")), false);
});

test("ignored folders are never touched, small .env files are kept", (t) => {
  const sb = sandbox(t);
  write(sb.project, {
    ".gitignore": "build/\n.env\n",
    ".env": "API_KEY=abc\n",
    "build/out.js": "compiled",
    "node_modules/x/index.js": "dep",
    "src/main.ts": "main",
  });
  hook(sb, "claude", bash("rm -rf src .env"));
  rmSync(join(sb.project, "src"), { recursive: true });
  rmSync(join(sb.project, ".env"));
  write(sb.project, { "build/out.js": "rebuilt" });
  cli(sb, ["undo"]);
  assert.equal(readFileSync(join(sb.project, ".env"), "utf8"), "API_KEY=abc\n");
  assert.equal(readFileSync(join(sb.project, "src/main.ts"), "utf8"), "main");
  assert.equal(
    readFileSync(join(sb.project, "build/out.js"), "utf8"),
    "rebuilt",
    "ignored file was rewritten",
  );
  assert.equal(readFileSync(join(sb.project, "node_modules/x/index.js"), "utf8"), "dep");
});

test("the project's own git repository is never modified", (t) => {
  const sb = sandbox(t);
  const g = (...args) =>
    spawnSync("git", args, {
      cwd: sb.project,
      encoding: "utf8",
      env: {
        ...sb.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
  write(sb.project, { "a.txt": "a" });
  g("add", ".");
  g("commit", "-qm", "init");
  write(sb.project, { "a.txt": "changed", "new.txt": "n" });
  g("add", "new.txt");
  const statusBefore = g("status", "--porcelain").stdout;
  const headBefore = g("rev-parse", "HEAD").stdout;
  const refsBefore = g("for-each-ref").stdout;
  hook(sb, "claude", bash("rm -rf ."));
  cli(sb, ["list"]);
  rmSync(join(sb.project, "a.txt"));
  cli(sb, ["undo"]);
  assert.equal(g("status", "--porcelain").stdout, statusBefore);
  assert.equal(g("rev-parse", "HEAD").stdout, headBefore);
  assert.equal(g("for-each-ref").stdout, refsBefore);
});

test("odd file names survive a round trip", (t) => {
  const sb = sandbox(t);
  const files = {
    "with space.txt": "1",
    "ünïcödé/日本語.md": "2",
    "quote'and\"double.txt": "3",
    "-leading-dash.txt": "4",
    "star*name.txt": "5",
  };
  if (process.platform === "win32") {
    delete files["quote'and\"double.txt"];
    delete files["star*name.txt"];
  }
  write(sb.project, files);
  hook(sb, "claude", bash("rm -rf ./*"));
  for (const f of Object.keys(files)) rmSync(join(sb.project, f));
  const res = cli(sb, ["undo"]);
  assert.equal(res.code, 0, res.stderr);
  for (const [f, content] of Object.entries(files)) {
    assert.equal(readFileSync(join(sb.project, f), "utf8"), content, f);
  }
});

test("executable bits and symlinks are restored", { skip: process.platform === "win32" }, (t) => {
  const sb = sandbox(t);
  write(sb.project, { "run.sh": "#!/bin/sh\necho hi\n", "target.txt": "t" });
  chmodSync(join(sb.project, "run.sh"), 0o755);
  symlinkSync("target.txt", join(sb.project, "link.txt"));
  hook(sb, "claude", bash("rm run.sh link.txt"));
  rmSync(join(sb.project, "run.sh"));
  rmSync(join(sb.project, "link.txt"));
  cli(sb, ["undo"]);
  assert.ok(statSync(join(sb.project, "run.sh")).mode & 0o100, "lost executable bit");
  assert.equal(tree(sb.project)["link.txt"], "-> target.txt");
});

test("a folder can replace a file of the same name and back", (t) => {
  const sb = sandbox(t);
  write(sb.project, { thing: "i am a file" });
  hook(sb, "claude", bash("turn file into folder"));
  rmSync(join(sb.project, "thing"));
  write(sb.project, { "thing/inside.txt": "i am inside" });
  cli(sb, ["undo"]);
  assert.equal(readFileSync(join(sb.project, "thing"), "utf8"), "i am a file");
  cli(sb, ["redo"]);
  assert.equal(readFileSync(join(sb.project, "thing/inside.txt"), "utf8"), "i am inside");
});

test("files above the size limit are left out instead of bloating the store", (t) => {
  const sb = sandbox(t);
  mkdirSync(sb.unwreckHome, { recursive: true });
  writeFileSync(join(sb.unwreckHome, "config.json"), JSON.stringify({ maxFileBytes: 1000 }));
  write(sb.project, { "small.txt": "s", "big.bin": "x".repeat(5000) });
  hook(sb, "claude", bash("rm -rf ."));
  rmSync(join(sb.project, "small.txt"));
  rmSync(join(sb.project, "big.bin"));
  cli(sb, ["undo"]);
  assert.equal(existsSync(join(sb.project, "small.txt")), true);
  assert.equal(existsSync(join(sb.project, "big.bin")), false);
});

test("works in a folder that is not a git repository", (t) => {
  const sb = sandbox(t, { git: false });
  write(sb.project, { "notes.txt": "keep me" });
  hook(sb, "gemini", {
    hook_event_name: "BeforeTool",
    tool_name: "run_shell_command",
    tool_input: { command: "rm notes.txt" },
  });
  rmSync(join(sb.project, "notes.txt"));
  cli(sb, ["undo"]);
  assert.equal(readFileSync(join(sb.project, "notes.txt"), "utf8"), "keep me");
});

test("parallel hooks don't corrupt the store", async (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a" });
  const { spawn } = await import("node:child_process");
  const { CLI } = await import("./helpers.mjs");
  const runs = Array.from(
    { length: 8 },
    (_, i) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, "hook", "--agent", "claude"], {
          env: sb.env,
          cwd: sb.project,
        });
        child.stdin.end(JSON.stringify({ cwd: sb.project, ...bash(`echo ${i}`) }));
        child.on("exit", resolve);
      }),
  );
  const codes = await Promise.all(runs);
  assert.deepEqual(codes, Array(8).fill(0));
  const res = cli(sb, ["list"]);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /claude · Bash: echo \d/);
  assert.equal(existsSync(join(sb.unwreckHome, "errors.log")), false, "a hook logged an error");
});

test("list and diff describe what happened", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "one\n" });
  hook(sb, "claude", { hook_event_name: "UserPromptSubmit", prompt: "tidy up please" });
  hook(sb, "claude", bash("rm a.txt"));
  rmSync(join(sb.project, "a.txt"));
  const list = cli(sb, ["list"]);
  assert.match(list.stdout, /Bash: rm a\.txt/);
  assert.match(list.stdout, /-1/);
  const diff = cli(sb, ["diff"]);
  assert.match(diff.stdout, /-one/);
});

test("manual snapshots and prune", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "1" });
  assert.match(cli(sb, ["snap", "-m", "before refactor"]).stdout, /Saved snapshot/);
  assert.match(cli(sb, ["snap"]).stdout, /No changes/);
  assert.match(cli(sb, ["prune", "--days", "30"]).stdout, /Nothing to prune/);
});

test("helpful errors when there is nothing to do", (t) => {
  const sb = sandbox(t);
  const undo = cli(sb, ["undo"]);
  assert.equal(undo.code, 1);
  assert.match(undo.stderr, /nothing to undo/);
  assert.equal(cli(sb, ["redo"]).code, 1);
  assert.equal(cli(sb, ["frobnicate"]).code, 1);
  assert.match(cli(sb, ["--help"]).stdout, /Ctrl-Z for AI coding agents/);
});
