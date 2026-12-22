import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { deletionTargets } from "../dist/risk.js";
import { cli, hook, sandbox, tree, write } from "./helpers.mjs";

const prompt = (session, text) => ({
  hook_event_name: "UserPromptSubmit",
  session_id: session,
  prompt: text,
});
const bash = (session, command) => ({
  hook_event_name: "PreToolUse",
  session_id: session,
  tool_name: "Bash",
  tool_input: { command },
});
const read = (sb, p) => readFileSync(join(sb.project, p), "utf8");
const gitIn = (sb, ...args) =>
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

test("undo --turn rolls back everything since the user's last message, then the turn before", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a0", "b.txt": "b0" });
  hook(sb, "claude", prompt("S", "first task"));
  hook(sb, "claude", bash("S", "edit a"));
  write(sb.project, { "a.txt": "a1" });
  hook(sb, "claude", prompt("S", "second task"));
  hook(sb, "claude", bash("S", "edit a again"));
  write(sb.project, { "a.txt": "a2" });
  hook(sb, "claude", bash("S", "edit b"));
  write(sb.project, { "b.txt": "b2" });

  const list = cli(sb, ["list"]).stdout;
  assert.match(list, /turn: “second task”/);
  assert.match(list, /turn: “first task”/);

  assert.equal(cli(sb, ["undo", "--turn"]).code, 0);
  assert.equal(read(sb, "a.txt"), "a1");
  assert.equal(read(sb, "b.txt"), "b0");
  assert.equal(cli(sb, ["undo", "--turn"]).code, 0);
  assert.equal(read(sb, "a.txt"), "a0");
  const third = cli(sb, ["undo", "--turn"]);
  assert.equal(third.code, 1);
  assert.match(third.stderr, /No earlier agent turn/);
});

test("undo --session rolls back a whole agent session", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "start" });
  hook(sb, "codex", prompt("one", "x"));
  hook(sb, "codex", bash("one", "edit"));
  write(sb.project, { "a.txt": "session one" });
  hook(sb, "codex", prompt("two", "y"));
  hook(sb, "codex", bash("two", "edit"));
  write(sb.project, { "a.txt": "session two" });
  hook(sb, "codex", prompt("two", "z"));
  hook(sb, "codex", bash("two", "edit"));
  write(sb.project, { "a.txt": "session two, later" });
  cli(sb, ["undo", "--session"]);
  assert.equal(read(sb, "a.txt"), "session one");
});

test("git clean -fdx is undoable: gitignored files are saved first, heavy folders skipped", (t) => {
  const sb = sandbox(t);
  write(sb.project, {
    ".gitignore": "build/\nnode_modules/\n.env\n",
    ".env": "SECRET=1",
    "build/app.js": "bundle",
    "build/css/site.css": "css",
    "node_modules/dep/index.js": "dep",
    "src/main.ts": "main",
  });
  const res = hook(sb, "claude", bash("S", "git clean -fdx"));
  assert.equal(res.stdout, "", "no warning needed, it's undoable");
  for (const p of ["build", "node_modules", ".env"])
    rmSync(join(sb.project, p), { recursive: true, force: true });
  const list = cli(sb, ["list"]).stdout;
  assert.match(list, /also saved 2 gitignored files/);
  const undo = cli(sb, ["undo"]);
  assert.equal(undo.code, 0, undo.stderr);
  assert.equal(read(sb, "build/app.js"), "bundle");
  assert.equal(read(sb, "build/css/site.css"), "css");
  assert.equal(read(sb, ".env"), "SECRET=1");
  assert.equal(
    existsSync(join(sb.project, "node_modules")),
    false,
    "node_modules should not be copied",
  );
});

test("rm -rf of a gitignored folder triggers a deep snapshot too", (t) => {
  const sb = sandbox(t);
  write(sb.project, { ".gitignore": "dist/\n", "dist/index.html": "<h1>", "README.md": "r" });
  hook(sb, "claude", bash("S", "rm -rf dist"));
  rmSync(join(sb.project, "dist"), { recursive: true });
  cli(sb, ["undo"]);
  assert.equal(read(sb, "dist/index.html"), "<h1>");
});

test("undo never deletes gitignored files that appeared later", (t) => {
  const sb = sandbox(t);
  write(sb.project, { ".gitignore": "*.log\n", "a.txt": "a" });
  hook(sb, "claude", bash("S", "x"));
  write(sb.project, { "a.txt": "changed", "debug.log": "important log" });
  cli(sb, ["undo"]);
  assert.equal(read(sb, "a.txt"), "a");
  assert.equal(read(sb, "debug.log"), "important log");
});

test("local SQLite databases are kept even when gitignored", (t) => {
  const sb = sandbox(t);
  write(sb.project, { ".gitignore": "*.db\n", "dev.db": "SQLite format 3 ..." });
  hook(sb, "claude", bash("S", "rm dev.db"));
  rmSync(join(sb.project, "dev.db"));
  cli(sb, ["undo"]);
  assert.equal(read(sb, "dev.db"), "SQLite format 3 ...");
});

test("undo tells you when the branch moved and how to move it back", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "1" });
  gitIn(sb, "add", ".");
  gitIn(sb, "commit", "-qm", "one");
  const before = gitIn(sb, "rev-parse", "HEAD").stdout.trim();
  hook(sb, "claude", bash("S", "git commit -am two"));
  write(sb.project, { "a.txt": "2" });
  gitIn(sb, "commit", "-qam", "two");
  const res = cli(sb, ["undo"]);
  assert.match(res.stdout, /moved since then/);
  assert.match(res.stdout, new RegExp(`git reset ${before.slice(0, 12)}`));
  assert.equal(
    gitIn(sb, "rev-parse", "HEAD").stdout.trim() !== before,
    true,
    "unwreck must not move the branch itself",
  );
});

test("log, show and restore work on single files", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "app.ts": "v1", "other.ts": "o1" });
  hook(sb, "claude", bash("S", "1"));
  write(sb.project, { "app.ts": "v2", "other.ts": "o2" });
  hook(sb, "claude", bash("S", "2"));
  write(sb.project, { "app.ts": "v3" });

  const log = cli(sb, ["log", "app.ts"]);
  assert.equal(log.code, 0, log.stderr);
  assert.match(log.stdout, /History of app\.ts/);
  assert.equal(cli(sb, ["show", "2", "app.ts"]).stdout, "v1");
  assert.equal(cli(sb, ["show", "1", "app.ts"]).stdout, "v2");

  assert.equal(cli(sb, ["restore", "app.ts", "--from", "2"]).code, 0);
  assert.equal(read(sb, "app.ts"), "v1");
  assert.equal(read(sb, "other.ts"), "o2", "restore must only touch the named file");
  assert.equal(cli(sb, ["restore"]).code, 1);
});

test("restore without --from picks the latest different version", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "f.txt": "good" });
  hook(sb, "claude", bash("S", "1"));
  hook(sb, "claude", bash("S", "2"));
  write(sb.project, { "f.txt": "bad" });
  cli(sb, ["restore", "f.txt"]);
  assert.equal(read(sb, "f.txt"), "good");
});

test("find lists deleted files and --restore brings them back", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "src/keep.ts": "k", "src/gone.ts": "g", "docs/old.md": "o" });
  hook(sb, "claude", bash("S", "rm"));
  rmSync(join(sb.project, "src/gone.ts"));
  rmSync(join(sb.project, "docs/old.md"));
  hook(sb, "claude", bash("S", "edit"));
  write(sb.project, { "src/keep.ts": "k2" });
  const find = cli(sb, ["find"]);
  assert.match(find.stdout, /src\/gone\.ts/);
  assert.match(find.stdout, /docs\/old\.md/);
  assert.match(cli(sb, ["find", "*.md"]).stdout, /old\.md/);
  assert.doesNotMatch(cli(sb, ["find", "*.md"]).stdout, /gone\.ts/);
  const restore = cli(sb, ["find", "gone", "--restore"]);
  assert.equal(restore.code, 0, restore.stderr);
  assert.equal(read(sb, "src/gone.ts"), "g");
  assert.equal(read(sb, "src/keep.ts"), "k2", "find --restore must not roll back other files");
  assert.equal(existsSync(join(sb.project, "docs/old.md")), false);
});

test("export copies a step to another folder without touching the project", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "old", "dir/b.txt": "b" });
  hook(sb, "claude", bash("S", "x"));
  write(sb.project, { "a.txt": "new" });
  const dest = join(sb.base, "copy");
  const res = cli(sb, ["export", "1", dest]);
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(tree(dest), { "a.txt": "old", "dir/b.txt": "b" });
  assert.equal(read(sb, "a.txt"), "new");
  assert.equal(cli(sb, ["export", "1", join(sb.project, "inside")]).code, 1);
});

test("--json output is valid and useful", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a" });
  hook(sb, "claude", bash("S", "rm a.txt"));
  rmSync(join(sb.project, "a.txt"));
  const list = JSON.parse(cli(sb, ["list", "--json"]).stdout);
  assert.equal(list.steps[0].step, 1);
  assert.deepEqual(list.steps[0].after.deleted, ["a.txt"]);
  const status = JSON.parse(cli(sb, ["status", "--json"]).stdout);
  assert.equal(status.project.snapshots, 1);
  const stats = JSON.parse(cli(sb, ["stats", "--json"]).stdout);
  assert.equal(stats.byAgent.claude, 1);
  const undo = JSON.parse(cli(sb, ["undo", "--json"]).stdout);
  assert.deepEqual(undo.restored, ["a.txt"]);
});

test("config get/set validates values", (t) => {
  const sb = sandbox(t);
  assert.equal(cli(sb, ["config", "set", "blockRisky", "true"]).code, 0);
  assert.equal(cli(sb, ["config", "get", "blockRisky"]).stdout.trim(), "true");
  assert.equal(cli(sb, ["config", "set", "maxFileBytes", "10mb"]).code, 0);
  assert.equal(cli(sb, ["config", "get", "maxFileBytes"]).stdout.trim(), String(10 * 1024 * 1024));
  assert.equal(cli(sb, ["config", "set", "blockRisky", "maybe"]).code, 1);
  assert.equal(cli(sb, ["config", "set", "nope", "1"]).code, 1);
});

test("completion scripts for bash, zsh and fish", (t) => {
  const sb = sandbox(t);
  for (const shell of ["bash", "zsh", "fish"]) {
    const res = cli(sb, ["completion", shell]);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /undo/);
  }
  assert.equal(cli(sb, ["completion", "powershell"]).code, 1);
});

test("pick refuses to run without a terminal", (t) => {
  const sb = sandbox(t);
  const res = cli(sb, ["pick"]);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /interactive terminal/);
});

test("the picker moves, previews and restores", async (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a0" });
  hook(sb, "claude", bash("S", "one"));
  write(sb.project, { "a.txt": "a1" });
  hook(sb, "claude", bash("S", "two"));
  write(sb.project, { "a.txt": "a2" });
  process.env.UNWRECK_HOME = sb.unwreckHome;
  const { Store } = await import("../dist/store.js");
  const { Picker } = await import("../dist/picker.js");
  const { timeline } = await import("../dist/timeline.js");
  const store = new Store(sb.project);
  const picker = new Picker(store, timeline(store));
  assert.match(picker.render(100, 20), /Bash: two/);
  picker.key("\x1b[B");
  assert.equal(picker.index, 1);
  picker.key("d");
  assert.match(picker.render(100, 30), /revert {2}a\.txt/);
  picker.key("\r");
  assert.equal(picker.mode, "confirm");
  picker.key("n");
  assert.equal(read(sb, "a.txt"), "a2");
  picker.key("\r");
  assert.equal(picker.key("y"), "restored");
  assert.equal(read(sb, "a.txt"), "a0");
  assert.equal(picker.key("q"), "quit");
});

test("MCP server: initialize, list tools, undo through a tool call", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "precious" });
  hook(sb, "claude", bash("S", "rm a.txt"));
  rmSync(join(sb.project, "a.txt"));
  const messages = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "unwreck_timeline", arguments: {} },
    },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "unwreck_undo", arguments: {} },
    },
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "unwreck_undo", arguments: {} },
    },
    { jsonrpc: "2.0", id: 6, method: "nope" },
  ];
  const res = cli(sb, ["mcp"], { input: `${messages.map((m) => JSON.stringify(m)).join("\n")}\n` });
  assert.equal(res.code, 0, res.stderr);
  const replies = res.stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(replies.length, 6, "notifications get no reply");
  assert.equal(replies[0].result.protocolVersion, "2025-06-18");
  assert.equal(replies[0].result.serverInfo.name, "unwreck");
  const names = replies[1].result.tools.map((x) => x.name);
  assert.deepEqual(names.sort(), [
    "unwreck_diff",
    "unwreck_find_deleted",
    "unwreck_redo",
    "unwreck_timeline",
    "unwreck_undo",
  ]);
  assert.equal(
    replies[1].result.tools.find((x) => x.name === "unwreck_undo").annotations.destructiveHint,
    true,
  );
  assert.match(replies[2].result.content[0].text, /Bash: rm a\.txt/);
  assert.match(replies[3].result.content[0].text, /restored 1 file/);
  assert.equal(read(sb, "a.txt"), "precious");
  assert.equal(replies[4].result.isError, true, "nothing left to undo is reported as a tool error");
  assert.equal(replies[5].error.code, -32601);
});

test("init --mcp registers the MCP server for Codex and Gemini, uninstall removes it", (t) => {
  const sb = sandbox(t);
  write(sb.home, { ".codex/config.toml": 'model = "o9"\n', ".gemini/settings.json": "{}" });
  const res = cli(sb, ["init", "--agent", "codex,gemini", "--mcp"]);
  assert.equal(res.code, 0, res.stderr);
  const toml = readFileSync(join(sb.home, ".codex", "config.toml"), "utf8");
  assert.match(toml, /model = "o9"/);
  assert.match(toml, /\[mcp_servers\.unwreck\]/);
  const gemini = JSON.parse(readFileSync(join(sb.home, ".gemini", "settings.json"), "utf8"));
  assert.deepEqual(gemini.mcpServers.unwreck.args.slice(-1), ["mcp"]);
  // Running it twice keeps one entry.
  cli(sb, ["init", "--agent", "codex,gemini", "--mcp"]);
  assert.equal(
    readFileSync(join(sb.home, ".codex", "config.toml"), "utf8").match(/mcp_servers\.unwreck/g)
      .length,
    1,
  );
  cli(sb, ["uninstall"]);
  assert.doesNotMatch(readFileSync(join(sb.home, ".codex", "config.toml"), "utf8"), /unwreck/);
  assert.equal(
    JSON.parse(readFileSync(join(sb.home, ".gemini", "settings.json"), "utf8")).mcpServers,
    undefined,
  );
});

test("deletionTargets finds rm targets inside the project only", () => {
  const root = "/p";
  assert.deepEqual(deletionTargets("rm -rf dist build/out.js", root), ["dist", "build/out.js"]);
  assert.deepEqual(deletionTargets("cd x && rm -r ../y", root, "/p/x"), ["y"]);
  assert.deepEqual(deletionTargets("rm -rf /tmp/z *.log $DIR", root), []);
  assert.deepEqual(deletionTargets("ls dist", root), []);
});

test("paths given through another name for the project folder still count as inside it", {
  skip: process.platform === "win32" ? "symlinks need extra rights on Windows" : false,
}, (t) => {
  // Same situation as Windows short names (RUNNER~1) or macOS /var -> /private/var.
  const sb = sandbox(t);
  const alias = join(sb.base, "alias");
  symlinkSync(sb.project, alias, "dir");
  write(sb.project, { "app.ts": "v1", "dist/out.js": "built", ".gitignore": "dist/\n" });
  hook(sb, "gemini", {
    hook_event_name: "BeforeTool",
    tool_name: "write_file",
    tool_input: { file_path: join(alias, "app.ts") },
  });
  assert.match(cli(sb, ["list"]).stdout, /write_file: app\.ts/);
  write(sb.project, { "app.ts": "v2" });
  const log = cli(sb, ["log", join(alias, "app.ts")]);
  assert.equal(log.code, 0, log.stderr);
  assert.match(log.stdout, /History of app\.ts/);
  assert.deepEqual(deletionTargets(`rm -rf ${join(alias, "dist")}`, alias, alias), ["dist"]);
  assert.deepEqual(deletionTargets(`rm -rf ${join(alias, "dist")}`, sb.project, sb.project), [
    "dist",
  ]);
});
