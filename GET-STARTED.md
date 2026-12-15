# Getting Started with IUB CLI

> A step-by-step walkthrough for first-time users. For the full feature reference, see the [README](README.md).

---

## What is IUB CLI?

IUB CLI (`iubcli`) is a terminal coding agent that runs locally on your machine. You bring your own API key (BYOK) — there is no IUB account, no subscription, and no hosted middleman. It can read and edit files, run shell commands, search the web, and plan changes in your codebase.

It has two modes:

- **BUILD mode** (default): autonomous coding — can modify files and run commands.
- **PLAN mode**: read-only — analyzes your code and produces plans without changing anything.

---

## Prerequisites

- **Node.js >= 18** — check with `node --version`
- A terminal emulator (Windows Terminal, iTerm2, macOS/Linux Terminal, or Termux on Android)
- An API key from a provider (see [Choose a provider](#step-3-choose-a-provider)), **or** nothing at all for the built-in zero-key fallback

IUB CLI supports desktop terminals and Android devices running [Termux](https://termux.dev/).

---

## Step 1 — Install

Install globally:

```bash
npm install -g iubcli
```

Or run it without installing:

```bash
npx iubcli
```

Verify the install:

```bash
iubcli --version
iubcli --help
```

### Android / Termux

Install Node.js and git inside Termux, then install IUB CLI globally:

```bash
pkg update && pkg upgrade
pkg install nodejs-lts git
npm install -g iubcli
iubcli
```

Optional packages:

- `termux-api` — clipboard text support via `termux-clipboard-get` (also install the Termux:API app).
- `termux-tools` — includes `termux-setup-storage` for access to `/sdcard/Pictures`, `~/storage/pictures`, and other shared folders.

On a phone:

- Use **Volume Down + E** to send `Escape` (stops generation or clears the input).
- Attach screenshots with `/image /sdcard/Pictures/Screenshots/your-file.png`, or mention them as `@/sdcard/Pictures/...`.
- Narrow terminals and Termux automatically use a compact stacked layout; add `--mobile` to force it anywhere.

To run the source checkout instead of the npm package:

```bash
git clone https://github.com/Ifaz2611/iubcli.git
cd iubcli
npm install
npm run build
npm link
iubcli
```

---

## Step 2 — Launch

```bash
iubcli
```

The first time you run it, a setup wizard walks you through:

1. **Provider selection** — pick where your model calls go.
2. **API key entry** — your key is stored locally via `conf` (on your machine only).
3. **Model choice** — pick a default model for the session.
4. **Endpoint configuration** — only needed for custom OpenAI-compatible providers.

You can re-run the wizard anytime with `iubcli config` or `/config` inside chat.

> **Tip:** If you skip configuration in a non-interactive run, IUB CLI auto-detects local Ollama or falls back to a built-in free starter endpoint so you can try it immediately.

---

## Step 3 — Choose a provider

Pick one of these free (or low-cost) options:

| Provider | Where to get a key | Setup notes |
|---|---|---|
| **Google Gemini** | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) | Best all-rounder; large context, good tool calling |
| **OpenRouter** | [openrouter.ai/keys](https://openrouter.ai/keys) | Many `:free` models, easy switching |
| **Groq** | [console.groq.com/keys](https://console.groq.com/keys) | Very fast inference |
| **DeepSeek** | [platform.deepseek.com](https://platform.deepseek.com) | Cheap paid API, strong coding models |
| **Cerebras** | [cloud.cerebras.ai](https://cloud.cerebras.ai) | Low-latency inference |
| **Ollama (local)** | [ollama.com](https://ollama.com) | Fully local & private; no key needed |

### Setting up Ollama (fully local, no API key)

```bash
# Install Ollama, then pull a coding model:
ollama run qwen2.5-coder

# In IUB CLI, choose "Custom OpenAI-Compatible" and enter:
#   Base URL: http://localhost:11434/v1
#   API key:  ollama   (any string works)
```

### Setting up a custom endpoint (DeepSeek, Groq, Cerebras)

Choose **Custom OpenAI-Compatible** in the wizard and enter the provider's base URL:

| Provider | Base URL |
|---|---|
| DeepSeek | `https://api.deepseek.com/v1` |
| Groq | `https://api.groq.com/openai/v1` |
| Cerebras | `https://api.cerebras.ai/v1` |

Run `iubcli guide` inside the CLI for a live reference of free keys and models, or `iubcli limits` for token/quota info.

---

## Step 4 — Your first session

Start interactive mode in a project directory:

```bash
cd your-project
iubcli
```

Then try:

```text
detect              # show the detected project stack
/tree               # show the workspace directory tree
/mode               # check or switch BUILD/PLAN mode
```

Ask the agent to do something:

```text
Explain the structure of this project and suggest improvements.
```

For a code change:

```text
Add a /health endpoint that returns { status: "ok" }.
```

The agent will inspect files, propose edits, and — in BUILD mode — ask for confirmation before writing files or running commands (unless you launched with `-y`).

---

## Step 5 — Useful everyday commands

### Launch options

```bash
iubcli                  # interactive session, BUILD mode
iubcli -M plan          # start in PLAN (read-only) mode
iubcli -y               # auto-approve writes & commands (trusted dirs only!)
iubcli -p "fix the typo in README" -y   # one-shot prompt, then exit
iubcli -m gemini-2.5-flash              # override the model for this session
```

### Inside chat (slash commands)

| Command | What it does |
|---|---|
| `/mode` | Toggle BUILD/PLAN mode |
| `/plan`, `/build` | Switch mode directly |
| `/model` | Pick a different model |
| `/config` | Re-run the setup wizard |
| `/explore` | Scan for models with active free quota |
| `/diff` | Show file changes made this session |
| `/undo` | Revert the last agent file change |
| `/stats` | Session stats & cost estimate |
| `/peers` | Show connected mesh peers |
| `/help` | Full slash-command list |
| `/exit` | Quit |

### Power-user inputs

- **`@file`** — mention a file to give the agent context (e.g. `@src/index.ts refactor this`)
- **Paste an image** — clipboard images are attached to your prompt (useful for screenshots of errors/UI). On Termux, use `/image <path>` with an image in `/sdcard/Pictures/...` or `~/storage/...`
- **`Esc`** — abort the current generation (on Termux: **Volume Down + E**)

---

## Step 6 — Stay safe

- **Don't use `-y`** in directories you don't trust — it auto-approves file writes and shell commands.
- Use **PLAN mode** (`/plan` or `iubcli -M plan`) when you only want analysis, not changes.
- Your API keys are stored locally by `conf` — never commit them, and never paste them into prompts.
- File tools are confined to your workspace; paths outside it are rejected.

For vulnerability reporting, see [SECURITY.md](SECURITY.md).

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `command not found: iubcli` | Reinstall globally, or use `npx iubcli` |
| Termux cannot access phone photos | Install `termux-tools`, run `termux-setup-storage`, then grant storage permission |
| `/image` cannot find a screenshot | Pass an exact shared-storage path such as `/sdcard/Pictures/your-file.png` or `~/storage/pictures/your-file.png` |
| Termux UI feels too wide | It automatically switches to compact mobile layout; use `--mobile` to force that layout in another terminal |
| Auth/quota errors | Run `iubcli doctor`, `/explore` to find free models, or switch provider with `/provider` |
| Model gives poor tool calls | Try Gemini or a stronger model — weaker free models struggle with tool use |
| UI glitches | Update to the latest version: `npm install -g iubcli@latest` |
| Want a fresh start | Run `iubcli config` to reconfigure; config is stored in your OS config dir under `iubcli-nodejs` (via `conf`) |

Still stuck? Open an issue at [github.com/Ifaz2611/iubcli/issues](https://github.com/Ifaz2611/iubcli/issues).

---

## Next steps

- Full command & feature reference: [README.md](README.md)
- Contributing to the project: [CONTRIBUTING.md](CONTRIBUTING.md)
- Reporting a security issue: [SECURITY.md](SECURITY.md)
- Release process (maintainers): [RELEASING.md](RELEASING.md)
