# Changelog

## 0.1.0 (unreleased)

First release.

- Snapshots before every file-changing tool call in Claude Code, Codex CLI and Gemini CLI (`unwreck init`), grouped by your messages.
- `unwreck undo`, `undo --turn` (everything since your last message), `undo --session`, `undo <n> [-- paths]`, `undo --dry-run`, `redo`.
- `unwreck pick`: interactive timeline with preview.
- Single files: `log`, `show`, `restore`, and `find` for deleted files.
- Restores files changed by shell commands (`rm -rf`, `sed -i`, `mv`, `git checkout .`), which agents' built-in rewind does not cover when the agent's edit tool never touched those files.
- Deep snapshots of gitignored files before `git clean -x` or `rm` of ignored paths; small `.env` files and local SQLite databases are always kept.
- Undo never deletes gitignored files, never touches your `.git`, and tells you when your branch moved since the snapshot.
- Flags commands it can't undo (database, cloud, force-push), with `blockRisky` to deny them.
- MCP server (`unwreck mcp`, set up with `init --mcp`) so agents can undo their own mistakes.
- `export`, `stats`, `config`, `prune`, `completion`, `--json` output, and `unwreck run -- <command>` for agents without hooks.
