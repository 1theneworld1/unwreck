# unwreck next to other safety nets

| | unwreck | Claude Code checkpoints | Codex CLI | Git | Command blockers |
|---|---|---|---|---|---|
| Undo edits made by the agent's edit tool | ✓ | ✓ | no undo command | if committed | — |
| Undo files changed by shell commands (`rm`, `mv`, `sed -i`) | ✓ | not tracked (per its docs) | — | if committed | prevents known ones |
| Uncommitted and new files | ✓ | edit-tool files only | — | ✗ | — |
| Gitignored files before `git clean -x` | ✓ (deep snapshot) | ✗ | — | ✗ | prevents if listed |
| Undo a whole turn | ✓ `undo --turn` | ✓ (rewind to a message) | — | — | — |
| Works across Claude Code, Codex, Gemini | ✓ | Claude Code only | — | ✓ | varies |
| Databases, cloud, remote git | flags them, can block | ✗ | ✗ | ✗ | can block |

Sources: [Claude Code checkpointing limitations](https://code.claude.com/docs/en/checkpointing#limitations); [request to bring back /undo in Codex](https://github.com/openai/codex/issues/9203). Checked December 2026; these tools change quickly.

unwreck works well together with a command blocker: the blocker stops what's known to be dangerous, unwreck recovers from everything else.
