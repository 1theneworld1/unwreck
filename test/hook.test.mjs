import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, hook, sandbox, write } from "./helpers.mjs";

const snapshotsOf = (sb) => {
  const res = cli(sb, ["list", "--all"]);
  return res.stdout;
};

test("claude: Bash, Edit and Write trigger snapshots, Read does not", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a" });
  const read = hook(sb, "claude", {
    hook_event_name: "PreToolUse",
    tool_name: "Read",
    tool_input: { file_path: "a.txt" },
  });
  assert.equal(read.code, 0);
  assert.equal(read.stdout, "");
  assert.match(snapshotsOf(sb), /No snapshots yet/);
  for (const tool of ["Bash", "Edit", "Write", "MultiEdit"]) {
    assert.equal(
      hook(sb, "claude", {
        hook_event_name: "PreToolUse",
        tool_name: tool,
        tool_input: { command: "x" },
      }).code,
      0,
    );
  }
  assert.match(snapshotsOf(sb), /claude/);
});

test("codex: apply_patch is described by the files it touches", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a" });
  const patch =
    "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** Add File: src/new.ts\n+x\n*** End Patch";
  const res = hook(sb, "codex", {
    hook_event_name: "PreToolUse",
    tool_name: "apply_patch",
    tool_input: { command: patch },
  });
  assert.equal(res.code, 0);
  assert.equal(res.stdout, "");
  assert.match(snapshotsOf(sb), /apply_patch: patch src\/app\.ts, src\/new\.ts/);
});

test("gemini: BeforeTool on run_shell_command and write_file", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a" });
  hook(sb, "gemini", {
    hook_event_name: "BeforeTool",
    tool_name: "write_file",
    tool_input: { file_path: join(sb.project, "b.txt") },
  });
  assert.match(snapshotsOf(sb), /gemini · write_file: b\.txt/);
  const ignored = hook(sb, "gemini", {
    hook_event_name: "BeforeTool",
    tool_name: "read_file",
    tool_input: {},
  });
  assert.equal(ignored.stdout, "");
});

test("risky commands are flagged to the user in Claude Code", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a" });
  const res = hook(sb, "claude", {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "terraform destroy -auto-approve" },
  });
  assert.equal(res.code, 0);
  const out = JSON.parse(res.stdout);
  assert.match(out.systemMessage, /destroys Terraform-managed infrastructure/);
  assert.match(snapshotsOf(sb), /⚠/);
});

test("blockRisky denies risky commands for every agent", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a" });
  mkdirSync(sb.unwreckHome, { recursive: true });
  writeFileSync(join(sb.unwreckHome, "config.json"), JSON.stringify({ blockRisky: true }));
  const cmd = { command: "git push --force origin main" };
  const claude = JSON.parse(
    hook(sb, "claude", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: cmd })
      .stdout,
  );
  assert.equal(claude.hookSpecificOutput.permissionDecision, "deny");
  const codex = JSON.parse(
    hook(sb, "codex", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: cmd }).stdout,
  );
  assert.equal(codex.hookSpecificOutput.permissionDecision, "deny");
  const gemini = JSON.parse(
    hook(sb, "gemini", {
      hook_event_name: "BeforeTool",
      tool_name: "run_shell_command",
      tool_input: cmd,
    }).stdout,
  );
  assert.equal(gemini.decision, "deny");
});

test("a broken payload never fails the agent", (t) => {
  const sb = sandbox(t);
  const res = cli(sb, ["hook", "--agent", "claude"], { input: "{not json" });
  assert.equal(res.code, 0);
  assert.equal(res.stdout, "");
});

test("hooks do nothing in the home folder or when disabled", (t) => {
  const sb = sandbox(t, { git: false });
  const inHome = cli(sb, ["hook", "--agent", "claude"], {
    cwd: sb.home,
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      cwd: sb.home,
      tool_name: "Bash",
      tool_input: { command: "rm -rf x" },
    }),
  });
  assert.equal(inHome.code, 0);
  assert.equal(existsSync(join(sb.unwreckHome, "projects")), false);

  write(sb.project, { "a.txt": "a" });
  sb.env.UNWRECK_DISABLE = "1";
  hook(sb, "claude", {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "x" },
  });
  assert.equal(existsSync(join(sb.unwreckHome, "projects")), false);
});

test("a failure inside the hook is logged, not raised", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a" });
  // Point PATH at nothing so git can't be found.
  sb.env.PATH = join(sb.base, "no-bin");
  sb.env.Path = sb.env.PATH;
  const res = hook(sb, "claude", {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "x" },
  });
  assert.equal(res.code, 0);
  assert.equal(res.stdout, "");
  assert.equal(existsSync(join(sb.unwreckHome, "errors.log")), true);
});

test("a risky step keeps its own row even if nothing changed after it", (t) => {
  const sb = sandbox(t);
  write(sb.project, { "a.txt": "a" });
  hook(sb, "claude", {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "npx prisma migrate reset --force" },
  });
  hook(sb, "claude", {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
  });
  const out = cli(sb, ["list"]).stdout;
  assert.match(out, /prisma migrate reset/);
  assert.match(out, /Bash: ls/);
});
