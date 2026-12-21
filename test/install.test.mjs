import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, sandbox, tree, write } from "./helpers.mjs";

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

function fakeAgents(sb) {
  for (const d of [".claude", ".codex", ".gemini"])
    mkdirSync(join(sb.home, d), { recursive: true });
}

test("init hooks every detected agent and keeps existing settings", (t) => {
  const sb = sandbox(t);
  fakeAgents(sb);
  const claudeFile = join(sb.home, ".claude", "settings.json");
  writeFileSync(
    claudeFile,
    JSON.stringify({
      model: "opus",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-guard.sh" }] }],
      },
    }),
  );
  const res = cli(sb, ["init"]);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Claude Code/);
  assert.match(res.stdout, /Codex CLI/);
  assert.match(res.stdout, /Gemini CLI/);

  const claude = readJson(claudeFile);
  assert.equal(claude.model, "opus");
  assert.equal(claude.hooks.PreToolUse.length, 2);
  assert.equal(claude.hooks.PreToolUse[0].hooks[0].command, "my-guard.sh");
  assert.match(claude.hooks.PreToolUse[1].hooks[0].command, /hook --agent claude/);
  assert.ok(claude.hooks.UserPromptSubmit);
  assert.ok(existsSync(`${claudeFile}.unwreck-backup`));

  const codex = readJson(join(sb.home, ".codex", "hooks.json"));
  assert.equal(codex.hooks.PreToolUse[0].matcher, "Bash|apply_patch");
  const gemini = readJson(join(sb.home, ".gemini", "settings.json"));
  assert.equal(gemini.hooks.BeforeTool[0].hooks[0].timeout, 30000);
  assert.ok(existsSync(join(sb.unwreckHome, "runtime", "cli.js")));
});

test("init twice does not duplicate hooks", (t) => {
  const sb = sandbox(t);
  fakeAgents(sb);
  cli(sb, ["init"]);
  const res = cli(sb, ["init"]);
  assert.match(res.stdout, /already set up/);
  const claude = readJson(join(sb.home, ".claude", "settings.json"));
  assert.equal(claude.hooks.PreToolUse.length, 1);
});

test("uninstall removes only unwreck's hooks", (t) => {
  const sb = sandbox(t);
  fakeAgents(sb);
  const geminiFile = join(sb.home, ".gemini", "settings.json");
  writeFileSync(geminiFile, JSON.stringify({ theme: "dark" }));
  cli(sb, ["init"]);
  const res = cli(sb, ["uninstall"]);
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(readJson(geminiFile), { theme: "dark" });
  assert.equal(readJson(join(sb.home, ".codex", "hooks.json")).hooks, undefined);
});

test("a settings file that isn't valid JSON is left alone", (t) => {
  const sb = sandbox(t);
  fakeAgents(sb);
  const claudeFile = join(sb.home, ".claude", "settings.json");
  writeFileSync(claudeFile, "{ this is: broken");
  const res = cli(sb, ["init", "--agent", "claude"]);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /not valid JSON/);
  assert.equal(readFileSync(claudeFile, "utf8"), "{ this is: broken");
});

test("--agent picks agents by hand, --project writes project settings", (t) => {
  const sb = sandbox(t);
  const res = cli(sb, ["init", "--agent", "claude", "--project"]);
  assert.equal(res.code, 0, res.stderr);
  assert.ok(existsSync(join(sb.project, ".claude", "settings.local.json")));
  assert.equal(existsSync(join(sb.home, ".claude", "settings.json")), false);
  assert.equal(cli(sb, ["init", "--agent", "cursor"]).code, 1);
});

test("init with no agents found explains what to do", (t) => {
  const sb = sandbox(t);
  sb.env.PATH = join(sb.base, "empty-bin");
  sb.env.Path = sb.env.PATH;
  const out = cli(sb, ["init"]);
  assert.match(out.stdout, /couldn't find/);
});

test("end to end: the installed hook command protects a real deletion", {
  skip: process.platform === "win32",
}, (t) => {
  const sb = sandbox(t);
  fakeAgents(sb);
  cli(sb, ["init"]);
  const claude = readJson(join(sb.home, ".claude", "settings.json"));
  const command = claude.hooks.PreToolUse[0].hooks[0].command;
  write(sb.project, { "src/index.ts": "export {}\n", "package.json": "{}" });
  const before = tree(sb.project);

  // What Claude Code does: pipe the tool call into the hook command, then run the tool.
  const payload = JSON.stringify({
    hook_event_name: "PreToolUse",
    cwd: sb.project,
    tool_name: "Bash",
    tool_input: { command: "rm -rf src package.json" },
  });
  const hookRun = spawnSync("sh", ["-c", command], {
    input: payload,
    env: sb.env,
    cwd: sb.project,
    encoding: "utf8",
  });
  assert.equal(hookRun.status, 0, hookRun.stderr);
  rmSync(join(sb.project, "src"), { recursive: true });
  rmSync(join(sb.project, "package.json"));

  // The runtime copy keeps working even if the original package disappears.
  const status = cli(sb, ["status"]);
  assert.match(status.stdout, /✓ Claude Code/);
  const undo = cli(sb, ["undo"]);
  assert.equal(undo.code, 0, undo.stderr);
  assert.deepEqual(tree(sb.project), before);
});

test("run -- wraps an agent without hooks", { skip: process.platform === "win32" }, (t) => {
  const sb = sandbox(t);
  write(sb.project, {
    "keep.txt": "important",
    "agent.sh": "sleep 1\nrm keep.txt\necho done > out.txt\nsleep 2\n",
  });
  const res = cli(sb, ["run", "--", "sh", "agent.sh"]);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(existsSync(join(sb.project, "keep.txt")), false);
  const undo = cli(sb, ["undo"]);
  assert.equal(undo.code, 0, undo.stderr);
  assert.equal(readFileSync(join(sb.project, "keep.txt"), "utf8"), "important");
  assert.equal(existsSync(join(sb.project, "out.txt")), false);
});
