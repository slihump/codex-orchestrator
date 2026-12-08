---
name: codex-advise
description: >-
  Run a read-only pre-implementation architecture, algorithm, and risk review
  using Codex CLI Astra before making large or high-risk changes. Use when the
  Orchestrator has drafted a plan or is evaluating a significant design change.
---

# Codex Advise (Read-Only Advisor)

Delegate a pre-implementation risk and design review to Codex CLI (`astra`, `xhigh` reasoning by default, strictly `read-only`) before committing to a major implementation.

## Runner Script

Use [codex-runner.mjs](../../scripts/codex-runner.mjs) located at `${PLUGIN_ROOT}/scripts/codex-runner.mjs` (where `PLUGIN_ROOT` is the plugin root directory two levels above this `SKILL.md`).

## Steps

1. **Read project rules first.** Check the target project's `AGENTS.md` / `GEMINI.md` and `PLAN.md` (if present). Never edit those files for orchestration setup.
2. **Prepare a focused proposal.** Include:
   - Goal and affected files/modules
   - Proposed architecture or algorithm changes
   - Key constraints, invariants, and open questions
3. **Run the advisor (read-only):**
   ```bash
   node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" advise \
     --cwd "<target-repo-path>" \
     --task-id "<task-id>" \
     --prompt "<concise design proposal and risk questions>"
   ```
   Optional flags:
   - `--prompt-file <path>`: pass a longer brief from `.ag-codex/tmp/`.
   - `--effort <level>`: override the default `xhigh` reasoning effort (`low|medium|high|xhigh|max|ultra`).
   - `--verbose`: include full summary (8000 chars) and log tail even on success.
4. **Wait passively & incorporate feedback.**
   - If the command backgrounds, end your turn and wait for the completion notification — do **not** poll `manage_task(status)`.
   - Read the compact JSON summary (`advice`, `logPath`) and refine `PLAN.md` before calling `/codex-work`.
   - Only open `.ag-codex/logs/<task-id>.log` if details were truncated or an error occurred.
