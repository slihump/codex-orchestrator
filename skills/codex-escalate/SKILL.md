---
name: codex-escalate
description: >-
  Escalate a task after 2 consecutive verification failures (escalateRecommended:
  true) by stopping Sol retries and switching either to a direct Astra
  workspace-write fix (capped at maxEscalations) or a read-only cross
  root-cause analysis with the Orchestrator.
---

# Codex Escalate (Repeated Failure Recovery)

Use when `/codex-verify` has failed **2 consecutive times** (`consecutiveFailures >= 2`, `escalateRecommended: true`) or when a defect clearly requires Astra-level debugging instead of another `sol` retry.

## Runner Script

Use [codex-runner.mjs](../../scripts/codex-runner.mjs) located at `${PLUGIN_ROOT}/scripts/codex-runner.mjs` (where `PLUGIN_ROOT` is the plugin root directory two levels above this `SKILL.md`).

## Choose an Escalation Mode

1. **Direct Fix (`--mode fix`, default)** — Use when the failure domain is clear and `astra` (`xhigh` by default, `workspace-write`) should directly patch the workspace and optionally run `--post-cmd`:
   ```bash
   node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" escalate \
     --cwd "<target-repo-path>" \
     --task-id "<task-id>" \
     --mode fix \
     --prompt "<concise orchestrator constraints; lastIssues are auto-injected>" \
     --post-cmd "./gradlew :app:testDebugUnitTest"
   ```
2. **Cross Root-Cause Analysis (`--mode analyze`)** — Use when root cause is ambiguous or architectural; `astra` (`xhigh` by default) runs strictly `read-only` so Orchestrator (`Neon`) can cross-check hypotheses before any further edits:
   ```bash
   node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" escalate \
     --cwd "<target-repo-path>" \
     --task-id "<task-id>" \
     --mode analyze \
     --prompt "<orchestrator hypotheses and questions for cross-checking>"
   ```

Optional flags:
- `--max-escalations <n>`: hard cap on `--mode fix` runs (default: `2`).
- `--post-cmd <cmd>` / `--post-arg <arg>` / `--post-env <KEY=VAL>`: run host build/test right after `--mode fix`.
- `--in-place` / `--create-worktree`: override automatic linked-worktree detection.
- `--effort <level>`: override the default `xhigh` reasoning effort.
- `--verbose`: include full summary (8000 chars) and log tail even on success.

## Hard Cap & After Escalation

- **Never poll `manage_task(status)`** while the command is running in the background; wait for the completion notification.
- The runner automatically injects `lastIssues` from `.ag-codex/state.json` — avoid re-reading dozens of source files just to restate what the verifier already reported.
- **Escalation cap (`blockedByEscalationCap: true`, exit code `2`):** After `maxEscalations` (default `2`) fix attempts without a `PASS`, **stop looping** and report the remaining issues to the Coordinator or User (or run `--mode analyze` once). Do not blindly bypass the cap with `--force`.
- After `--mode fix`, re-run `/codex-verify` on `<task-id>` (it automatically uses `reverify` scope) to confirm `verdict: "PASS"` before integrating and running `cleanup`.
