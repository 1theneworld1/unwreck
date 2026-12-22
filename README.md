<div align="center">

# unwreck

**Ctrl-Z for AI coding agents.**

Your agent ran `rm -rf`, `git clean -fdx` or a bad `sed -i`, and your work is gone?<br>
`unwreck undo` brings it back. Works with Claude Code, Codex CLI, Gemini CLI, and anything else.

```sh
npx unwreck init
```

<img src="demo/demo.svg" alt="An agent runs rm -rf src. npx unwreck undo restores all 5 files." width="760">

[Why](#why) · [Quick start](#quick-start) · [Features](#features) · [How it works](#how-it-works) · [Limits](#what-it-cant-undo) · [Commands](#commands) · [Docs](docs/)

</div>

---

## Why

Coding agents run shell commands on their own now, and sometimes those commands destroy work. The built-in safety nets don't cover it:

- **Claude Code's `/rewind` skips files that only shell commands changed.** Its docs say a file changed only by Bash "isn't tracked and stays as it is" ([checkpointing docs](https://code.claude.com/docs/en/checkpointing#limitations)). So `rm -rf src` can't be rewound.
- **Codex CLI has no undo.** Bringing back `/undo` is one of its most upvoted requests ([openai/codex#9203](https://github.com/openai/codex/issues/9203)).
- **Git only helps if you committed.** Uncommitted edits, new files, `.env` files and build output are exactly what an agent tends to wipe.

unwreck takes a snapshot of your project **right before every tool call that can change files**, from any of these agents, and lets you go back to any of those points, a whole agent turn at a time, or one file at a time.

## Quick start

```sh
npx unwreck init          # hooks into every agent it finds
```

Then use your agent as usual. When something goes wrong:

```sh
npx unwreck undo --turn   # undo everything the agent changed since your last message
npx unwreck pick          # or browse the timeline with the arrow keys
npx unwreck redo          # changed your mind
```

Restart agent sessions that were already open so they pick up the hooks. Codex asks you to trust new hooks once: run `/hooks` inside Codex.

<details>
<summary>Install globally instead of using npx</summary>

```sh
npm install -g unwreck
unwreck init
```

Either way, `init` copies unwreck's few files into its own data folder, so the hooks keep working even if the npx cache is cleaned.
</details>

## Features

- **Undo a whole agent turn.** `unwreck undo --turn` goes back to the moment you sent your last message, however many files and commands the agent touched since. `--session` goes back to the start of the agent session.
- **Undo shell commands, not just edits.** `rm -rf`, `mv`, `sed -i`, `git checkout .`, `git reset --hard`, scripts: anything that changed files in your project.
- **Gitignored files too, when it matters.** Before `git clean -x` or `rm -rf` on an ignored folder (like `dist/`), unwreck also saves the ignored files, so they come back on undo. Small `.env` files and local SQLite databases are always kept.
- **Single files.** `unwreck log <file>` shows every saved version, `unwreck restore <file>` brings one back, `unwreck find` lists deleted files you can recover.
- **Interactive picker.** `unwreck pick`: move through the timeline with the arrow keys, preview what would change, press Enter to go back.
- **Agents can fix their own mistakes.** `unwreck init --mcp` adds an MCP server, so the agent itself can look at the timeline and undo what it broke (with your usual tool approval).
- **Warns about what no local undo can fix.** `DROP TABLE`, `prisma migrate reset`, `terraform destroy`, `kubectl delete`, `git push --force` and more are flagged; set `blockRisky` to have them denied.
- **Tells you when commits moved.** If the agent committed or reset since the point you undo to, unwreck tells you and gives the exact `git reset` to move the branch back. It never moves your branch itself.
- **Never touches your `.git`**, works in folders that aren't git repos, zero runtime dependencies, no network calls.

## What it looks like

```text
$ unwreck list
Timeline for ~/code/myapp (newest first)
  ┄ turn: “the build is broken, clean everything and start fresh”
  1  just now  b3de2d1   claude · Bash: rm -rf src                                     -6
  2  just now  70cccde ⚠ claude · Bash: npx prisma migrate reset --force               no change
     ⚠ resets or force-pushes a Prisma database: unwreck can't undo that part
  3  just now  cb47f70 ◆ claude · Bash: git clean -fdx                                 -1
     ◆ also saved 1 gitignored file before this command
  4  just now  349467a   claude · you: the build is broken, clean everything and sta…  no change
  ┄ turn: “move the API client to its own module”
  5  just now  02b3d2c   claude · Write: src/client.ts                                 +1
  6  just now  3170bc1   claude · Edit: src/api.ts                                     ~1

$ unwreck undo --turn
✓ Back to before claude · you: the build is broken, clean everything and start fresh (just now, 349467a)
  restored 7 files, brought back 1 gitignored file
  ↺ .env
  ↺ src/App.tsx
  ↺ src/Button.tsx
  ↺ src/Header.tsx
  ↺ src/api.ts
  ↺ src/client.ts
  ↺ src/index.ts
  ↺ dist/app.js
  Changed your mind? unwreck redo puts it back.
```

The last column of `list` is what changed right after each point: `+` added, `~` modified, `-` deleted.

## Supported agents

| Agent | How | Snapshots before |
|---|---|---|
| **Claude Code** | `PreToolUse` and `UserPromptSubmit` hooks in `~/.claude/settings.json` | `Bash`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit` |
| **Codex CLI** | `PreToolUse` and `UserPromptSubmit` hooks in `~/.codex/hooks.json` | `Bash`, `apply_patch` |
| **Gemini CLI** | `BeforeTool` and `BeforeAgent` hooks in `~/.gemini/settings.json` | `run_shell_command`, `write_file`, `replace` |
| **Anything else** (aider, scripts, other CLIs) | `unwreck run -- <command>` watches the folder while it runs | every burst of file changes |

`unwreck init --agent claude,codex` picks agents by hand. `--project` writes the hooks into the current project's settings instead of your user settings (Claude Code only runs project hooks in folders you've trusted). More in [docs/agents.md](docs/agents.md).

## How it works

- **Snapshots are git trees in a private repository outside your project** (`~/.local/state/unwreck/projects/<id>`, or `%LOCALAPPDATA%\unwreck` on Windows). unwreck runs git with its own `GIT_DIR` and index, so **your project's `.git` is never written**: no commits, no stashes, no index changes. It only reads where `HEAD` points, to warn you when commits moved.
- **Only changed files cost anything.** Git stores each file version once, so a snapshot of an unchanged project is free and identical snapshots are merged.
- **Your `.gitignore` is respected**: `node_modules`, build output and caches aren't copied on every snapshot, and **undo never deletes a gitignored file**.
- **Fast.** In our tests a hook took about 0.3 seconds on a project with 30,000 files plus 50,000 files in `node_modules`, and about 0.4 seconds for a deep snapshot before `git clean -fdx`.
- **Safe to undo.** Before every restore unwreck saves the current state, so `unwreck redo` can always reverse it.
- **Never breaks your agent.** If anything goes wrong inside unwreck, the hook still exits cleanly and the error goes to `errors.log` in the data folder.
- **Local only.** unwreck makes no network requests.

Details: [docs/how-it-works.md](docs/how-it-works.md).

## What it can't undo

unwreck restores **files in your project folder**. It flags, but can't reverse:

- Changes outside your files: databases (`DROP TABLE`, `prisma migrate reset`), cloud resources (`terraform destroy`, `kubectl delete`), remote git (`git push --force`). Claude Code shows you a warning when the agent runs one; set `blockRisky` to deny them.
- Files outside the project (`rm -rf ~/something`), also flagged.
- Stashes and reflog entries inside `.git` (`git stash clear` is flagged).
- Heavy ignored folders like `node_modules`, files over 50 MB, and the contents of nested git repositories.
- Anything that happened before you ran `unwreck init`.

Keep real backups of databases and anything remote, under credentials your agent doesn't have.

## Commands

| Command | What it does |
|---|---|
| `unwreck init [--agent a,b] [--project] [--mcp]` | Hook into agents (detected automatically). `--mcp` adds the MCP server |
| `unwreck uninstall` | Remove hooks and MCP entries. Snapshots stay until you delete the data folder |
| `unwreck status` | What is hooked, where snapshots live, how much space they use |
| `unwreck pick` | Browse the timeline interactively and undo to any point |
| `unwreck list [-n 20] [--all]` | Timeline, newest first, grouped by your messages |
| `unwreck undo` | Go back one step. Run again to keep going back |
| `unwreck undo --turn` / `--session` | Undo the agent's whole last turn / whole session |
| `unwreck undo <n> [-- paths]` | Jump to step `n`, optionally only for some files or folders |
| `unwreck undo --dry-run` | Show what undo would change, change nothing |
| `unwreck redo` | Reverse the last undo |
| `unwreck diff [n] [--stat]` | What changed since step `n` (default: the latest) |
| `unwreck log <file>` | Every saved version of a file |
| `unwreck show <n> <file>` | Print a file as it was at step `n` |
| `unwreck restore <file...> [--from n]` | Bring back files, leave everything else as it is |
| `unwreck find [pattern] [--restore]` | Deleted files you can bring back (`*.ts` style patterns work) |
| `unwreck export <n> <dir>` | Copy step `n` into another folder without touching the project |
| `unwreck snap [-m note]` | Take a snapshot by hand |
| `unwreck run -- <command>` | Watch any command or agent that has no hooks |
| `unwreck stats` | Snapshots, undos and flagged commands for this project |
| `unwreck config [get\|set] ...` | Settings (below) |
| `unwreck prune [--days N] [--keep N]` | Delete old snapshots (also happens automatically) |
| `unwreck completion bash\|zsh\|fish` | Shell completion |

`list`, `undo`, `log`, `find`, `status` and `stats` take `--json` for scripts and integrations.

## Configuration

```sh
unwreck config set blockRisky true      # deny risky commands instead of only flagging them
unwreck config set maxFileBytes 100mb   # skip new files larger than this (default 50mb)
unwreck config set keepDays 14          # auto-prune snapshots older than this (default 30)
unwreck config set keepCount 1000       # keep at most this many per project (default 2000)
```

A `.unwreckignore` file in your project root (gitignore syntax) leaves more paths out. `UNWRECK_HOME` moves the data folder; `UNWRECK_DISABLE=1` turns the hooks off for a session.

## FAQ

**Isn't this just git?** It uses git's storage, but you don't have to commit, it captures the moment before each agent action (including uncommitted and new files), it groups changes by your messages, and it never touches your repository or history.

**How is this different from a command blocker?** Blockers stop the commands they know about. unwreck lets you recover from the ones nobody predicted: a wrong `sed -i`, a `mv` over the wrong file, a "cleanup" script. They work well together.

**How is it different from Claude Code's checkpoints?** Checkpoints track Claude's own edit tool. unwreck also covers shell commands, gitignored files before `git clean`, whole agent turns, and works the same way in Codex and Gemini. See [docs/comparison.md](docs/comparison.md).

**Does it slow my agent down?** About a third of a second per file-changing tool call in our tests. Reads and searches are skipped entirely.

**Can the agent undo things by itself?** With `unwreck init --mcp`, yes: it gets `unwreck_timeline`, `unwreck_diff`, `unwreck_undo`, `unwreck_redo` and `unwreck_find_deleted` tools. Undo is marked destructive, so your agent asks you first under its normal permission rules. See [docs/mcp.md](docs/mcp.md).

**Where is my data, and how do I remove it?** Only on your machine, in the data folder `unwreck status` shows. Run `unwreck uninstall`, then delete that folder.

**Which platforms?** macOS, Linux and Windows, with Node 20+ and git on your PATH. The test suite runs on all three in CI.

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
