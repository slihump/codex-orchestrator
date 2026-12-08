---
name: codex-work
description: >-
  Delegate scoped implementation and test execution to Codex CLI Sol inside an
  isolated Git worktree (.worktrees/<taskId>) or in-place inside a Swarm
  worktree. Use when executing a planned coding task with clear acceptance
  criteria instead of editing large changes directly in the main working tree.
---

# Codex Work (Isolated Worker)

Delegate implementation to Codex CLI (`sol`, `high` reasoning by default, `workspace-write`) inside `.worktrees/<taskId>` (branch `codex/<taskId>`), or **automatically in-place** when already inside an isolated linked Git worktree (such as a Swarm `workspace: "share"` worker).

## Runner Script

Use [codex-runner.mjs](../../scripts/codex-runner.mjs) located at `${PLUGIN_ROOT}/scripts/codex-runner.mjs` (where `PLUGIN_ROOT` is the plugin root directory two levels above this `SKILL.md`).

## Steps

1. **Scope cleanly to avoid timeouts.**
   - Size each `work` call to finish in **5–10 minutes** (one feature/screen/module slice).
   - Include target project `AGENTS.md` / `GEMINI.md` constraints and acceptance criteria.
   - If host builds require network/caches blocked inside Codex's sandbox (e.g., Android Gradle), instruct Codex not to run them inside the sandbox and pass `--post-cmd` to the runner instead.
2. **Invoke the worker:**
   ```bash
   node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" work \
     --cwd "<target-repo-path>" \
     --task-id "<task-id>" \
     --prompt "<scoped implementation task and project constraints>" \
     --post-cmd "./gradlew :app:testDebugUnitTest"
   ```
   Optional flags:
   - `--post-cmd <cmd>`: host-side build/test command run immediately after Codex finishes (executed safely with `shell: false`, no shell operators).
   - `--post-arg <arg>` / `--post-env <KEY=VAL>`: repeatable extra arguments or environment variables for `--post-cmd`.
   - `--post-cmd-timeout <seconds>`: timeout for `--post-cmd` (default: `300`).
   - `--in-place` / `--create-worktree`: override automatic worktree detection (linked Git worktrees default to in-place unless `.worktrees/<task-id>` already exists).
   - `--base <git-ref>`: base commit or branch for worktree creation & diffing (default: `HEAD`).
   - `--prompt-file <path>`: pass a longer task spec cleanly from a file.
   - `--effort <level>`: override reasoning effort (`low|medium|high|xhigh|max|ultra`; default: `high`).
   - `--timeout <seconds>`: override the default 600-second timeout.
   - `--verbose`: include full summary (8000 chars) and log tail even on success.
3. **Wait passively & inspect the compact summary.**
   - If the command backgrounds, end your turn and wait for the completion notification — **never poll `manage_task(status)`**.
   - Review `ok`, `inPlace`, `worktreePath`, `diffStat`, `postCmd`, and `summary`. Full logs live in `.ag-codex/logs/<task-id>.log`.
   - If `timedOut: true`, inspect `diffStat` and `resumeHint` — partial edits remain on disk, so send a focused follow-up covering only unfinished items.
4. **Respect the escalation guardrail.**
   - If the runner exits with code `2` and `blockedByEscalationRule: true`, **do not** pass `--force` to keep retrying `sol`. Switch to `/codex-escalate` instead.
5. **Proceed to verification & cleanup.**
   - Run `/codex-verify` on the same `<task-id>` to audit the changes (the runner automatically shares `postCmd` results with the verifier).
   - After integrating verified changes, run:
     ```bash
     node "${PLUGIN_ROOT}/scripts/codex-runner.mjs" cleanup \
       --cwd "<target-repo-path>" \
       --task-id "<task-id>" \
       --delete-branch
     ```
     (For in-place Swarm tasks, `cleanup` safely skips worktree/branch deletion.)
