# MCP server

`unwreck mcp` is a Model Context Protocol server over stdio. With it, the agent can look at unwreck's timeline and undo its own mistakes, for example right after it notices it deleted the wrong folder.

## Setup

```sh
unwreck init --mcp
```

- Claude Code: runs `claude mcp add --scope user unwreck -- <node> <unwreck> mcp` (with `--project`, writes `.mcp.json`). If the `claude` command isn't on your PATH, unwreck prints the command for you.
- Codex CLI: adds `[mcp_servers.unwreck]` to `~/.codex/config.toml`.
- Gemini CLI: adds `mcpServers.unwreck` to `~/.gemini/settings.json`.

`unwreck uninstall` removes these entries again.

## Tools

| Tool | What it does | Annotations |
|---|---|---|
| `unwreck_timeline` | Steps, newest first, with what changed after each | read-only |
| `unwreck_diff` | Changes since a step (`step`, optional `stat`, `paths`) | read-only |
| `unwreck_undo` | Restore files to a step, the start of the turn (`turn: true`), or only some `paths` | destructive |
| `unwreck_redo` | Reverse the last undo | destructive |
| `unwreck_find_deleted` | Deleted files that can be brought back (`pattern`, `restore`) | |

Every tool also takes an optional `cwd` when the agent runs in another folder than the project.

Undo is reversible (`unwreck_redo`, or `unwreck redo` in your terminal), and marked destructive so agents ask for your approval under their normal permission settings.
