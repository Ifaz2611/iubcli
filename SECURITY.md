# Security Policy

## Supported Versions

IUB CLI is a fast-moving CLI tool. Security fixes are applied to the latest
release; users are encouraged to keep their installation up to date.

| Version | Supported |
|---|---|
| `4.2.x` (latest) | Yes |
| `< 4.2.0` | No — upgrade to the latest release |

Update with:

```bash
npm install -g iubcli@latest
```

---

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report privately via GitHub's private vulnerability reporting:

1. Go to [github.com/Ifaz2611/iubcli/security/advisories/new](https://github.com/Ifaz2611/iubcli/security/advisories/new)
2. Describe the vulnerability, affected versions, and reproduction steps.

Alternatively, contact the maintainer directly through GitHub:
[@Ifaz2611](https://github.com/Ifaz2611).

### What to include

- Affected version(s) of `iubcli`
- Description of the vulnerability and its potential impact
- Steps to reproduce (a minimal PoC is ideal)
- Any suggested mitigation or fix

### What to expect

- **Acknowledgement** within a reasonable timeframe.
- We will work with you on a fix and coordinate disclosure.
- Credit will be given to reporters in release notes unless you prefer to
  remain anonymous.

---

## Scope

### In scope

- Vulnerabilities in the IUB CLI source code (`src/`, `scripts/`)
- Path traversal or sandbox-escape issues in workspace file tools
- Command injection via agent-driven `run_command` execution
- Leaks of API keys or credentials (config, logs, prompts, telemetry)
- Issues in the mesh networking layer (`mesh.ts`) — unauthorized peer access,
  token handling, message injection
- Supply-chain concerns in the published npm package

### Out of scope

- Vulnerabilities in third-party providers (Google, OpenRouter, Groq, etc.)
- Issues requiring a malicious provider endpoint — BYOK means you choose and
  trust your provider
- Social engineering or attacks requiring physical access to your machine
- Denial-of-service against the npm registry or GitHub itself

---

## Security notes for users

IUB CLI is an agent that can modify files and run shell commands on your
machine. Some practical guidance:

- **Review before approving.** In BUILD mode, file writes and commands ask for
  confirmation — read them. Only use `-y` (auto-approve) in directories you
  fully trust.
- **Prefer PLAN mode** for untrusted or unfamiliar codebases:
  `iubcli -M plan` or `/plan` blocks all mutation tools.
- **Protect your API keys.** They are stored locally via `conf`
  (`~/.config/iubcli-nodejs` on most systems). Never commit `.env` files,
  `.npmrc`, or `.iubcli/` directories — they are gitignored for a reason.
- **Workspace confinement.** File tools reject paths outside your workspace
  (absolute paths and `..` traversal are blocked).
- **Mesh networking.** Cross-instance mesh uses a shared token stored at
  `~/.iubcli/mesh.token` with restricted permissions. Only enable it
  (`--mesh-port`, `--mesh-token`, or `--no-mesh`) if you need it, and use a
  strong token.
- **Dependencies.** Run `npm audit` periodically; keep `iubcli` updated.

---

## Security architecture overview

For contributors, the main security-relevant surfaces are:

| File | Concern |
|---|---|
| `src/tools.ts` | Workspace confinement, command allow/deny, user confirmation gates |
| `src/config.ts` | API key storage and provider configuration |
| `src/mesh.ts` | Peer discovery, auth token handling, message passing |
| `src/prompt.ts` | Terminal input handling, escape sequences, paste safety |
| `src/agent.ts` | Tool-call loop, retry/cascade behavior, prompt assembly |

When contributing changes to these areas, please call out security implications
in your PR description.
