---
name: codex-verify
description: >-
  Independently audit a task diff, edge cases, numeric/logical consistency, and
  test outcomes using Codex CLI Astra in read-only mode, returning a structured
  PASS/FAIL JSON verdict, automatically switching to re-verification scope on
  follow-up rounds, and tracking failures for escalation.
---

# Codex Verify (Independent Read-Only Verifier)

Audit changes produced by `/codex-work` or `/codex-escalate` using Codex CLI (`astra`, `high` reasoning by default, strictly `read-only`) with a structured `PASS`/`FAIL` JSON schema.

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
   - `--scope <auto|full|reverify>`: default `auto` runs `full` on the 1st pass and automatically switches to `reverify` on follow-up rounds after a `FAIL` (injecting `lastIssues` to prevent moving goalposts).
   - `--max-escalations <n>`: escalation cap threshold reported in output (default: `2`).
   - `--worktree <path>`: verify a specific directory explicitly.
   - `--effort <level>`: override reasoning effort (`low|medium|high|xhigh|max|ultra`; default: `high`).
   - `--timeout <seconds>`: override the default 600-second timeout.
   - `--verbose`: include log tail even on clean JSON parse.
   - If the command backgrounds, end your turn and wait for the completion notification — do **not** poll `manage_task(status)`.
2. **Evaluate the JSON verdict and counters.**
   - **Exit code `0` (`verdict: "PASS"`):**
     - `consecutiveFailures` and `escalationCount` reset to `0` in `.ag-codex/state.json`.
     - Review/integrate changes per project policy, then run `cleanup`:
       ```bash
       node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" cleanup \
         --cwd "<target-repo-path>" \
         --task-id "<task-id>" \
         --delete-branch
       ```
   - **Exit code `2` (`verdict: "FAIL"`, `escalationCapReached: true`):**
     - The escalation cap (`escalationCount >= maxEscalations`) has been hit.
     - **Stop looping immediately** and report `verification.issues` to the Coordinator or User for a decision.
   - **Exit code `2` (`verdict: "FAIL"`, `escalateRecommended: false`):**
     - 1st failure (`consecutiveFailures === 1`). Feed the failure back into `/codex-work` on the same `<task-id>` (`lastIssues` is auto-injected).
   - **Exit code `2` (`verdict: "FAIL"`, `escalateRecommended: true`):**
     - `consecutiveFailures >= 2`. **Stop retrying `sol` immediately** and invoke `/codex-escalate` on `<task-id>`.
   - **Exit code `1`:** Operational/CLI/timeout error; inspect `.ag-codex/logs/<task-id>.log` before retrying.
