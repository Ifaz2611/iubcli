# Contributing to IUB CLI

Thanks for your interest in contributing! IUB CLI is an open-source terminal coding agent — bug reports, features, docs, and fixes are all welcome.

---

## Ways to contribute

- **Bug reports** — open an issue with steps to reproduce.
- **Feature requests** — describe the use case, not just the solution.
- **Code** — fixes and features via pull request.
- **Docs** — improvements to README, GET-STARTED, or inline help.
- **Testing** — try the CLI on your platform/terminal and report issues.

---

## Development setup

### Prerequisites

- Node.js >= 18
- npm (comes with Node.js)
- Desktop terminal or Android with Termux for platform-specific testing

For Termux development:

```bash
pkg update && pkg upgrade
pkg install nodejs-lts git
pkg install termux-api termux-tools  # optional: clipboard and shared-storage testing
```

### Get the code

```bash
git clone https://github.com/Ifaz2611/iubcli.git
cd iubcli
npm install
```

### Useful commands

```bash
npm run dev        # watch-mode bundling with tsup
npm run typecheck  # TypeScript check (tsc --noEmit)
npm test           # run agent, prompt, tools, image, box, Termux/mobile, mesh, and abort tests
npm run build      # production bundle into dist/
npm start          # run the built CLI
npm link           # link globally for manual testing as `iubcli`
```

Before opening a PR, run:

```bash
npm run typecheck && npm test && npm run build
```

Changes to layout, keyboard handling, platform detection, or image loading should also be tested in Termux when possible. The existing suite includes Termux and mobile checks in `scripts/test-termux.ts`.

---

## Project layout

```text
src/
├── index.ts       # CLI entry point, commander commands, interactive loop
├── agent.ts       # model orchestration, cascade, retries, tool loop
├── tools.ts       # workspace tools and safety confirmations
├── prompt.ts      # terminal input, sticky UI, selects, paste handling
├── ui.ts          # banner, markdown rendering, reports, help
├── config.ts      # local config, provider defaults, verification
├── models.ts      # model presets and interactive selector
├── explorer.ts    # free-model discovery
├── detector.ts    # project stack detection
├── image.ts       # clipboard/file image payload loading
├── platform.ts     # desktop, narrow-terminal, and Termux layout detection
└── mesh.ts        # cross-instance peer networking
scripts/           # local test scripts run by `npm test`
```

---

## Coding conventions

- **TypeScript, ESM only** — `"type": "module"`, `module: NodeNext`. Import local files with the `.js` extension (e.g. `import { x } from './tools.js'`).
- **Strict mode is on** — keep types honest; avoid `any`.
- **Match existing style** — look at neighboring code before writing. The codebase favors compact, direct implementations.
- **No new comments unless needed** — don't add or remove comments gratuitously.
- **No new dependencies without discussion** — open an issue first if a dependency seems necessary.
- **Keep the bundle small** — this ships to npm as a single `dist/` bundle via `tsup`.

### Safety-sensitive areas

`tools.ts` enforces workspace confinement and command confirmations. Changes there affect the safety model — be careful, and prefer strengthening rather than weakening checks. Never log or persist API keys.

---

## Testing

- `npm test` runs the scripts in `scripts/` via `tsx`.
- For behavior changes, add or update a script under `scripts/` and wire it into the `test` script in `package.json` if it's a new suite.
- Manual verification: `npm link` then run `iubcli` in a scratch project directory.

---

## Pull request process

1. **Fork** the repo and create a branch: `git checkout -b feat/my-change` (or `fix/...`).
2. **Make your change** — keep PRs focused; one logical change per PR.
3. **Verify** — `npm run typecheck && npm test && npm run build` all pass.
4. **Commit** with a clear message describing the *why* (see `git log` for style — e.g. `enhance file operations to confine paths...`).
5. **Push and open a PR** against `main` with:
   - What changed and why
   - How you tested it
   - Screenshots/terminal output for UI changes
6. **Respond to review** — be patient; maintainers may ask for changes.

### Commit & versioning notes

- Do **not** bump `package.json` version in PRs — releases are handled by maintainers via `npm run release:*` (see RELEASING.md).
- Do **not** commit `dist/`, `.iubcli/`, `.npmrc`, `*.tgz`, or `.env` files — they're gitignored.

---

## Reporting bugs

Open an issue with:

- IUB CLI version (`iubcli --version`)
- Node.js version (`node --version`)
- OS / terminal (for example Windows, macOS, Linux, or Android/Termux)
- What you did, what you expected, what happened
- Relevant logs or error output (redact API keys!)

---

## Code of conduct

All contributors are expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Be respectful, constructive, and assume good faith.

---

## Questions?

Open a discussion or issue on [github.com/Ifaz2611/iubcli](https://github.com/Ifaz2611/iubcli).
