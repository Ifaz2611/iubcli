# IUB CLI — Improvement TODO

## Code Quality
- [ ] Add ESLint + Prettier config and run them in CI (`lint` script)
- [ ] Add a proper test framework (Vitest) instead of one-off tsx scripts; keep scripts as integration tests
- [ ] Split `src/index.ts` (~1300 lines) into smaller modules (commands, prompt loop, escape listener)
- [ ] Type-check scripts/ too (currently only src via tsconfig?)

## Reliability
- [ ] Add timeout/retry/backoff logic to all API calls in `agent.ts`
- [ ] Persist conversation history per session so `/resume` or restarting doesn't lose context
- [ ] Add structured error codes instead of `err.message` string checks
- [ ] Add a crash-recovery log file (`.iubcli/log`) for post-mortem debugging

## Security
- [ ] Never log or echo API keys — audit `config.ts` / error paths
- [ ] Sandbox or confirm destructive shell commands (e.g. `rm -rf`, `git push --force`)
- [ ] Review mesh broker auth (`--mesh-token`): warn when running without a token on untrusted networks
- [ ] Add `.npmignore` / tighten `files` in package.json to avoid shipping extra files

## Features
- [ ] `/undo` — revert the last file change (safetySession already tracks changes)
- [ ] `/resume <session>` — list and resume past sessions
- [ ] Streaming token output display in interactive mode
- [ ] Git-aware context: automatically include `git diff`/`git log` of relevant files
- [ ] Config file for custom slash commands / aliases

## UX
- [ ] `/doctor` already exists — add a `/changelog` command showing recent version changes
- [ ] Progress indicator for long-running tool calls (ora is already a dep)
- [ ] Keyboard shortcuts help (`?` or F1) in the prompt box
- [ ] Better empty/error states in Termux mode

## DevOps / Docs
- [ ] Add GitHub Actions CI: typecheck + test on Node 18/20/22
- [ ] Add a CHANGELOG.md (RELEASING.md covers process, not changes)
- [ ] Publish a demo GIF / asciinema in README
- [ ] Add contributing examples: how to add a new tool in `tools.ts`
- [ ] Consider `engines` field warning vs. hard error for Node < 18

## Performance
- [ ] Cache the free-model explorer results (quota data) with a TTL instead of scanning every time
- [ ] Lazy-load `marked`/markdown rendering only when needed

## Quick Wins (do first)
- [ ] `npm run lint` setup
- [ ] Vitest migration for the 8 test scripts
- [ ] `/undo` command
- [ ] CI workflow for tests
