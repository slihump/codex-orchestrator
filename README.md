# Codex Orchestrator

An MCP-free native **Antigravity plugin** that coordinates **Codex CLI** (`sol` worker & `astra` advisor/verifier) inside isolated Git worktrees — without touching your project's `AGENTS.md` or global `~/.gemini/GEMINI.md`.

Everything (always-on orchestration rules, 4 slash skills, and a zero-dependency Node.js ESM runner) is packaged cleanly inside a single plugin bundle.

---

## Features

- **Zero MCP servers, zero external dependencies:** Runs `codex exec`, `git`, and optional host `--post-cmd` builds via `child_process.spawn` argument arrays (`shell: false`).
- **Smart Git worktree handling (no double-nesting):** Creates `.worktrees/<taskId>` (`codex/<taskId>`) in a normal checkout, and **automatically runs in-place** when already inside an isolated linked Git worktree (such as an Antigravity `/swarm` worker). Ephemeral paths (`.worktrees/`, `.ag-codex/`) are excluded locally via `.git/info/exclude`.
- **Host-side `--post-cmd` execution:** Runs build/test commands (e.g., `./gradlew`, `npm test`) right after `work` or `escalate --mode fix` inside the runner, stores the outcome in `.ag-codex/state.json`, and forwards it to `/codex-verify` so the verifier sees real host test results without extra Orchestrator turns.
- **Token-lean Orchestrator context:** Full raw logs are saved to `.ag-codex/logs/<taskId>.log`; stdout returns a compact JSON summary (capped at 2000 chars by default) and omits the log tail on clean success (`--verbose` restores full output).
- **Anti-moving-goalposts verification:** `/codex-verify` runs `astra` in strictly `read-only` mode with `--output-schema` (`PASS` / `FAIL` JSON). On follow-up rounds after a `FAIL`, it automatically switches to `reverify` scope (injecting `lastIssues`) to verify prior fixes and regressions without looping on brand-new speculative nitpicks.
- **Double escalation guardrail:** After **2 consecutive `FAIL`s** (`escalateRecommended: true`), `sol` retries are blocked (`exit 2`). Direct Astra fixes (`escalate --mode fix`) are also capped at **`--max-escalations 2`** (`escalationCapReached: true`, `exit 2`) to prevent runaway `escalate ↔ verify` loops.
- **Timeout protection & resume hints:** Default 600s timeout per run with process-group `SIGTERM` → 5s grace → `SIGKILL` cleanup, returning `diffStat` and a `resumeHint` on timeout.

---

## Fixed Role Separation

| Role | Skill / Subcommand | Default Profile & Model | Default Effort | Sandbox | Purpose |
| --- | --- | --- | --- | --- | --- |
| **Orchestrator** | Antigravity primary agent (`Neon`, high) | — | — | — | Analyze codebase, write `PLAN.md` & acceptance criteria, orchestrate skills |
| **Advisor** | `/codex-advise` (`advise`) | `astra` (`gpt-6.2-astra`) | `xhigh` | `read-only` | Pre-implementation architecture, concurrency, and risk review |
| **Worker** | `/codex-work` (`work`) | `sol` (`gpt-6.2-sol`) | `high` | `workspace-write` | Scoped 5–10 min implementation slice + optional `--post-cmd` |
| **Verifier** | `/codex-verify` (`verify`) | `astra` (`gpt-6.2-astra`) | `high` | `read-only` | Independent audit (`full` first pass, automatic `reverify` on follow-up rounds) |
| **Escalation** | `/codex-escalate` (`escalate`) | `astra` (`gpt-6.2-astra`) | `xhigh` | `workspace-write` (`fix`) / `read-only` (`analyze`) | Direct Astra fix (capped at 2 runs) or read-only cross root-cause analysis |

> All subcommands support `--effort <low|medium|high|xhigh|max|ultra>` and `--profile <name>` overrides.

---

## Plugin Structure

```text
codex-orchestrator/
├── plugin.json                      # Antigravity plugin manifest (v1.1.0)
├── assets/logo.svg                  # Plugin icon
├── rules/AGENTS.md                  # Always-on orchestration & Swarm hygiene rules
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

### Option 2: Direct Copy (Antigravity Desktop / IDE)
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
- `--verbose` — Include full summary (8000 chars) and log tail even on success

Worktree & host build options (`work` / `escalate --mode fix`):
- `--in-place` / `--create-worktree` — Control in-place vs `.worktrees/<taskId>` (linked Git worktrees auto-default to in-place)
- `--post-cmd <cmd>` — Run host build/test command after Codex exits (`shell: false`, no shell operators)
- `--post-arg <arg>` / `--post-env <KEY=VAL>` — Repeatable extra arguments / environment variables for `--post-cmd`
- `--post-cmd-timeout <seconds>` — Timeout for `--post-cmd` (default: `300`)

Subcommand-specific options:
- `work`: `--force` (override 2-failure escalation guardrail)
- `verify`: `--criteria <text>`, `--criteria-file <path>`, `--worktree <path>`, `--scope <auto|full|reverify>`, `--max-escalations <n>`
- `escalate`: `--mode <fix|analyze>` (default: `fix`), `--max-escalations <n>` (default: `2`), `--force`
- `cleanup`: `--delete-branch`, `--force`, `--purge-state`

Exit codes:
- `0` — Success (or `verify` verdict `PASS`)
- `1` — Runner / CLI / Git / timeout / post-cmd error
- `2` — Verification `FAIL` or escalation guardrail/cap triggered

---

## License

[MIT](./LICENSE)
