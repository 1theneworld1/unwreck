# Launch kit for unwreck 0.1.0

Nothing here has been posted. Every text waits for the owner's go-ahead. Check each community's
self-promotion rules on the day.

## GitHub repository settings

- **Description:** Ctrl-Z for AI coding agents. Undo anything Claude Code, Codex or Gemini CLI did to your files, including rm -rf.
- **Website:** leave empty until there is a landing page.
- **Topics:** `claude-code`, `codex`, `gemini-cli`, `ai-agents`, `coding-agent`, `undo`, `rewind`, `checkpoint`, `developer-tools`, `cli`, `safety`
- **Social preview image:** a 1280×640 frame from the demo (the "✓ Back to before … rm -rf src" moment).

## Before launch day (checklist)

1. Create the repo, push, and let CI go green on Linux, macOS and Windows.
2. `npm publish` (name `unwreck` was free on 22 Dec 2026, check again).
3. Try `npx unwreck init` on a fresh machine with real Claude Code, Codex and Gemini sessions; record the 15-second video below from a real session.
4. Put the video or a GIF at the top of the README (GitHub renders the SVG demo already; npm doesn't, so use an absolute image URL there).
5. Have 2 or 3 people install it the day before, so the first issues come from real use.

## 15-second video (shot list)

1. 0-3 s: terminal with `ls src` showing files. Caption: "my agent, cleaning up".
2. 3-6 s: the agent runs `rm -rf src`. `ls src`: "No such file or directory". Caption: "/rewind can't undo this".
3. 6-11 s: type `npx unwreck undo`. The ✓ and the list of restored files.
4. 11-15 s: `ls src`, files are back. End card: "unwreck — Ctrl-Z for AI coding agents · npx unwreck init".

## Show HN (post Tuesday to Thursday, about 8-9 AM US Eastern)

**Title:** Show HN: Unwreck – Ctrl-Z for AI coding agents (undo rm -rf, not just edits)

**URL:** https://github.com/1theneworld1/unwreck

**First comment (post right after submitting):**

> Hi HN. I built unwreck because coding agents can delete uncommitted work with a single shell command, and the usual undo doesn't cover it.
>
> The built-in checkpoints follow the agent's own edit tool. Claude Code's docs say a file changed only by Bash "isn't tracked", and Codex removed /undo (bringing it back is one of its most upvoted issues). So `rm -rf src`, `sed -i` or `git checkout .` can't be rewound, and git only helps if you committed.
>
> unwreck hooks into Claude Code, Codex CLI and Gemini CLI. Right before every tool call that can change files, it snapshots the project into a private git object store outside your repo (its own GIT_DIR and index, so your .git is never written). Snapshots are grouped by your messages, so `unwreck undo --turn` rolls back everything the agent did since your last prompt. `unwreck pick` is an interactive timeline, `unwreck find` brings back deleted files, and with `init --mcp` the agent can undo its own mistakes through an MCP server.
>
> Details: respects .gitignore, but before `git clean -x` or `rm` of an ignored folder it saves the ignored files too (minus node_modules and friends); keeps small .env files and local SQLite DBs; undo never deletes ignored files; about 0.3 s per hook on a 30k-file repo in my tests; zero runtime dependencies; no network calls. It flags what no local undo can fix (DROP TABLE, terraform destroy, git push --force), with an option to block those.
>
> What it can't do: anything remote, files outside the project, nested repos. I'd love feedback on the snapshot format and on agents I should support next.

## X / Twitter (thread)

1. Your AI agent just ran `rm -rf src`.
   Claude Code's /rewind can't bring back files that only a shell command touched. Codex has no undo at all.
   So I built one: `npx unwreck init` 🧵 [video]
2. unwreck snapshots your project right before every tool call that can change files, in Claude Code, Codex CLI and Gemini CLI.
   Then: `unwreck undo --turn` rolls back everything the agent did since your last message.
3. It even brings back gitignored files after `git clean -fdx`. Never writes to your .git, skips node_modules, keeps your .env, ~0.3 s per tool call, 100% local.
3b. `unwreck pick` gives you an interactive timeline. `unwreck init --mcp` lets the agent undo its own mistakes.
4. It also warns you when the agent is about to do something no local undo can fix: DROP TABLE, terraform destroy, git push --force.
5. Open source, MIT: github.com/1theneworld1/unwreck
   Tell me which agent to support next.

## Reddit

Check each subreddit's rules on self-promotion first, post as a person, and answer every comment.

**r/ClaudeAI** — Title: "I built an undo for Claude Code that also covers files only Bash touched (rm -rf, sed -i)"

> /rewind only tracks files that Claude's edit tools touched; the docs say a file changed only by Bash isn't tracked. So an `rm -rf` on uncommitted files Claude never edited can't be rewound. I made unwreck for that: a PreToolUse hook that snapshots the project before every Bash/Edit/Write call, outside your repo. `unwreck undo` restores, `unwreck redo` reverses. Also works with Codex and Gemini CLI. Free and open source: github.com/1theneworld1/unwreck. Feedback welcome, especially on edge cases.

**r/codex** (or the most active Codex community) — Title: "Codex has no /undo anymore, so I built one that works with hooks"

> Codex removed /undo and the issue asking for it has 500+ upvotes. unwreck uses Codex's PreToolUse hook to snapshot your project before every shell command and apply_patch, then `unwreck undo` puts it back. You trust the hook once with /hooks. github.com/1theneworld1/unwreck

**r/ChatGPTCoding** — Title: "Agent-agnostic undo for AI coding agents (Claude Code, Codex, Gemini CLI, anything via `unwreck run`)"

## Where else

- Add unwreck to "awesome" lists for Claude Code, Codex and agent tools (open a PR, one line, honest description).
- Answer existing threads where people lost work to an agent, only where it genuinely helps, with a disclosure that you made it.
- A short write-up: "What /rewind doesn't undo, and how unwreck snapshots before every tool call" (dev.to or a blog), with the measurements.

## Honest expectations

Comparable tools: destructive_command_guard reached about 6.5k stars in 11 months, cc-safety-net about 2.3k in 12 months. A good launch can bring 1k-10k stars in the first month; more needs a viral moment and fast responses to issues.
