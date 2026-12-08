---
name: codex-work
description: >-
  Delegate scoped implementation and test execution to Codex CLI Sol inside an
  isolated Git worktree (.worktrees/<taskId>). Use when executing a planned
  coding task with clear acceptance criteria instead of editing large changes
  directly in the main working tree.
---

# Codex Work (Isolated Worker)

Delegate implementation and test execution to Codex CLI (`sol`, `high` reasoning by default, `workspace-write`) inside an isolated Git worktree at `.worktrees/<taskId>` on branch `codex/<taskId>`.

## Runner Script

Use [codex-runner.mjs](../../scripts/codex-runner.mjs) located at `${PLUGIN_ROOT}/scripts/codex-runner.mjs` (where `PLUGIN_ROOT` is the plugin root directory two levels above this `SKILL.md`).

## Steps

1. **Check project rules and criteria.** Ensure target project `AGENTS.md` / `GEMINI.md` constraints (build, lint, test commands, forbidden files) and testable acceptance criteria are explicitly included in the worker prompt.
2. **Invoke the worker in an isolated worktree:**
   ```bash
   node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" work \
     --cwd "<target-repo-path>" \
     --task-id "<task-id>" \
     --prompt "<scoped implementation task, project constraints, and test commands>"
   ```
   Optional flags:
   - `--base <git-ref>`: base commit or branch when creating the worktree (default: `HEAD`).
   - `--prompt-file <path>`: pass a longer task spec cleanly from a file.
   - `--effort <level>`: override reasoning effort (`low|medium|high|xhigh|max|ultra`; default: `high`).
   - `--timeout <seconds>`: override the default 600-second timeout.
3. **Inspect the compact summary.**
   - Review `ok`, `worktreePath`, `branch`, `gitStatus`, `diffStat`, `summary`, and the last 40 lines of output.
   - Full raw logs are saved to `.ag-codex/logs/<task-id>.log`.
4. **Respect the escalation guardrail.**
   - If the runner exits with code `2` and `blockedByEscalationRule: true` (`escalateRecommended: true`), **do not** pass `--force` to keep retrying `sol`. Switch to `/codex-escalate` instead.
5. **Proceed to verification.**
   - Once `work` completes, run `/codex-verify` on the same `<task-id>` to independently audit the worktree changes.
   - After merging/integrating verified changes, remove the worktree with:
     ```bash
     node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" cleanup \
       --cwd "<target-repo-path>" \
       --task-id "<task-id>" \
       --delete-branch
     ```
