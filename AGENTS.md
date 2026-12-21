# Notes for coding agents working on unwreck

- Build: `npm run build`. Full check before every commit: `npm run check` (Biome lint, TypeScript, tests).
- Tests live in `test/*.test.mjs` and run against `dist/`, so build first (`npm test` does it).
- No runtime dependencies. Do not add any.
- Hooks (`src/hook.ts`) must never throw, never print anything but agent-readable JSON, and must stay fast.
- Never read or write the project's own `.git`: all git calls go through `src/git.ts` with the private store.
- Every restore change needs a test that compares the whole file tree before and after.
