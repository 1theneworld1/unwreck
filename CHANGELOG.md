# Changelog

## 0.1.0 (unreleased)

First release.

- Snapshots before every file-changing tool call in Claude Code, Codex CLI and Gemini CLI (`unwreck init`).
- `unwreck undo`, `redo`, `list`, `diff`, `snap`, `prune`, `status`.
- Restores files deleted or changed by shell commands (`rm -rf`, `sed -i`, `mv`, `git checkout .`), which agents' built-in rewind does not cover.
- Never touches your project's `.git` or ignored folders like `node_modules`.
- Keeps small `.env` files even when gitignored.
- Flags commands it can't undo (database, cloud, force-push), with an option to block them.
- `unwreck run -- <command>` for agents without hooks.
