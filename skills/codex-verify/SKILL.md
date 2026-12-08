---
name: codex-verify
description: >-
  Independently audit a task worktree diff, edge cases, numeric/logical
  consistency, and test outcomes using Codex CLI Astra in read-only mode,
  returning a structured PASS/FAIL JSON verdict and tracking consecutive
  failures for escalation.
---

# Codex Verify (Independent Read-Only Verifier)

Audit changes produced in `.worktrees/<taskId>` using Codex CLI (`astra`, high reasoning, strictly `read-only`) with a structured `PASS`/`FAIL` JSON schema.

## Runner Script

Use [codex-runner.mjs](../../scripts/codex-runner.mjs) located at `${PLUGIN_ROOT}/scripts/codex-runner.mjs` (where `PLUGIN_ROOT` is the plugin root directory two levels above this `SKILL.md`).

## Steps

1. **Run the independent verifier:**
   ```bash
   node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" verify \
     --cwd "<target-repo-path>" \
     --task-id "<task-id>" \
     --criteria "<testable acceptance criteria and required test commands>"
   ```
   Optional flags:
   - `--criteria-file <path>`: read acceptance criteria from a file (e.g., `PLAN.md`).
   - `--worktree <path>`: verify a specific directory instead of `.worktrees/<task-id>`.
   - `--effort <level>`: override reasoning effort (`low|medium|high|xhigh|max|ultra`; default: `high`).
   - `--timeout <seconds>`: override the default 600-second timeout.
2. **Evaluate the JSON verdict and failure counter.**
   - **Exit code `0` (`verdict: "PASS"`):**
     - `consecutiveFailures` is reset to `0` in `.ag-codex/state.json`.
     - Review/integrate `codex/<task-id>` according to project policy, then run `cleanup`:
       ```bash
       node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" cleanup \
         --cwd "<target-repo-path>" \
         --task-id "<task-id>" \
         --delete-branch
       ```
   - **Exit code `2` (`verdict: "FAIL"`, `escalateRecommended: false`):**
     - This is the 1st failure (`consecutiveFailures === 1`).
     - Feed `verification.issues` back into `/codex-work` on the same `<task-id>` (the runner automatically appends `lastIssues` from `.ag-codex/state.json`).
   - **Exit code `2` (`verdict: "FAIL"`, `escalateRecommended: true`):**
     - `consecutiveFailures >= 2` has been reached.
     - **Stop retrying `sol` immediately** and invoke `/codex-escalate` on `<task-id>`.
   - **Exit code `1`:** Operational/CLI/timeout error; inspect `.ag-codex/logs/<task-id>.log` before retrying.
