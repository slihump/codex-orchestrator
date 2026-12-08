# Codex Orchestrator Rules

These rules govern multi-agent delegation between the primary Orchestrator and Codex CLI workers without requiring any MCP server or edits to project/global instruction files.

## 1. Rule Precedence

- **Target project rules always come first.** Any project-local `AGENTS.md`, `GEMINI.md`, or repository policy (build/test commands, forbidden files, formatting, commit conventions, security boundaries) strictly overrides these orchestration defaults.
- **Never modify** a target project's `AGENTS.md` or global `~/.gemini/GEMINI.md` to configure Codex orchestration. All orchestration state lives ephemerally under `.ag-codex/` and `.worktrees/` (excluded locally via `.git/info/exclude`).

## 2. Fixed Role Separation

1. **Orchestrator (`Neon`, high)**
   - Analyze the codebase, clarify requirements, and write `PLAN.md` (or a concise task spec) with explicit, testable acceptance criteria.
   - Coordinate execution through the four Codex skills below. Avoid directly writing large implementations when a task should be delegated to the Worker.
   - Keep context clean: read the compact JSON returned by `codex-runner.mjs`; only inspect `.ag-codex/logs/<taskId>.log` when an error or timeout requires deeper diagnostics.

2. **Advisor (`astra`, xhigh, `read-only`) — `/codex-advise`**
   - Invoke before major architecture changes, risky refactors, concurrency/algorithm design, or schema migrations.
   - Reviews risks, invariants, edge cases, and simpler alternatives without modifying repository files.

3. **Worker (`sol`, high, `workspace-write`) — `/codex-work`**
   - Implements scoped tasks in an isolated Git worktree at `.worktrees/<taskId>` (branch `codex/<taskId>`), or **in-place automatically** when already inside an isolated linked Git worktree (e.g., Swarm `workspace: "share"`).
   - Keep each `work` unit scoped to finish within **5–10 minutes** (one feature/screen/module slice) to avoid 600-second timeouts.
   - For builds that require host caches or network outside Codex's sandbox (e.g., Android Gradle), tell Codex not to run the blocked build inside the sandbox and pass `--post-cmd` (plus `--post-env` if needed) to `codex-runner.mjs` so the runner executes it directly and records the result for verification.

4. **Verifier (`astra`, high, `read-only`) — `/codex-verify`**
   - Independently audits the diff, edge cases, numerical/logical consistency, acceptance criteria, and test results, returning a structured JSON verdict (`"PASS"` or `"FAIL"`).
   - **Prevent moving goalposts:** On 2nd+ verification rounds after a `FAIL`, `codex-runner.mjs` automatically switches to `reverify` scope (injecting `lastIssues`) to confirm prior blocker/major fixes and check for regressions without failing on brand-new speculative nitpicks.
   - Never self-certify a Worker's output without running `/codex-verify` on non-trivial changes.

5. **Escalation (`astra`, xhigh fix or `Neon` cross-analysis) — `/codex-escalate`**
   - Failure and escalation counts are tracked per `taskId` in `.ag-codex/state.json`.
   - **Stop retrying `sol` after 2 consecutive `FAIL`s** (`escalateRecommended: true`): switch immediately to `/codex-escalate`.
   - **Hard cap on escalation loops:** `escalate --mode fix` is capped at **2 runs** by default (`maxEscalations: 2`). If verification still fails after the cap (`escalationCapReached: true`), **stop looping immediately** and escalate the remaining issues to the Coordinator or User rather than repeating `escalate ↔ verify`.

## 3. Execution & Swarm Token Hygiene

- **Never poll background runner tasks:** When `codex-runner.mjs` backgrounds, end your turn and wait for the system completion notification (use `NotificationTimeoutSeconds` if needed). Do **not** call `manage_task(status)` in a loop.
- **No double-nested worktrees:** Inside a Swarm worker's linked Git worktree, let `codex-runner.mjs` run in-place (default auto-detection) instead of creating `.worktrees/<taskId>` inside another worktree.
- **Avoid unnecessary `/swarm` overhead:** If work only needs parallel Codex execution, prefer running parallel background `codex-runner.mjs` tasks from a single Orchestrator session over spawning multiple Gemini Swarm workers.
- **Swarm model assignment (overrides `native_swarm` default model inheritance):**
  - Keep the **Coordinator** on `Neon High` (`gemini-4-neon-high`) for planning, architecture, and final integration.
  - Always assign **`gemini-4-hydrogen-low`** to **`monitor`** (and `narrator` if spawned) — never leave `model` unset so the stall monitor inherits `Neon High`. (If unavailable, run `swarm{action:"models", all:true}` and pick the lowest-tier Hydrogen/Flash model.)
  - For Swarm workers delegating implementation/verification to `codex-runner.mjs`, prefer **`gemini-4-hydrogen-medium`** (or `gemini-4-hydrogen-high` for complex multi-module slices) and keep them thin: pass `--post-cmd` for builds/tests and let `codex-runner.mjs` auto-inject `lastIssues` into `work`/`escalate` instead of having Gemini re-read dozens of source files on every cycle.

## 4. Standard Workflow & Hygiene

1. **Plan:** Inspect repo & project `AGENTS.md` -> define `<taskId>`, a 5–10 min scope, and testable acceptance criteria.
2. **Advise (for large/risky changes):** Run `/codex-advise` with `astra` (`xhigh`, `read-only`).
3. **Work:** Run `/codex-work` with `sol` (`high`, `workspace-write`) + `--post-cmd` for host build/test execution.
4. **Verify:** Run `/codex-verify` with `astra` (`high`, `read-only`).
   - If `FAIL` (1st time): feed the concrete verifier issues back into `/codex-work` on the same `<taskId>`.
   - If `FAIL` (2nd consecutive time, `escalateRecommended: true`): stop `sol` retries and run `/codex-escalate` (max 2 fix rounds).
   - If `escalationCapReached: true`: stop looping and report remaining issues to Coordinator/User.
5. **Integrate & Cleanup:** Once `verify` returns `PASS`, review/merge `codex/<taskId>` (or commit in-place) per project policy, then run `cleanup`. Never commit `.worktrees/` or `.ag-codex/` artifacts.
