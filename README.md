# Codex Orchestrator

An MCP-free native **Antigravity plugin** that coordinates **Codex CLI** (`sol` worker & `astra` advisor/verifier) inside isolated Git worktrees — without touching your project's `AGENTS.md` or global `~/.gemini/GEMINI.md`.

Everything (always-on orchestration rules, 4 slash skills, and a zero-dependency Node.js ESM runner) is packaged cleanly inside a single plugin bundle.

---

## Features

- **Zero MCP servers, zero external dependencies:** Runs `codex exec` directly via `child_process.spawn` argument arrays (`shell: false`).
- **Isolated Git worktrees:** Workers edit and test inside `.worktrees/<taskId>` on branch `codex/<taskId>`. Ephemeral paths (`.worktrees/`, `.ag-codex/`) are excluded locally via `.git/info/exclude`, never polluting `.gitignore`.
- **Clean Orchestrator context:** Full raw logs are saved to `.ag-codex/logs/<taskId>.log`; stdout returns only a compact JSON summary plus the last 40 log lines.
- **Structured independent verification:** `/codex-verify` runs `astra` in strictly `read-only` mode with `--output-schema` to return a `PASS` / `FAIL` JSON verdict.
- **Automatic escalation guardrail:** Consecutive verification failures are tracked per `taskId` in `.ag-codex/state.json`. After **2 consecutive `FAIL`s** (`escalateRecommended: true`), `sol` retries are blocked (`exit 2`) so the workflow escalates to `/codex-escalate`.
- **Timeout protection:** Default 600s timeout per run with process-group `SIGTERM` → 5s grace → `SIGKILL` cleanup.

---

## Fixed Role Separation

| Role | Skill / Subcommand | Default Profile & Model | Default Effort | Sandbox | Purpose |
| --- | --- | --- | --- | --- | --- |
| **Orchestrator** | Antigravity primary agent (`Neon`, high) | — | — | — | Analyze codebase, write `PLAN.md` & acceptance criteria, orchestrate skills |
| **Advisor** | `/codex-advise` (`advise`) | `astra` (`gpt-6.2-astra`) | `xhigh` | `read-only` | Pre-implementation architecture, concurrency, and risk review |
| **Worker** | `/codex-work` (`work`) | `sol` (`gpt-6.2-sol`) | `high` | `workspace-write` | Scoped implementation & test execution in `.worktrees/<taskId>` |
| **Verifier** | `/codex-verify` (`verify`) | `astra` (`gpt-6.2-astra`) | `high` | `read-only` | Independent audit of diff, edge cases, numeric/logical consistency, and tests |
| **Escalation** | `/codex-escalate` (`escalate`) | `astra` (`gpt-6.2-astra`) | `xhigh` | `workspace-write` (`fix`) / `read-only` (`analyze`) | Direct Astra fix or read-only cross root-cause analysis after 2 consecutive failures |

> All subcommands support `--effort <low|medium|high|xhigh|max|ultra>` and `--profile <name>` overrides.

---

## Plugin Structure

```text
codex-orchestrator/
├── plugin.json                      # Antigravity plugin manifest
├── assets/logo.svg                  # Plugin icon
├── rules/AGENTS.md                  # Always-on orchestration rules (project rules always win)
├── scripts/codex-runner.mjs         # Zero-dependency Node.js ESM runner
└── skills/
    ├── codex-advise/SKILL.md        # /codex-advise
    ├── codex-work/SKILL.md          # /codex-work
    ├── codex-verify/SKILL.md        # /codex-verify
    └── codex-escalate/SKILL.md      # /codex-escalate
```

---

## Prerequisites

1. **Node.js** (v18+ / ESM support) and **Git**
2. **Codex CLI** (`codex`, authenticated via `codex login`)
3. *(Optional, recommended)* Codex V2 profile files in `~/.codex/` (if omitted, `codex-runner.mjs` automatically falls back to `-m <model> -c model_reasoning_effort="<effort>"`):

   **`~/.codex/sol.config.toml`**
   ```toml
   model = "gpt-6.2-sol"
   model_reasoning_effort = "high"
   sandbox_mode = "workspace-write"
   approval_policy = "never"
   ```

   **`~/.codex/astra.config.toml`**
   ```toml
   model = "gpt-6.2-astra"
   model_reasoning_effort = "high"
   sandbox_mode = "read-only"
   approval_policy = "never"
   ```

---

## Installation

### Option 1: Using Antigravity CLI (`agy`)
```bash
git clone https://github.com/slihump/codex-orchestrator.git
cd codex-orchestrator
agy plugin validate --strict .
agy plugin install .
```

### Option 2: Direct Copy (Antigravity Desktop / IDE without `agy` CLI)
```bash
git clone https://github.com/slihump/codex-orchestrator.git ~/.gemini/config/plugins/codex-orchestrator
```
Antigravity discovers the plugin automatically on the next turn.

---

## Runner CLI Reference

```bash
node scripts/codex-runner.mjs <advise|work|verify|escalate|cleanup> [options]
```

Common options:
- `--task-id <id>` — Task identifier (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
- `--cwd <path>` — Target Git repository path (default: current directory)
- `--prompt <text>` / `--prompt-file <path>` (or piped stdin)
- `--effort <level>` — Override reasoning effort (`low|medium|high|xhigh|max|ultra`)
- `--profile <name>` — Override Codex profile name
- `--base <git-ref>` — Base commit/branch for worktree creation & diffing
- `--timeout <seconds>` — Execution timeout in seconds (default: `600`)

Subcommand-specific options:
- `work`: `--force` (override 2-failure escalation guardrail)
- `verify`: `--criteria <text>`, `--criteria-file <path>`, `--worktree <path>`
- `escalate`: `--mode <fix|analyze>` (default: `fix`)
- `cleanup`: `--delete-branch`, `--force`, `--purge-state`

Exit codes:
- `0` — Success (or `verify` verdict `PASS`)
- `1` — Runner / CLI / Git / timeout error
- `2` — Verification `FAIL` or escalation guardrail triggered

---

## License

[MIT](./LICENSE)
