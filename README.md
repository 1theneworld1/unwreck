<div align="center">

# unwreck

**Ctrl-Z for AI coding agents.**

Your agent ran `rm -rf`, `sed -i` or `git checkout .` and your work is gone?<br>
`unwreck undo` brings it back. Works with Claude Code, Codex CLI and Gemini CLI.

```sh
npx unwreck init
```

<img src="demo/demo.svg" alt="An agent runs rm -rf src. npx unwreck undo restores all 5 files." width="760">

</div>

---

## Why

Coding agents now run shell commands on their own, and sometimes those commands destroy work. The built-in safety nets don't cover it:

- **Claude Code's `/rewind` doesn't undo shell commands.** Its docs say a file changed only by Bash "isn't tracked and stays as it is" ([checkpointing docs](https://code.claude.com/docs/en/checkpointing#limitations)). So `rm -rf src` can't be rewound.
- **Codex CLI has no undo.** `/undo` was removed and is one of the most requested features ([openai/codex#9203](https://github.com/openai/codex/issues/9203)).
- **Git only helps if you committed.** Uncommitted edits, new files and `.env` files are exactly what an agent tends to wipe.

unwreck takes a snapshot of your project **right before every tool call that can change files**, from any of these agents, and lets you jump back to any of those points.

## Quick start

```sh
npx unwreck init     # hooks into every agent it finds (Claude Code, Codex CLI, Gemini CLI)
```

Then use your agent as usual. When something goes wrong:

```sh
npx unwreck list     # what happened, newest first
npx unwreck undo     # go back one step (run again to go further)
npx unwreck redo     # changed your mind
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

## What it looks like

```text
$ unwreck list
Timeline for ~/code/myapp (newest first)
  1  just now  a786825   claude · Bash: rm -rf src                             -5
  2  just now  b6e5df6   claude · Edit: src/api.ts                             ~1
  3  just now  ade8869 ⚠ claude · Bash: npx prisma migrate reset --force       no change
     ⚠ resets or force-pushes a Prisma database: unwreck can't undo that part
  4  just now  02fab29   codex · apply_patch: patch src/App.tsx, src/index.ts  ~2

The last column is what changed right after each point: +added ~modified -deleted.

$ unwreck undo
✓ Back to before claude · Bash: rm -rf src (just now, a786825)
  restored 5 files
  ↺ src/App.tsx
  ↺ src/Button.tsx
  ↺ src/Header.tsx
  ↺ src/api.ts
  ↺ src/index.ts
  Changed your mind? unwreck redo puts it back. Run unwreck undo again to go further back.
```

## Supported agents

| Agent                                          | How                                                                    | Snapshots before                                     |
| ---------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------- |
| **Claude Code**                                | `PreToolUse` and `UserPromptSubmit` hooks in `~/.claude/settings.json` | `Bash`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit` |
| **Codex CLI**                                  | `PreToolUse` and `UserPromptSubmit` hooks in `~/.codex/hooks.json`     | `Bash`, `apply_patch`                                |
| **Gemini CLI**                                 | `BeforeTool` and `BeforeAgent` hooks in `~/.gemini/settings.json`      | `run_shell_command`, `write_file`, `replace`         |
| **Anything else** (aider, scripts, other CLIs) | `unwreck run -- <command>` watches the folder while it runs            | every burst of file changes                          |

`unwreck init --agent claude,codex` picks agents by hand. `unwreck init --project` writes the hooks into the current project's settings instead of your user settings.

## How it works

- **Snapshots are git trees in a private repository outside your project** (`~/.local/state/unwreck/projects/<id>`, or `%LOCALAPPDATA%\unwreck` on Windows). unwreck runs git with its own `GIT_DIR` and index, so **your project's `.git` is never read or written**: no commits, no stashes, no index changes. It also works in folders that aren't git repos.
- **Only changed files cost anything.** Git stores each file version once, so a snapshot of an unchanged project is free and a typical snapshot adds a few KB. Snapshots that are identical are merged.
- **Your `.gitignore` is respected**, so `node_modules`, build output and caches are never copied and never touched on undo. One exception on purpose: small `.env` files are kept even when ignored, because losing one hurts.
- **Fast.** In our tests a hook took about 0.2 to 0.3 seconds on a project with 30,000 files plus 50,000 files in `node_modules`.
- **Safe to undo.** Before every restore unwreck saves the current state, so `unwreck redo` can always reverse it. Undo only touches files unwreck tracks.
- **Never breaks your agent.** If anything goes wrong inside unwreck, the hook still exits cleanly and the error goes to `errors.log` in the data folder.
- **Local only.** unwreck makes no network requests.

## What it can't undo

unwreck restores **files in your project folder**. It flags, but can't reverse:

- Changes outside your files: databases (`DROP TABLE`, `prisma migrate reset`), cloud resources (`terraform destroy`, `kubectl delete`), remote git (`git push --force`). The agent's command is marked with ⚠ in `unwreck list`, and Claude Code shows you a warning when it runs. Set `"blockRisky": true` to have these commands denied instead.
- Files outside the project (`rm -rf ~/something`), also flagged.
- Ignored files other than small `.env` files (`git clean -fdx` is flagged), files over 50 MB, and the contents of nested git repositories inside the project.
- Anything that happened before you ran `unwreck init`.

Keep real backups of databases and anything remote, under credentials your agent doesn't have.

## Commands

| Command                                   | What it does                                                               |
| ----------------------------------------- | -------------------------------------------------------------------------- |
| `unwreck init [--agent a,b] [--project]`  | Hook into agents (detected automatically)                                  |
| `unwreck uninstall`                       | Remove the hooks. Snapshots stay until you delete the data folder          |
| `unwreck list [-n 20] [--all]`            | Timeline, newest first. `--all` also shows the saves made before each undo |
| `unwreck undo`                            | Go back one step. Run again to keep going back                             |
| `unwreck undo <n> [-- paths]`             | Jump to step `n`, optionally only for some files or folders                |
| `unwreck undo --dry-run`                  | Show what undo would change, change nothing                                |
| `unwreck redo`                            | Reverse the last undo                                                      |
| `unwreck diff [n] [--stat]`               | What changed since step `n` (default: the latest)                          |
| `unwreck snap [-m note]`                  | Take a snapshot by hand                                                    |
| `unwreck run -- <command>`                | Watch any command or agent that has no hooks                               |
| `unwreck status`                          | What is hooked, where snapshots live, how much space they use              |
| `unwreck prune [--days 30] [--keep 2000]` | Delete old snapshots (also happens automatically)                          |

## Configuration

Optional `config.json` in the data folder (`unwreck status` prints where):

```json
{
  "blockRisky": false,
  "maxFileBytes": 52428800
}
```

- `blockRisky`: deny commands that change things unwreck can't restore, instead of only flagging them.
- `maxFileBytes`: new files larger than this are left out of snapshots.
- A `.unwreckignore` file in your project root (gitignore syntax) leaves more paths out.
- `UNWRECK_HOME` moves the data folder. `UNWRECK_DISABLE=1` turns the hooks off for a session.

## FAQ

**Isn't this just git?** It uses git's storage, but you don't have to commit, it captures the moment before each agent action (including uncommitted and new files), and it never touches your repository or history.

**How is this different from a command blocker?** Blockers (deny-lists of dangerous commands) stop the commands they know about. unwreck lets you recover from the ones nobody predicted: a wrong `sed -i`, a `mv` over the wrong file, a "cleanup" script. They work well together.

**Does it slow my agent down?** About a fifth of a second per file-changing tool call in our tests. Reads and searches are skipped entirely.

**Where is my data, and how do I remove it?** Only on your machine, in the data folder `unwreck status` shows. Run `unwreck uninstall`, then delete that folder.

**Which platforms?** macOS, Linux and Windows, with Node 20+ and git on your PATH. The test suite runs on all three in CI.

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
