---
name: codex-escalate
description: >-
  Escalate a task after 2 consecutive verification failures (escalateRecommended:
  true) by stopping Sol retries and switching either to a direct Astra
  workspace-write fix or a read-only cross root-cause analysis with the
  Orchestrator.
---

# Codex Escalate (Repeated Failure Recovery)

Use when `/codex-verify` has failed **2 consecutive times** (`consecutiveFailures >= 2`, `escalateRecommended: true`) or when a defect clearly requires Astra-level debugging instead of another `sol` retry.

## Runner Script

Use [codex-runner.mjs](../../scripts/codex-runner.mjs) located at `${PLUGIN_ROOT}/scripts/codex-runner.mjs` (where `PLUGIN_ROOT` is the plugin root directory two levels above this `SKILL.md`).

## Choose an Escalation Mode

1. **Direct Fix (`--mode fix`, default)** — Use when the failure domain is clear and `astra` (`xhigh` by default, `workspace-write`) should directly patch `.worktrees/<taskId>` and verify tests:
   ```bash
   node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" escalate \
     --cwd "<target-repo-path>" \
     --task-id "<task-id>" \
     --mode fix \
     --prompt "<orchestrator diagnosis, constraints, and what failed twice>"
   ```
2. **Cross Root-Cause Analysis (`--mode analyze`)** — Use when root cause is ambiguous or architectural; `astra` (`xhigh` by default) runs strictly `read-only` so Orchestrator (`Neon`) can cross-check Astra's hypotheses against its own analysis before any further edits:
   ```bash
   node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" escalate \
     --cwd "<target-repo-path>" \
     --task-id "<task-id>" \
     --mode analyze \
     --prompt "<orchestrator hypotheses and questions for cross-checking>"
   ```

## After Escalation

- The runner automatically injects the recorded failure count and `lastIssues` from `.ag-codex/state.json`, saves full output to `.ag-codex/logs/<task-id>.log`, and prints the compact summary + last 40 lines.
- After `--mode fix`, always re-run `/codex-verify` on `<task-id>` to confirm `verdict: "PASS"` before integrating and running `cleanup`.
- After `--mode analyze`, synthesize Astra's findings with your own analysis, update `PLAN.md` if needed, and decide whether to run `--mode fix` or resolve with user input.
