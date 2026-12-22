# Setting up agents

`unwreck init` finds agents by their config folders (`~/.claude`, `~/.codex`, `~/.gemini`) or their commands on your PATH, and adds unwreck's hooks next to any hooks you already have. Run `unwreck status` to see what is hooked. Restart sessions that were already open.

## Claude Code

- File: `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`). With `--project`: `.claude/settings.local.json` in the project.
- Hooks: `PreToolUse` with matcher `Bash|Edit|Write|MultiEdit|NotebookEdit`, and `UserPromptSubmit`.
- Warnings: for risky commands, unwreck returns a `systemMessage`, which Claude Code shows to you.
- Note: Claude Code ignores hooks in a project's `.claude` files until you trust that folder. User-level setup (the default) doesn't have this limit.

## Codex CLI

- File: `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`). With `--project`: `.codex/hooks.json`.
- Hooks: `PreToolUse` with matcher `Bash|apply_patch`, and `UserPromptSubmit`.
- **Trust once:** Codex skips new or changed hooks until you review them. Open Codex and run `/hooks`, then trust unwreck's. Run it again after `unwreck init` updates the hooks.
- MCP (`--mcp`): an `[mcp_servers.unwreck]` block in `~/.codex/config.toml`, between `# >>> unwreck mcp >>>` markers.

## Gemini CLI

- File: `~/.gemini/settings.json`. With `--project`: `.gemini/settings.json`.
- Hooks: `BeforeTool` with matcher `run_shell_command|write_file|replace`, and `BeforeAgent`.
- MCP (`--mcp`): `mcpServers.unwreck` in the same file.

## Any other agent

```sh
unwreck run -- aider
unwreck run -- ./my-agent-script.sh
```

unwreck takes a snapshot when the command starts, after every burst of file changes (file watching), and when it exits. Turns are one per run.

## Several agents on one project

They share one timeline. Each row shows which agent made it.

## Turning it off

- For one session: `UNWRECK_DISABLE=1`.
- Everywhere: `unwreck uninstall` (snapshots stay; delete the data folder from `unwreck status` to remove them).
