# Codex Orchestrator Rules

These rules govern multi-agent delegation between the primary Orchestrator and Codex CLI workers without requiring any MCP server or edits to project/global instruction files.

## 1. Rule Precedence

- **Target project rules always come first.** Any project-local `AGENTS.md`, `GEMINI.md`, or repository policy (build/test commands, forbidden files, formatting, commit conventions, security boundaries) strictly overrides these orchestration defaults.
- **Never modify** a target project's `AGENTS.md` or global `~/.gemini/GEMINI.md` to configure Codex orchestration. All orchestration state lives ephemerally under `.ag-codex/` and `.worktrees/` (excluded locally via `.git/info/exclude`).

## 2. Fixed Role Separation

1. **Orchestrator (`Neon`, high)**
   - Analyze the codebase, clarify requirements, and write `PLAN.md` (or a concise task spec) with explicit, testable acceptance criteria.
   - Coordinate execution through the four Codex skills below. Avoid directly writing large implementations when a task should be delegated to the Worker.
   - Keep context clean: read the compact summary and tail output returned by `codex-runner.mjs`; only inspect `.ag-codex/logs/<taskId>.log` when deeper diagnostics are needed.

2. **Advisor (`astra`, xhigh, `read-only`) — `/codex-advise`**
   - Invoke before major architecture changes, risky refactors, concurrency/algorithm design, or schema migrations.
   - Reviews risks, invariants, edge cases, and simpler alternatives without modifying repository files.

3. **Worker (`sol`, high, `workspace-write`) — `/codex-work`**
   - Implements scoped tasks strictly inside an isolated Git worktree at `.worktrees/<taskId>` (branch `codex/<taskId>`).
   - Runs project build/lint/test commands inside the worktree and reports changed files and test outcomes.

4. **Verifier (`astra`, high, `read-only`) — `/codex-verify`**
   - Independently audits the worktree diff, edge cases, numerical/logical consistency, acceptance criteria, and test results.
   - Returns a structured JSON verdict (`"PASS"` or `"FAIL"`) with actionable issues. Never self-certify a Worker's output without running `/codex-verify` on non-trivial changes.

5. **Escalation (`astra`, xhigh fix or `Neon` cross-analysis) — `/codex-escalate`**
   - Verification failure counts are tracked per `taskId` in `.ag-codex/state.json`.
   - **Hard stop on repeated failures:** When the same verification fails **2 consecutive times** (`consecutiveFailures >= 2`, `escalateRecommended: true`), **stop retrying `sol`**.
   - Switch immediately to `/codex-escalate` to either:
     - Let `astra` (`workspace-write`) directly diagnose and fix the issue in `.worktrees/<taskId>`, or
     - Run `astra` (`read-only`) in cross-analysis mode so Orchestrator (`Neon`) and `astra` jointly isolate the root cause before the next edit.

## 3. Standard Workflow & Hygiene

1. **Plan:** Inspect repo & project `AGENTS.md` -> define `<taskId>` and testable acceptance criteria.
2. **Advise (for large/risky changes):** Run `/codex-advise` with `astra` (`read-only`).
3. **Work:** Run `/codex-work` with `sol` (`workspace-write`) in `.worktrees/<taskId>`.
4. **Verify:** Run `/codex-verify` with `astra` (`read-only`).
   - If `FAIL` (1st time): feed the concrete verifier issues back into `/codex-work` on the same `<taskId>`.
   - If `FAIL` (2nd consecutive time, `escalateRecommended: true`): stop `sol` retries and run `/codex-escalate`.
5. **Integrate & Cleanup:** Once `verify` returns `PASS`, review/merge `codex/<taskId>` per project policy, then run `cleanup` to remove `.worktrees/<taskId>`. Never commit `.worktrees/` or `.ag-codex/` artifacts.
