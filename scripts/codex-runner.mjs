#!/usr/bin/env node
/**
 * Codex Orchestrator Runner (Node.js ESM, zero external dependencies)
 *
 * Subcommands:
 *   advise    - Read-only pre-implementation architecture/risk review (astra)
 *   work      - Isolated git worktree implementation & testing (sol)
 *   verify    - Independent read-only diff/test/edge-case audit (astra, JSON verdict)
 *   escalate  - Escalation after repeated failures: astra direct fix or cross-analysis
 *   cleanup   - Remove isolated worktree (and optionally branch/state)
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_TIMEOUT_SEC = 600;
const KILL_GRACE_MS = 5000;
const MAX_TAIL_LINES = 40;
const MAX_DIFF_CHARS = 24000;
const MAX_FINAL_MSG_CHARS = 8000;
const ESCALATION_THRESHOLD = 2;

const PROFILE_FALLBACKS = {
  sol: { model: 'gpt-6.2-sol', reasoningEffort: 'high' },
  astra: { model: 'gpt-6.2-astra', reasoningEffort: 'high' },
};

const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const DEFAULT_ROLE_EFFORTS = {
  work: 'high',
  verify: 'high',
  advise: 'xhigh',
  escalate: 'xhigh',
};

const VERIFY_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'checks', 'issues', 'testsRun', 'confidence'],
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
    summary: { type: 'string' },
    checks: {
      type: 'object',
      additionalProperties: false,
      required: [
        'diffQuality',
        'edgeCases',
        'numericConsistency',
        'testsVerified',
        'projectRulesRespected',
      ],
      properties: {
        diffQuality: { type: 'string', enum: ['pass', 'fail', 'na'] },
        edgeCases: { type: 'string', enum: ['pass', 'fail', 'na'] },
        numericConsistency: { type: 'string', enum: ['pass', 'fail', 'na'] },
        testsVerified: { type: 'string', enum: ['pass', 'fail', 'na'] },
        projectRulesRespected: { type: 'string', enum: ['pass', 'fail', 'na'] },
      },
    },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'file', 'detail', 'suggestedFix'],
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          file: { type: 'string' },
          detail: { type: 'string' },
          suggestedFix: { type: 'string' },
        },
      },
    },
    testsRun: {
      type: 'array',
      items: { type: 'string' },
    },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
};

function printUsage() {
  const text = `Usage: node codex-runner.mjs <subcommand> [options]

Subcommands:
  advise     Run read-only architecture & risk review with astra
  work       Implement & test task in .worktrees/<taskId> with sol
  verify     Independently audit worktree diff & tests with astra (PASS/FAIL JSON)
  escalate   Escalate a task (astra direct fix or read-only cross-analysis)
  cleanup    Remove .worktrees/<taskId> (and optionally branch/state)

Common options:
  --task-id <id>         Task identifier (alphanumeric, ., _, -; max 64 chars)
  --cwd <path>           Target repository directory (default: current directory)
  --prompt <text>        Task instructions (or use --prompt-file / stdin)
  --prompt-file <path>   File containing task instructions
  --timeout <seconds>    Execution timeout in seconds (default: ${DEFAULT_TIMEOUT_SEC})
  --base <git-ref>       Base branch/commit for worktree creation & diffing
  --profile <name>       Override Codex profile name (default: sol for work, astra otherwise)
  --effort <level>       Override reasoning effort (low|medium|high|xhigh|max|ultra;
                         defaults: work=high, verify=high, advise=xhigh, escalate=xhigh)

Subcommand options:
  work:
    --force              Allow sol retry even when consecutiveFailures >= ${ESCALATION_THRESHOLD}
  verify:
    --criteria <text>    Acceptance criteria text to audit against
    --criteria-file <p>  File containing acceptance criteria
    --worktree <path>    Explicit directory to verify (default: .worktrees/<taskId>)
  escalate:
    --mode <fix|analyze> fix = astra workspace-write edit (default); analyze = read-only
  cleanup:
    --delete-branch      Also delete git branch codex/<taskId>
    --force              Force worktree removal (and -D branch deletion)
    --purge-state        Remove taskId entry from .ag-codex/state.json

Exit codes:
  0  Success (or verify PASS)
  1  Runner / CLI / git / timeout error
  2  Verification FAIL or escalation guardrail triggered
`;
  process.stdout.write(text);
}

function parseArgs(argv) {
  const result = {
    subcommand: null,
    options: {},
    positionals: [],
  };

  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    result.options.help = true;
    return result;
  }

  result.subcommand = argv[0];
  const valueFlags = new Set([
    '--task-id',
    '--cwd',
    '--prompt',
    '--prompt-file',
    '--timeout',
    '--base',
    '--profile',
    '--effort',
    '--criteria',
    '--criteria-file',
    '--worktree',
    '--mode',
  ]);
  const boolFlags = new Set([
    '--force',
    '--delete-branch',
    '--purge-state',
    '--help',
    '-h',
  ]);

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      result.options.help = true;
      continue;
    }

    let flag = token;
    let inlineVal = null;
    const eqIdx = token.indexOf('=');
    if (token.startsWith('--') && eqIdx !== -1) {
      flag = token.slice(0, eqIdx);
      inlineVal = token.slice(eqIdx + 1);
    }

    if (boolFlags.has(flag)) {
      const key = camelCaseFlag(flag);
      result.options[key] = true;
      continue;
    }

    if (valueFlags.has(flag)) {
      let val = inlineVal;
      if (val === null) {
        if (i + 1 >= argv.length) {
          throw new Error(`Missing value for option ${flag}`);
        }
        val = argv[i + 1];
        i += 1;
      }
      result.options[camelCaseFlag(flag)] = val;
      continue;
    }

    if (token.startsWith('-')) {
      throw new Error(`Unknown option: ${token}`);
    }
    result.positionals.push(token);
  }

  return result;
}

function camelCaseFlag(flag) {
  return flag
    .replace(/^-+/, '')
    .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function validateTaskId(taskId) {
  if (!taskId || typeof taskId !== 'string') {
    throw new Error('Missing required option: --task-id <id>');
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(taskId) || taskId.includes('..')) {
    throw new Error(
      `Invalid --task-id "${taskId}". Must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$ and not contain "..".`
    );
  }
  return taskId;
}

function parseTimeoutSec(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_TIMEOUT_SEC;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) {
    throw new Error(`Invalid --timeout "${raw}". Expected a positive integer (seconds).`);
  }
  return num;
}

function parseReasoningEffort(raw, subcommand) {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_ROLE_EFFORTS[subcommand] || 'high';
  }
  const normalized = String(raw).trim().toLowerCase();
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Invalid --effort "${raw}". Expected one of: ${Array.from(VALID_REASONING_EFFORTS).join(', ')}.`
    );
  }
  return normalized;
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) {
    return '';
  }
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function resolveTextInput(inlineText, filePath, cwd, allowStdin = true) {
  if (inlineText && inlineText.trim().length > 0) {
    return inlineText.trim();
  }
  if (filePath) {
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
    return fs.readFileSync(resolved, 'utf8').trim();
  }
  if (allowStdin) {
    return await readStdinIfPiped();
  }
  return '';
}

function spawnCommand(bin, args, { cwd, env, stdinText = null, timeoutMs = 60000, logStream = null } = {}) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const isPosix = process.platform !== 'win32';
    const child = spawn(bin, args, {
      cwd,
      env: env || process.env,
      shell: false,
      detached: isPosix,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const combinedTail = [];
    let partialLine = '';
    let timedOut = false;
    let settled = false;
    let timeoutTimer = null;
    let killTimer = null;

    const pushChunkToLogAndTail = (chunkBuf) => {
      const str = chunkBuf.toString('utf8');
      if (logStream) {
        logStream.write(str);
      }
      const text = partialLine + str;
      const lines = text.split(/\r?\n/);
      partialLine = lines.pop() ?? '';
      for (const line of lines) {
        combinedTail.push(line);
        if (combinedTail.length > MAX_TAIL_LINES) {
          combinedTail.shift();
        }
      }
    };

    const signalProcessTree = (sig) => {
      if (isPosix && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fallback to direct child signal if process group already exited
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Ignore ESRCH
      }
    };

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        const msg = `\n[codex-runner] Timeout after ${Math.round(timeoutMs / 1000)}s; sending SIGTERM...\n`;
        pushChunkToLogAndTail(Buffer.from(msg, 'utf8'));
        signalProcessTree('SIGTERM');

        killTimer = setTimeout(() => {
          const killMsg = '[codex-runner] Process did not exit after SIGTERM grace period; sending SIGKILL...\n';
          pushChunkToLogAndTail(Buffer.from(killMsg, 'utf8'));
          signalProcessTree('SIGKILL');
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      pushChunkToLogAndTail(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      pushChunkToLogAndTail(chunk);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      const errMsg = `[codex-runner] Failed to spawn "${bin}": ${err.message}\n`;
      pushChunkToLogAndTail(Buffer.from(errMsg, 'utf8'));
      resolve({
        code: 1,
        signal: null,
        stdout,
        stderr: stderr + errMsg,
        tailLines: finalizeTail(combinedTail, partialLine),
        timedOut,
        durationMs: Date.now() - startTime,
        spawnError: err.message,
      });
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      resolve({
        code: code ?? (timedOut ? 124 : 1),
        signal,
        stdout,
        stderr,
        tailLines: finalizeTail(combinedTail, partialLine),
        timedOut,
        durationMs: Date.now() - startTime,
        spawnError: null,
      });
    });

    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.end(stdinText, 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

function finalizeTail(tailLines, partialLine) {
  const out = [...tailLines];
  if (partialLine.length > 0) {
    out.push(partialLine);
  }
  return out.slice(-MAX_TAIL_LINES);
}

async function runGit(args, cwd) {
  const res = await spawnCommand('git', args, { cwd, timeoutMs: 60000 });
  return {
    ok: res.code === 0,
    code: res.code,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
  };
}

async function resolveGitContext(cwd) {
  const top = await runGit(['rev-parse', '--show-toplevel'], cwd);
  if (!top.ok) {
    throw new Error(`Not inside a Git repository (cwd: ${cwd}): ${top.stderr}`);
  }
  const repoRoot = top.stdout;

  const common = await runGit(['rev-parse', '--git-common-dir'], repoRoot);
  if (!common.ok) {
    throw new Error(`Failed to resolve git common dir: ${common.stderr}`);
  }
  const gitCommonDir = path.isAbsolute(common.stdout)
    ? common.stdout
    : path.resolve(repoRoot, common.stdout);

  return { repoRoot, gitCommonDir };
}

function ensureLocalGitExcludes(gitCommonDir) {
  const infoDir = path.join(gitCommonDir, 'info');
  const excludeFile = path.join(infoDir, 'exclude');
  fs.mkdirSync(infoDir, { recursive: true });

  let content = '';
  if (fs.existsSync(excludeFile)) {
    content = fs.readFileSync(excludeFile, 'utf8');
  }

  const lines = new Set(content.split(/\r?\n/).map((l) => l.trim()));
  const entriesToAdd = [];
  for (const pattern of ['.worktrees/', '.ag-codex/']) {
    if (!lines.has(pattern)) {
      entriesToAdd.push(pattern);
    }
  }

  if (entriesToAdd.length > 0) {
    const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
    const block = `${prefix}# Added locally by codex-orchestrator\n${entriesToAdd.join('\n')}\n`;
    fs.appendFileSync(excludeFile, block, 'utf8');
  }
}

function getAgPaths(repoRoot, taskId) {
  const agDir = path.join(repoRoot, '.ag-codex');
  const logsDir = path.join(agDir, 'logs');
  const schemasDir = path.join(agDir, 'schemas');
  const tmpDir = path.join(agDir, 'tmp');
  const statePath = path.join(agDir, 'state.json');
  const worktreesDir = path.join(repoRoot, '.worktrees');
  const worktreePath = taskId ? path.join(worktreesDir, taskId) : null;
  const logPath = taskId ? path.join(logsDir, `${taskId}.log`) : null;

  return {
    agDir,
    logsDir,
    schemasDir,
    tmpDir,
    statePath,
    worktreesDir,
    worktreePath,
    logPath,
  };
}

function ensureDirs(paths) {
  fs.mkdirSync(paths.logsDir, { recursive: true });
  fs.mkdirSync(paths.schemasDir, { recursive: true });
  fs.mkdirSync(paths.tmpDir, { recursive: true });
}

function loadState(statePath) {
  if (!fs.existsSync(statePath)) {
    return { version: 1, tasks: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.tasks && typeof parsed.tasks === 'object') {
      return parsed;
    }
  } catch {
    // Corrupted state file falls back cleanly
  }
  return { version: 1, tasks: {} };
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

function getOrCreateTaskState(state, taskId) {
  if (!state.tasks[taskId]) {
    const now = new Date().toISOString();
    state.tasks[taskId] = {
      taskId,
      status: 'initialized',
      baseRef: null,
      baseSha: null,
      branch: `codex/${taskId}`,
      worktreePath: null,
      consecutiveFailures: 0,
      totalFailures: 0,
      escalateRecommended: false,
      lastVerdict: null,
      lastSummary: null,
      lastIssues: [],
      history: [],
      createdAt: now,
      updatedAt: now,
    };
  }
  return state.tasks[taskId];
}

function pushHistory(taskState, entry) {
  taskState.history = taskState.history || [];
  taskState.history.push({
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (taskState.history.length > 30) {
    taskState.history = taskState.history.slice(-30);
  }
  taskState.updatedAt = new Date().toISOString();
}

function resolveCodexProfileArgs(profileName, reasoningEffort) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const v2ProfilePath = path.join(codexHome, `${profileName}.config.toml`);

  if (fs.existsSync(v2ProfilePath)) {
    return {
      args: ['-p', profileName],
      profileSource: v2ProfilePath,
    };
  }

  const fallback = PROFILE_FALLBACKS[profileName];
  if (fallback) {
    const eff = reasoningEffort || fallback.reasoningEffort;
    return {
      args: ['-m', fallback.model],
      profileSource: `fallback(${fallback.model},${eff})`,
    };
  }

  return {
    args: ['-p', profileName],
    profileSource: `profile(${profileName})`,
  };
}

async function runCodexExec({
  subcommand,
  taskId,
  profile,
  reasoningEffort,
  sandbox,
  execDir,
  prompt,
  timeoutSec,
  logPath,
  tmpDir,
  outputSchemaPath = null,
}) {
  const runId = `${Date.now()}-${process.pid}`;
  const lastMsgPath = path.join(tmpDir, `${taskId}-${subcommand}-${runId}.last.txt`);
  const effectiveEffort = reasoningEffort || DEFAULT_ROLE_EFFORTS[subcommand] || 'high';
  const { args: profileArgs, profileSource } = resolveCodexProfileArgs(profile, effectiveEffort);

  const codexArgs = [
    'exec',
    ...profileArgs,
    '-c',
    `model_reasoning_effort="${effectiveEffort}"`,
    '-s',
    sandbox,
    '-c',
    'approval_policy="never"',
    '-C',
    execDir,
    '--ephemeral',
    '--color',
    'never',
    '-o',
    lastMsgPath,
  ];

  if (outputSchemaPath) {
    codexArgs.push('--output-schema', outputSchemaPath);
  }
  codexArgs.push('-');

  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const banner = `\n=== [${new Date().toISOString()}] ${subcommand.toUpperCase()} taskId=${taskId} profile=${profile} (${profileSource}) effort=${effectiveEffort} sandbox=${sandbox} cwd=${execDir} ===\n`;
  logStream.write(banner);

  const res = await spawnCommand('codex', codexArgs, {
    cwd: execDir,
    stdinText: prompt,
    timeoutMs: timeoutSec * 1000,
    logStream,
  });

  logStream.write(
    `\n=== [${new Date().toISOString()}] END ${subcommand.toUpperCase()} exitCode=${res.code} timedOut=${res.timedOut} durationMs=${res.durationMs} ===\n`
  );
  await new Promise((resolve) => logStream.end(resolve));

  let finalMessage = '';
  if (fs.existsSync(lastMsgPath)) {
    finalMessage = fs.readFileSync(lastMsgPath, 'utf8').trim();
    try {
      fs.unlinkSync(lastMsgPath);
    } catch {
      // Best-effort temp cleanup
    }
  }

  return {
    ...res,
    profileSource,
    reasoningEffort: effectiveEffort,
    finalMessage,
  };
}

function truncateText(text, maxChars) {
  if (!text || text.length <= maxChars) return text || '';
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars; see full log]`;
}

function emitOutput(summaryObj, tailLines = []) {
  process.stdout.write(`${JSON.stringify(summaryObj, null, 2)}\n`);
  if (tailLines && tailLines.length > 0) {
    const capped = tailLines.slice(-MAX_TAIL_LINES);
    process.stdout.write(`\n--- LOG TAIL (last ${capped.length} lines) ---\n`);
    process.stdout.write(`${capped.join('\n')}\n`);
  }
}

async function ensureWorktree(repoRoot, taskId, baseRefOpt, existingTaskState) {
  const worktreesDir = path.join(repoRoot, '.worktrees');
  const worktreePath = path.join(worktreesDir, taskId);
  const branch = `codex/${taskId}`;

  fs.mkdirSync(worktreesDir, { recursive: true });

  const resolvedBaseRef = baseRefOpt || existingTaskState?.baseRef || 'HEAD';
  const baseShaRes = await runGit(['rev-parse', resolvedBaseRef], repoRoot);
  if (!baseShaRes.ok) {
    throw new Error(
      `Unable to resolve base git ref "${resolvedBaseRef}" (repository must have at least one commit): ${baseShaRes.stderr}`
    );
  }
  const baseSha = existingTaskState?.baseSha || baseShaRes.stdout;

  if (fs.existsSync(worktreePath)) {
    const check = await runGit(['rev-parse', '--is-inside-work-tree'], worktreePath);
    if (!check.ok) {
      throw new Error(`Path exists but is not a valid git worktree: ${worktreePath}`);
    }
    return {
      worktreePath,
      branch,
      baseRef: resolvedBaseRef,
      baseSha,
      created: false,
    };
  }

  const branchCheck = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot);
  const addArgs = branchCheck.ok
    ? ['worktree', 'add', worktreePath, branch]
    : ['worktree', 'add', '-b', branch, worktreePath, baseShaRes.stdout];

  const addRes = await runGit(addArgs, repoRoot);
  if (!addRes.ok) {
    throw new Error(`Failed to create worktree at ${worktreePath}: ${addRes.stderr}`);
  }

  return {
    worktreePath,
    branch,
    baseRef: resolvedBaseRef,
    baseSha: baseShaRes.stdout,
    created: true,
  };
}

async function collectWorktreeDiffSummary(workDir, baseSha) {
  const statusRes = await runGit(['status', '--short'], workDir);
  const untrackedRes = await runGit(['ls-files', '--others', '--exclude-standard'], workDir);
  const ref = baseSha || 'HEAD';

  const statRes = await runGit(['diff', '--stat', ref], workDir);
  const diffRes = await runGit(['diff', ref], workDir);

  let diffText = diffRes.ok ? diffRes.stdout : '';
  if (diffText.length > MAX_DIFF_CHARS) {
    diffText = `${diffText.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated at ${MAX_DIFF_CHARS} chars; inspect files directly in read-only mode]`;
  }

  return {
    status: statusRes.ok ? statusRes.stdout : '(git status unavailable)',
    untrackedFiles: untrackedRes.ok && untrackedRes.stdout ? untrackedRes.stdout.split('\n') : [],
    diffStat: statRes.ok ? statRes.stdout : '',
    diffText,
  };
}

function parseVerifyJson(rawText) {
  if (!rawText) {
    return { ok: false, error: 'Verifier produced an empty final message.' };
  }
  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  try {
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, error: 'Verifier output JSON is not an object.' };
    }
    if (parsed.verdict !== 'PASS' && parsed.verdict !== 'FAIL') {
      return { ok: false, error: `Invalid verdict value: ${String(parsed.verdict)}` };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, error: `Failed to parse verifier JSON: ${err.message}` };
  }
}

async function handleAdvise(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const { repoRoot, gitCommonDir } = await resolveGitContext(cwd);
  ensureLocalGitExcludes(gitCommonDir);

  const taskId = opts.taskId
    ? validateTaskId(opts.taskId)
    : `advise-${Date.now()}`;
  const timeoutSec = parseTimeoutSec(opts.timeout);
  const profile = opts.profile || 'astra';
  const reasoningEffort = parseReasoningEffort(opts.effort, 'advise');
  const prompt = await resolveTextInput(opts.prompt, opts.promptFile, cwd, true);
  if (!prompt) {
    throw new Error('advise requires --prompt, --prompt-file, or stdin input.');
  }

  const agPaths = getAgPaths(repoRoot, taskId);
  ensureDirs(agPaths);

  const wrappedPrompt = [
    'You are acting as the READ-ONLY Advisor (Astra) for a codebase orchestration workflow.',
    'Do NOT attempt to modify files. Respect any project-local AGENTS.md or GEMINI.md rules first.',
    'Review the proposal below for architectural risks, hidden invariants, edge cases, numeric/concurrency pitfalls, and simpler alternatives.',
    'Return a concise, structured advisory report with clear recommendations.',
    '',
    '--- PROPOSAL / QUESTION ---',
    prompt,
  ].join('\n');

  const execRes = await runCodexExec({
    subcommand: 'advise',
    taskId,
    profile,
    reasoningEffort,
    sandbox: 'read-only',
    execDir: repoRoot,
    prompt: wrappedPrompt,
    timeoutSec,
    logPath: agPaths.logPath,
    tmpDir: agPaths.tmpDir,
  });

  const ok = execRes.code === 0 && !execRes.timedOut;
  emitOutput(
    {
      ok,
      command: 'advise',
      taskId,
      profile,
      profileSource: execRes.profileSource,
      reasoningEffort: execRes.reasoningEffort,
      sandbox: 'read-only',
      cwd: repoRoot,
      exitCode: execRes.code,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      logPath: agPaths.logPath,
      advice: truncateText(execRes.finalMessage, MAX_FINAL_MSG_CHARS),
    },
    execRes.tailLines
  );

  process.exitCode = ok ? 0 : 1;
}

async function handleWork(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const { repoRoot, gitCommonDir } = await resolveGitContext(cwd);
  ensureLocalGitExcludes(gitCommonDir);

  const taskId = validateTaskId(opts.taskId);
  const timeoutSec = parseTimeoutSec(opts.timeout);
  const profile = opts.profile || 'sol';
  const reasoningEffort = parseReasoningEffort(opts.effort, 'work');
  const prompt = await resolveTextInput(opts.prompt, opts.promptFile, cwd, true);
  if (!prompt) {
    throw new Error('work requires --prompt, --prompt-file, or stdin input.');
  }

  const agPaths = getAgPaths(repoRoot, taskId);
  ensureDirs(agPaths);
  const state = loadState(agPaths.statePath);
  const taskState = getOrCreateTaskState(state, taskId);

  if (taskState.consecutiveFailures >= ESCALATION_THRESHOLD && !opts.force) {
    emitOutput({
      ok: false,
      command: 'work',
      taskId,
      blockedByEscalationRule: true,
      consecutiveFailures: taskState.consecutiveFailures,
      escalateRecommended: true,
      message: `Task "${taskId}" has ${taskState.consecutiveFailures} consecutive verification failures. Stop retrying sol and invoke /codex-escalate (or pass --force to override).`,
      statePath: agPaths.statePath,
      logPath: agPaths.logPath,
    });
    process.exitCode = 2;
    return;
  }

  const wt = await ensureWorktree(repoRoot, taskId, opts.base, taskState);
  taskState.status = 'working';
  taskState.baseRef = wt.baseRef;
  taskState.baseSha = wt.baseSha;
  taskState.branch = wt.branch;
  taskState.worktreePath = wt.worktreePath;
  saveState(agPaths.statePath, state);

  const priorIssuesBlock =
    taskState.lastVerdict === 'FAIL' && Array.isArray(taskState.lastIssues) && taskState.lastIssues.length > 0
      ? `\n\n--- PREVIOUS VERIFICATION ISSUES TO FIX ---\n${JSON.stringify(taskState.lastIssues, null, 2)}`
      : '';

  const wrappedPrompt = [
    'You are acting as the isolated Worker (Sol) inside a dedicated Git worktree.',
    'Follow the project-local AGENTS.md / GEMINI.md rules (build, test, style, forbidden files) with highest priority.',
    'Implement the requested changes cleanly inside this worktree, run relevant tests, and report what you changed and the exact test commands & outcomes.',
    'Do NOT modify files outside this worktree and do NOT edit project AGENTS.md or global ~/.gemini/GEMINI.md.',
    '',
    '--- TASK INSTRUCTIONS ---',
    prompt,
    priorIssuesBlock,
  ].join('\n');

  const execRes = await runCodexExec({
    subcommand: 'work',
    taskId,
    profile,
    reasoningEffort,
    sandbox: 'workspace-write',
    execDir: wt.worktreePath,
    prompt: wrappedPrompt,
    timeoutSec,
    logPath: agPaths.logPath,
    tmpDir: agPaths.tmpDir,
  });

  const diffInfo = await collectWorktreeDiffSummary(wt.worktreePath, wt.baseSha);
  const ok = execRes.code === 0 && !execRes.timedOut;

  pushHistory(taskState, {
    command: 'work',
    profile,
    reasoningEffort: execRes.reasoningEffort,
    exitCode: execRes.code,
    timedOut: execRes.timedOut,
    durationMs: execRes.durationMs,
  });
  saveState(agPaths.statePath, state);

  emitOutput(
    {
      ok,
      command: 'work',
      taskId,
      profile,
      profileSource: execRes.profileSource,
      reasoningEffort: execRes.reasoningEffort,
      sandbox: 'workspace-write',
      worktreePath: wt.worktreePath,
      worktreeCreated: wt.created,
      branch: wt.branch,
      baseRef: wt.baseRef,
      baseSha: wt.baseSha,
      exitCode: execRes.code,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      gitStatus: diffInfo.status,
      diffStat: diffInfo.diffStat,
      untrackedFiles: diffInfo.untrackedFiles,
      consecutiveFailures: taskState.consecutiveFailures,
      escalateRecommended: taskState.escalateRecommended,
      statePath: agPaths.statePath,
      logPath: agPaths.logPath,
      summary: truncateText(execRes.finalMessage, MAX_FINAL_MSG_CHARS),
    },
    execRes.tailLines
  );

  process.exitCode = ok ? 0 : 1;
}

async function handleVerify(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const { repoRoot, gitCommonDir } = await resolveGitContext(cwd);
  ensureLocalGitExcludes(gitCommonDir);

  const taskId = validateTaskId(opts.taskId);
  const timeoutSec = parseTimeoutSec(opts.timeout);
  const profile = opts.profile || 'astra';
  const reasoningEffort = parseReasoningEffort(opts.effort, 'verify');

  const agPaths = getAgPaths(repoRoot, taskId);
  ensureDirs(agPaths);

  const state = loadState(agPaths.statePath);
  const taskState = getOrCreateTaskState(state, taskId);

  const targetDir = opts.worktree
    ? path.resolve(cwd, opts.worktree)
    : fs.existsSync(agPaths.worktreePath)
      ? agPaths.worktreePath
      : repoRoot;

  if (!fs.existsSync(targetDir)) {
    throw new Error(`Target worktree/directory does not exist: ${targetDir}`);
  }

  const criteria =
    (await resolveTextInput(opts.criteria, opts.criteriaFile, cwd, false)) ||
    (await resolveTextInput(opts.prompt, opts.promptFile, cwd, true));

  const baseSha = opts.base || taskState.baseSha || 'HEAD';
  const diffInfo = await collectWorktreeDiffSummary(targetDir, baseSha);

  const schemaPath = path.join(agPaths.schemasDir, 'verify-output.schema.json');
  fs.writeFileSync(schemaPath, `${JSON.stringify(VERIFY_OUTPUT_SCHEMA, null, 2)}\n`, 'utf8');

  const wrappedPrompt = [
    'You are acting as the independent READ-ONLY Verifier (Astra).',
    'Audit the implementation in this working directory strictly and objectively.',
    'Check: (1) diff quality & scope, (2) edge cases & error handling, (3) numerical/logical consistency, (4) test coverage & actual test execution (run read-only test commands where possible), and (5) compliance with project AGENTS.md / GEMINI.md rules.',
    'Do NOT modify any files. Return ONLY JSON matching the provided output schema.',
    'Set verdict="PASS" only if all acceptance criteria are met with no blocker or major issues; otherwise set verdict="FAIL" with concrete, actionable issues.',
    '',
    '--- ACCEPTANCE CRITERIA / CONTEXT ---',
    criteria || '(No explicit criteria supplied; verify correctness, edge cases, tests, and code quality based on the diff and repository.)',
    '',
    '--- GIT STATUS ---',
    diffInfo.status || '(clean)',
    '',
    '--- UNTRACKED FILES ---',
    diffInfo.untrackedFiles.length > 0 ? diffInfo.untrackedFiles.join('\n') : '(none)',
    '',
    '--- GIT DIFF STAT ---',
    diffInfo.diffStat || '(no tracked diff against base)',
    '',
    '--- GIT DIFF ---',
    diffInfo.diffText || '(no tracked diff; inspect untracked files and commits in this worktree directly)',
  ].join('\n');

  const execRes = await runCodexExec({
    subcommand: 'verify',
    taskId,
    profile,
    reasoningEffort,
    sandbox: 'read-only',
    execDir: targetDir,
    prompt: wrappedPrompt,
    timeoutSec,
    logPath: agPaths.logPath,
    tmpDir: agPaths.tmpDir,
    outputSchemaPath: schemaPath,
  });

  const parsed = parseVerifyJson(execRes.finalMessage);
  const execSucceeded = execRes.code === 0 && !execRes.timedOut;
  let verification;
  if (execSucceeded && parsed.ok) {
    verification = parsed.data;
  } else {
    verification = {
      verdict: 'FAIL',
      summary: execRes.timedOut
        ? `Verifier timed out after ${timeoutSec}s.`
        : !execSucceeded
          ? `Verifier process exited with code ${execRes.code}.`
          : parsed.error,
      checks: {
        diffQuality: 'na',
        edgeCases: 'na',
        numericConsistency: 'na',
        testsVerified: 'fail',
        projectRulesRespected: 'na',
      },
      issues: [
        {
          severity: 'blocker',
          file: '(verifier)',
          detail: execRes.timedOut
            ? `Timeout after ${timeoutSec}s`
            : parsed.error || `codex exec exited with code ${execRes.code}`,
          suggestedFix: `Inspect full log at ${agPaths.logPath}`,
        },
      ],
      testsRun: [],
      confidence: 'low',
    };
  }

  const passed = verification.verdict === 'PASS';
  if (passed) {
    taskState.status = 'verified_pass';
    taskState.consecutiveFailures = 0;
    taskState.escalateRecommended = false;
  } else {
    taskState.status = 'verified_fail';
    taskState.consecutiveFailures = (taskState.consecutiveFailures || 0) + 1;
    taskState.totalFailures = (taskState.totalFailures || 0) + 1;
    taskState.escalateRecommended = taskState.consecutiveFailures >= ESCALATION_THRESHOLD;
  }
  taskState.lastVerdict = verification.verdict;
  taskState.lastSummary = verification.summary;
  taskState.lastIssues = verification.issues || [];
  taskState.worktreePath = targetDir;

  pushHistory(taskState, {
    command: 'verify',
    profile,
    reasoningEffort: execRes.reasoningEffort,
    verdict: verification.verdict,
    consecutiveFailures: taskState.consecutiveFailures,
    escalateRecommended: taskState.escalateRecommended,
    exitCode: execRes.code,
    timedOut: execRes.timedOut,
    durationMs: execRes.durationMs,
  });
  saveState(agPaths.statePath, state);

  emitOutput(
    {
      ok: passed,
      command: 'verify',
      taskId,
      profile,
      profileSource: execRes.profileSource,
      reasoningEffort: execRes.reasoningEffort,
      sandbox: 'read-only',
      worktreePath: targetDir,
      verdict: verification.verdict,
      consecutiveFailures: taskState.consecutiveFailures,
      totalFailures: taskState.totalFailures,
      escalateRecommended: taskState.escalateRecommended,
      exitCode: execRes.code,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      statePath: agPaths.statePath,
      logPath: agPaths.logPath,
      verification,
    },
    execRes.tailLines
  );

  process.exitCode = passed ? 0 : execSucceeded ? 2 : 1;
}

async function handleEscalate(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const { repoRoot, gitCommonDir } = await resolveGitContext(cwd);
  ensureLocalGitExcludes(gitCommonDir);

  const taskId = validateTaskId(opts.taskId);
  const timeoutSec = parseTimeoutSec(opts.timeout);
  const profile = opts.profile || 'astra';
  const reasoningEffort = parseReasoningEffort(opts.effort, 'escalate');
  const mode = (opts.mode || 'fix').toLowerCase();
  if (mode !== 'fix' && mode !== 'analyze') {
    throw new Error(`Invalid --mode "${opts.mode}". Expected "fix" or "analyze".`);
  }

  const agPaths = getAgPaths(repoRoot, taskId);
  ensureDirs(agPaths);
  const state = loadState(agPaths.statePath);
  const taskState = getOrCreateTaskState(state, taskId);

  const extraPrompt = await resolveTextInput(opts.prompt, opts.promptFile, cwd, true);
  let execDir;
  let sandbox;

  if (mode === 'fix') {
    const wt = await ensureWorktree(repoRoot, taskId, opts.base, taskState);
    execDir = wt.worktreePath;
    sandbox = 'workspace-write';
    taskState.baseRef = wt.baseRef;
    taskState.baseSha = wt.baseSha;
    taskState.branch = wt.branch;
    taskState.worktreePath = wt.worktreePath;
  } else {
    execDir = fs.existsSync(agPaths.worktreePath) ? agPaths.worktreePath : repoRoot;
    sandbox = 'read-only';
  }

  const diffInfo = await collectWorktreeDiffSummary(execDir, taskState.baseSha || 'HEAD');

  const wrappedPrompt = [
    mode === 'fix'
      ? 'You are acting as the ESCALATION ENGINEER (Astra, workspace-write) after repeated worker verification failures.'
      : 'You are acting as the ESCALATION ANALYST (Astra, read-only) for cross root-cause analysis with the Orchestrator (Neon).',
    'Respect project-local AGENTS.md / GEMINI.md rules with highest priority.',
    mode === 'fix'
      ? 'Diagnose the true root cause, apply a minimal, clean, complete fix inside this worktree, run all relevant tests, and report the root cause, changes, and test results.'
      : 'Do NOT modify files. Perform a deep root-cause diagnosis explaining why previous attempts failed, exact file/line evidence, competing hypotheses, and a concrete minimal remediation plan.',
    '',
    `--- FAILURE HISTORY (consecutiveFailures=${taskState.consecutiveFailures}, totalFailures=${taskState.totalFailures}) ---`,
    `Last Verdict: ${taskState.lastVerdict || 'unknown'}`,
    `Last Summary: ${taskState.lastSummary || '(none)'}`,
    `Last Issues:\n${JSON.stringify(taskState.lastIssues || [], null, 2)}`,
    '',
    '--- ORCHESTRATOR ESCALATION CONTEXT ---',
    extraPrompt || '(No additional notes provided; focus on resolving the recorded verification issues.)',
    '',
    '--- CURRENT GIT STATUS & DIFF STAT ---',
    diffInfo.status || '(clean)',
    diffInfo.diffStat || '(no diff stat)',
  ].join('\n');

  const execRes = await runCodexExec({
    subcommand: 'escalate',
    taskId,
    profile,
    reasoningEffort,
    sandbox,
    execDir,
    prompt: wrappedPrompt,
    timeoutSec,
    logPath: agPaths.logPath,
    tmpDir: agPaths.tmpDir,
  });

  const ok = execRes.code === 0 && !execRes.timedOut;
  taskState.status = mode === 'fix' ? 'escalated_fixed' : 'escalated_analyzed';
  pushHistory(taskState, {
    command: 'escalate',
    mode,
    profile,
    reasoningEffort: execRes.reasoningEffort,
    sandbox,
    exitCode: execRes.code,
    timedOut: execRes.timedOut,
    durationMs: execRes.durationMs,
  });
  saveState(agPaths.statePath, state);

  emitOutput(
    {
      ok,
      command: 'escalate',
      mode,
      taskId,
      profile,
      profileSource: execRes.profileSource,
      reasoningEffort: execRes.reasoningEffort,
      sandbox,
      worktreePath: execDir,
      consecutiveFailures: taskState.consecutiveFailures,
      escalateRecommended: taskState.escalateRecommended,
      exitCode: execRes.code,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      statePath: agPaths.statePath,
      logPath: agPaths.logPath,
      summary: truncateText(execRes.finalMessage, MAX_FINAL_MSG_CHARS),
    },
    execRes.tailLines
  );

  process.exitCode = ok ? 0 : 1;
}

async function handleCleanup(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const { repoRoot } = await resolveGitContext(cwd);
  const taskId = validateTaskId(opts.taskId);

  const agPaths = getAgPaths(repoRoot, taskId);
  const worktreePath = agPaths.worktreePath;
  const branch = `codex/${taskId}`;

  let worktreeRemoved = false;
  let branchDeleted = false;
  const notes = [];

  if (fs.existsSync(worktreePath)) {
    const rmArgs = opts.force
      ? ['worktree', 'remove', '--force', worktreePath]
      : ['worktree', 'remove', worktreePath];
    let rmRes = await runGit(rmArgs, repoRoot);
    if (!rmRes.ok && !opts.force) {
      // Retry with --force if untracked/modified files block clean removal when requested?
      // Report clearly so callers don't silently lose uncommitted work unless --force is passed.
      throw new Error(
        `Failed to remove worktree "${worktreePath}" (pass --force if it has uncommitted changes): ${rmRes.stderr}`
      );
    }
    if (!rmRes.ok) {
      throw new Error(`Failed to remove worktree "${worktreePath}": ${rmRes.stderr}`);
    }
    worktreeRemoved = true;
  } else {
    notes.push('Worktree directory did not exist; skipped removal.');
  }

  await runGit(['worktree', 'prune'], repoRoot);

  // Remove empty .worktrees directory if nothing remains inside
  if (fs.existsSync(agPaths.worktreesDir)) {
    const remaining = fs.readdirSync(agPaths.worktreesDir);
    if (remaining.length === 0) {
      fs.rmdirSync(agPaths.worktreesDir);
    }
  }

  if (opts.deleteBranch) {
    const branchCheck = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot);
    if (branchCheck.ok) {
      const delFlag = opts.force ? '-D' : '-d';
      const delRes = await runGit(['branch', delFlag, branch], repoRoot);
      if (!delRes.ok) {
        throw new Error(
          `Worktree removed, but failed to delete branch "${branch}" (use --force to delete unmerged branch): ${delRes.stderr}`
        );
      }
      branchDeleted = true;
    } else {
      notes.push(`Branch "${branch}" did not exist; skipped deletion.`);
    }
  }

  if (fs.existsSync(agPaths.statePath)) {
    const state = loadState(agPaths.statePath);
    if (state.tasks[taskId]) {
      if (opts.purgeState) {
        delete state.tasks[taskId];
      } else {
        state.tasks[taskId].status = 'cleaned';
        state.tasks[taskId].cleanedAt = new Date().toISOString();
        pushHistory(state.tasks[taskId], {
          command: 'cleanup',
          worktreeRemoved,
          branchDeleted,
        });
      }
      saveState(agPaths.statePath, state);
    }
  }

  emitOutput({
    ok: true,
    command: 'cleanup',
    taskId,
    worktreePath,
    worktreeRemoved,
    branch,
    branchDeleted,
    statePath: agPaths.statePath,
    notes,
  });
}

async function main() {
  const { subcommand, options } = parseArgs(process.argv.slice(2));
  if (options.help || !subcommand) {
    printUsage();
    return;
  }

  switch (subcommand) {
    case 'advise':
      await handleAdvise(options);
      break;
    case 'work':
      await handleWork(options);
      break;
    case 'verify':
      await handleVerify(options);
      break;
    case 'escalate':
      await handleEscalate(options);
      break;
    case 'cleanup':
      await handleCleanup(options);
      break;
    default:
      throw new Error(`Unknown subcommand "${subcommand}". Expected one of: advise, work, verify, escalate, cleanup.`);
  }
}

main().catch((err) => {
  emitOutput({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  });
  process.exitCode = 1;
});
