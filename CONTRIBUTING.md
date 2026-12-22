# Contributing to unwreck

Thanks for helping. unwreck protects people's files, so the bar is: **never lose data, never break the agent.**

## Setup

```sh
git clone https://github.com/1theneworld1/unwreck
cd unwreck
npm install
npm run check   # lint + type check + tests
```

You need Node 20+ and git. The tests create throwaway folders in your temp directory and point unwreck at a private data folder, so they never touch your real projects or agent settings.

## Try your build

```sh
npm run build
node dist/cli.js --help
UNWRECK_HOME=/tmp/unwreck-dev node dist/cli.js snap -m test
```

## How it works (5 minutes)

- `src/store.ts`: snapshots are git trees in a private bare repo under the data folder (`~/.local/state/unwreck/projects/<id>/`). We use `GIT_DIR`, `GIT_WORK_TREE` and a private `GIT_INDEX_FILE`, so the project's own `.git` is never read or written. Each snapshot is a parentless commit with a JSON message, pointed to by `refs/unwreck/snaps/<time>`.
- `src/hook.ts`: what runs when an agent is about to use a tool. It must stay fast, print nothing except JSON the agent understands, and always exit 0 on internal errors (they go to `errors.log`).
- `src/install.ts`: merges unwreck's hooks into Claude Code, Codex CLI and Gemini CLI settings without touching anything else, and copies the runtime to the data folder.
- `src/risk.ts`: flags commands whose effects live outside your files (databases, cloud, force-push), and finds `rm` targets for deep snapshots.
- `src/timeline.ts`: shared logic for the timeline, picking an undo target (step, turn, session, file), file history and deleted-file search.
- `src/commands.ts` and `src/cli.ts`: the commands people type.
- `src/picker.ts`: the interactive picker (a pure state machine plus a small terminal loop).
- `src/mcp.ts`: the MCP server over stdio.
- `docs/how-it-works.md` describes the store layout and restore rules in more detail.

## Rules for changes

1. Add a test for every behaviour change. Restores need a test that compares the whole tree before and after.
2. Hooks must not slow agents down. Measure on a big repo before and after if you touch `writeTree`.
3. No runtime dependencies. The package must stay a few small files that install in seconds.
4. Keep output short and friendly. Say what happened and what to type next.

## Adding an agent

Agents need a hook that runs a command before tools that change files and passes JSON on stdin. Add the settings location in `agentTargets`, the hook shape in `ourGroups`, the tool names in `MUTATING_TOOLS`, and tests in `test/hook.test.mjs` and `test/install.test.mjs`. If the agent has no hooks, `unwreck run -- <agent>` already works.

## Reporting bugs

Use the bug template. Include `unwreck status` output and, if present, `errors.log`. Never paste secrets.
