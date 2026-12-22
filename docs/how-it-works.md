# How unwreck works

## When snapshots happen

`unwreck init` adds hooks to your agents. A hook is a small command the agent runs at certain moments and sends a JSON description of what it is about to do.

- **Before a tool that can change files** (Claude Code `Bash`/`Edit`/`Write`/`MultiEdit`/`NotebookEdit`, Codex `Bash`/`apply_patch`, Gemini `run_shell_command`/`write_file`/`replace`), unwreck snapshots the project. Reads and searches are ignored.
- **When you send a message** (`UserPromptSubmit`, or Gemini's `BeforeAgent`), unwreck starts a new *turn*. Every snapshot until your next message carries that turn's id and the first part of your message. That's what `unwreck undo --turn` and the grouped `unwreck list` use.

If nothing changed since the latest snapshot, no new snapshot is made: the latest row is relabelled with the newer action, so each row names the action that came right after it. Rows with a warning, or with saved ignored files, are always kept.

## Where snapshots live

```
~/.local/state/unwreck/            (XDG_STATE_HOME, or %LOCALAPPDATA%\unwreck on Windows, or UNWRECK_HOME)
  config.json                      settings
  runtime/                         copy of unwreck used by the hooks
  errors.log                       anything that went wrong inside a hook
  projects/<id>/                   one per project (id = hash of the project path)
    repo.git/                      private git repository
    index                          private index
    turns/<session>.json           current turn per agent session
```

unwreck runs git with `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE` pointing at this store. Your project's own `.git` is never written. unwreck only reads where its `HEAD` points (`git rev-parse HEAD`), to tell you when the branch moved.

Each snapshot is a commit without parents. Its message is JSON: time, agent, tool, command, session, turn, warning, git `HEAD`, and, for deep snapshots, the id of a second tree with ignored files. A ref `refs/unwreck/snaps/<time>-<random>` points at it. Git stores each file version once, so snapshots cost only what changed. `git gc --auto` packs objects in the background.

## What's in a snapshot

Everything git would see in your project, following your `.gitignore` files, unwreck's own default excludes (`node_modules`, `.venv`, `__pycache__`, caches) and an optional `.unwreckignore`, minus new files above `maxFileBytes`.

Two kinds of gitignored files are always included because losing them hurts: small `.env` files (up to 1 MB) and local SQLite databases (`*.db`, `*.sqlite`, `*.sqlite3` and their `-wal` files, up to `maxFileBytes`). Stop your dev server before undoing a database that it has open.

### Deep snapshots

Before a command that deletes gitignored files (`git clean -x`, or `rm` of a path that is ignored), unwreck also saves the ignored files, except heavy folders such as `node_modules`, `.venv`, `target`, `vendor` and caches, up to 250 MB and 20,000 files. They are stored as a separate tree, so ordinary snapshots stay small. When you undo to a point at or before a deep snapshot, those files come back too. `unwreck list` marks deep snapshots with ◆.

## How undo picks a point

- `unwreck undo`: the newest snapshot that differs from your files now. If your files already match a snapshot (because you just undid to it), it goes one further back.
- `unwreck undo --turn`: the snapshot taken when you sent the message of the latest turn that changed something. Run it again to go back one more turn.
- `unwreck undo --session`: the first snapshot of the latest agent session.
- `unwreck undo <n>`: step `n` of `unwreck list`.
- `unwreck restore <file>`: the newest snapshot where that file differs from now, touching only that file.

## How a restore works

1. unwreck saves the current state as a hidden "pre-restore" snapshot (shown with `unwreck list --all`). `unwreck redo` restores that.
2. It compares the current tree with the target.
3. Files the target doesn't have are deleted, **unless they are gitignored now** (they are reported as kept).
4. Changed and missing files are written from the target.
5. Saved ignored files from the nearest deep snapshot are written back where they differ.
6. If the project's branch moved since the target, it prints the `git reset` you can run. It never moves the branch itself.

## Safety rules in the code

- Hooks never fail the agent: any error is caught, logged to `errors.log`, and the hook exits 0 with no output.
- A lock directory serializes hooks that run at the same time, so the private index never gets corrupted.
- Hooks do nothing in your home folder or the filesystem root (too broad to snapshot).
- Settings files are only edited after they parse as JSON; a backup is written next to the first one changed (`*.unwreck-backup`).
