#!/usr/bin/env node
/**
 * Codex Orchestrator Runner (Node.js ESM, zero external dependencies)
 *
 * Subcommands:
 *   advise    - Read-only pre-implementation architecture/risk review (astra, xhigh)
 *   work      - Isolated implementation & testing (sol, high)
 *   verify    - Independent read-only diff/test audit (astra, high, JSON verdict, auto reverify)
 *   escalate  - Escalation after repeated failures (astra, xhigh, capped by --max-escalations)
 *   cleanup   - Remove isolated worktree (and optionally branch/state)
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_TIMEOUT_SEC = 600;
const DEFAULT_POST_CMD_TIMEOUT_SEC = 300;
const KILL_GRACE_MS = 5000;
const MAX_TAIL_LINES_ERROR = 25;
const MAX_TAIL_LINES_VERBOSE = 40;
const MAX_POST_CMD_TAIL_LINES = 20;
const MAX_DIFF_CHARS = 24000;
const MAX_FINAL_MSG_CHARS = 2000;
const MAX_FINAL_MSG_CHARS_VERBOSE = 8000;
const ESCALATION_THRESHOLD = 2;
const DEFAULT_MAX_ESCALATIONS = 2;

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
  work       Implement & test task (sol) in .worktrees/<taskId> or in-place
  verify     Independently audit diff & tests with astra (PASS/FAIL JSON)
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
  --verbose              Include full summary (8000 chars) and log tail even on success

Worktree options (work / escalate --mode fix):
  --in-place             Work directly in --cwd without creating .worktrees/<taskId>
                         (auto-enabled when already inside a linked git worktree, e.g. Swarm,
                         unless .worktrees/<taskId> already exists)
  --create-worktree      Force creating .worktrees/<taskId> even inside a linked worktree

Post-command options (work / escalate --mode fix):
  --post-cmd <command>   Host-side build/test command to run after Codex exits
                         (executed via spawn with shell:false; no shell operators)
  --post-arg <arg>       Additional argument for --post-cmd (repeatable)
  --post-env <KEY=VAL>   Environment variable for --post-cmd (repeatable)
  --post-cmd-timeout <s> Timeout in seconds for --post-cmd (default: ${DEFAULT_POST_CMD_TIMEOUT_SEC})

Subcommand options:
  work:
    --force              Allow sol retry even when consecutiveFailures >= ${ESCALATION_THRESHOLD}
  verify:
    --criteria <text>    Acceptance criteria text to audit against
    --criteria-file <p>  File containing acceptance criteria
    --worktree <path>    Explicit directory to verify
    --scope <auto|full|reverify>
                         Audit scope (default: auto -> reverify on 2nd+ FAIL round)
    --max-escalations <n> Max escalations threshold reported in output (default: ${DEFAULT_MAX_ESCALATIONS})
  escalate:
    --mode <fix|analyze> fix = astra workspace-write edit (default); analyze = read-only
    --max-escalations <n> Hard cap on escalate --mode fix runs (default: ${DEFAULT_MAX_ESCALATIONS})
    --force              Override escalation cap guardrail
  cleanup:
    --delete-branch      Also delete git branch codex/<taskId>
    --force              Force worktree removal (and -D branch deletion)
    --purge-state        Remove taskId entry from .ag-codex/state.json

Exit codes:
  0  Success (or verify PASS)
  1  Runner / CLI / git / timeout / post-cmd error
  2  Verification FAIL or escalation guardrail/cap triggered
`;
  process.stdout.write(text);
}

function parseArgs(argv) {
  const result = {
    subcommand: null,
    options: {
      postArgs: [],
      postEnvs: [],
    },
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
    '--scope',
    '--max-escalations',
    '--post-cmd',
    '--post-cmd-timeout',
  ]);
  const repeatableFlags = new Set([
    '--post-arg',
    '--post-env',
  ]);
  const boolFlags = new Set([
    '--force',
    '--delete-branch',
    '--purge-state',
    '--in-place',
    '--create-worktree',
    '--verbose',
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

    if (repeatableFlags.has(flag)) {
      let val = inlineVal;
      if (val === null) {
        if (i + 1 >= argv.length) {
          throw new Error(`Missing value for option ${flag}`);
        }
        val = argv[i + 1];
        i += 1;
      }
      if (flag === '--post-arg') {
        result.options.postArgs.push(val);
      } else if (flag === '--post-env') {
        result.options.postEnvs.push(val);
      }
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

function parsePositiveInt(raw, flagName, defaultVal) {
  if (raw === undefined || raw === null || raw === '') {
    return defaultVal;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected a positive integer.`);
  }
  return num;
}

function parseTimeoutSec(raw) {
  return parsePositiveInt(raw, '--timeout', DEFAULT_TIMEOUT_SEC);
}

function parseMaxEscalations(raw) {
  return parsePositiveInt(raw, '--max-escalations', DEFAULT_MAX_ESCALATIONS);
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

function parseVerifyScope(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return 'auto';
  }
  const normalized = String(raw).trim().toLowerCase();
  if (!['auto', 'full', 'reverify'].includes(normalized)) {
    throw new Error(`Invalid --scope "${raw}". Expected one of: auto, full, reverify.`);
  }
  return normalized;
}

function tokenizeSimpleCommand(cmdStr) {
  if (/[\n\r]/.test(cmdStr)) {
    throw new Error('Invalid --post-cmd: multiline commands are not allowed.');
  }

  const forbiddenUnquoted = /[;&|`$<>()]/;
  const tokens = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < cmdStr.length; i += 1) {
    const ch = cmdStr[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < cmdStr.length) {
        current += cmdStr[i + 1];
        i += 1;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (forbiddenUnquoted.test(ch)) {
      throw new Error(
        'Invalid --post-cmd: shell operators (;, &, |, `, $, <, >, parens) are not allowed. Pass a direct executable and arguments, and use --post-env KEY=VAL for environment variables.'
      );
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }

  if (quote) {
    throw new Error('Invalid --post-cmd: unterminated quote.');
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    throw new Error('Invalid --post-cmd: command is empty.');
  }

  return tokens;
}

function parsePostEnvPairs(pairs) {
  const env = { ...process.env };
  for (const pair of pairs || []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) {
      throw new Error(`Invalid --post-env "${pair}". Expected KEY=VALUE.`);
    }
    const key = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable name in --post-env: "${key}".`);
    }
    env[key] = val;
  }
  return env;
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

function spawnCommand(
  bin,
  args,
  { cwd, env, stdinText = null, timeoutMs = 60000, logStream = null, maxTailLines = MAX_TAIL_LINES_VERBOSE } = {}
) {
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
        if (combinedTail.length > maxTailLines) {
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
        tailLines: finalizeTail(combinedTail, partialLine, maxTailLines),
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
        tailLines: finalizeTail(combinedTail, partialLine, maxTailLines),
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

function finalizeTail(tailLines, partialLine, maxTailLines) {
  const out = [...tailLines];
  if (partialLine.length > 0) {
    out.push(partialLine);
  }
  return out.slice(-maxTailLines);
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

  const gitDirRes = await runGit(['rev-parse', '--git-dir'], repoRoot);
  if (!gitDirRes.ok) {
    throw new Error(`Failed to resolve git dir: ${gitDirRes.stderr}`);
  }
  const gitDir = path.isAbsolute(gitDirRes.stdout)
    ? gitDirRes.stdout
    : path.resolve(repoRoot, gitDirRes.stdout);

  const common = await runGit(['rev-parse', '--git-common-dir'], repoRoot);
  if (!common.ok) {
    throw new Error(`Failed to resolve git common dir: ${common.stderr}`);
  }
  const gitCommonDir = path.isAbsolute(common.stdout)
    ? common.stdout
    : path.resolve(repoRoot, common.stdout);

  const isLinkedWorktree = fs.realpathSync(gitDir) !== fs.realpathSync(gitCommonDir);
  return { repoRoot, gitDir, gitCommonDir, isLinkedWorktree };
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
      inPlace: false,
      baseRef: null,
      baseSha: null,
      branch: `codex/${taskId}`,
      worktreePath: null,
      consecutiveFailures: 0,
      totalFailures: 0,
      escalationCount: 0,
      verifyCount: 0,
      escalateRecommended: false,
      lastVerdict: null,
      lastSummary: null,
      lastIssues: [],
      lastPostCmd: null,
      history: [],
      createdAt: now,
      updatedAt: now,
    };
  }
  if (state.tasks[taskId].escalationCount === undefined) state.tasks[taskId].escalationCount = 0;
  if (state.tasks[taskId].verifyCount === undefined) state.tasks[taskId].verifyCount = 0;
  if (state.tasks[taskId].inPlace === undefined) state.tasks[taskId].inPlace = false;
  if (state.tasks[taskId].lastPostCmd === undefined) state.tasks[taskId].lastPostCmd = null;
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
  verbose = false,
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
    maxTailLines: verbose ? MAX_TAIL_LINES_VERBOSE : MAX_TAIL_LINES_ERROR,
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

async function runPostCommand(opts, workDir, logPath, taskId) {
  if (!opts.postCmd) {
    return null;
  }

  const baseTokens = tokenizeSimpleCommand(opts.postCmd);
  const bin = baseTokens[0];
  const args = [...baseTokens.slice(1), ...(opts.postArgs || [])];
  const env = parsePostEnvPairs(opts.postEnvs);
  const timeoutSec = parsePositiveInt(opts.postCmdTimeout, '--post-cmd-timeout', DEFAULT_POST_CMD_TIMEOUT_SEC);
  const displayCmd = [bin, ...args].join(' ');

  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  logStream.write(`\n=== [${new Date().toISOString()}] POST_CMD taskId=${taskId} cwd=${workDir} cmd=${displayCmd} ===\n`);

  const res = await spawnCommand(bin, args, {
    cwd: workDir,
    env,
    timeoutMs: timeoutSec * 1000,
    logStream,
    maxTailLines: MAX_POST_CMD_TAIL_LINES,
  });

  logStream.write(
    `\n=== [${new Date().toISOString()}] END POST_CMD exitCode=${res.code} timedOut=${res.timedOut} durationMs=${res.durationMs} ===\n`
  );
  await new Promise((resolve) => logStream.end(resolve));

  const ok = res.code === 0 && !res.timedOut;
  const summary = {
    command: displayCmd,
    ok,
    exitCode: res.code,
    timedOut: res.timedOut,
    durationMs: res.durationMs,
    timestamp: new Date().toISOString(),
  };

  if (!ok || opts.verbose) {
    summary.tailLines = res.tailLines.slice(-MAX_POST_CMD_TAIL_LINES);
  }
  return summary;
}

function truncateText(text, maxChars) {
  if (!text || text.length <= maxChars) return text || '';
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars; see full log]`;
}

function emitOutput(summaryObj, { tailLines = [], includeTail = false, verbose = false } = {}) {
  process.stdout.write(`${JSON.stringify(summaryObj, null, 2)}\n`);
  if ((includeTail || verbose) && tailLines && tailLines.length > 0) {
    const cap = verbose ? MAX_TAIL_LINES_VERBOSE : MAX_TAIL_LINES_ERROR;
    const capped = tailLines.slice(-cap);
    process.stdout.write(`\n--- LOG TAIL (last ${capped.length} lines) ---\n`);
    process.stdout.write(`${capped.join('\n')}\n`);
  }
}

async function resolveWorkTarget(gitCtx, taskId, opts, existingTaskState) {
  const { repoRoot, isLinkedWorktree } = gitCtx;
  const worktreesDir = path.join(repoRoot, '.worktrees');
  const nestedWorktreePath = path.join(worktreesDir, taskId);
  const nestedExists = fs.existsSync(nestedWorktreePath);

  // Backward compatibility: if .worktrees/<taskId> already exists, keep using it unless --in-place was explicitly requested.
  const useInPlace = Boolean(
    opts.inPlace ||
      (!opts.createWorktree && !nestedExists && (existingTaskState?.inPlace || isLinkedWorktree))
  );

  const resolvedBaseRef = opts.base || existingTaskState?.baseRef || 'HEAD';
  const baseShaRes = await runGit(['rev-parse', resolvedBaseRef], repoRoot);
  if (!baseShaRes.ok) {
    throw new Error(
      `Unable to resolve base git ref "${resolvedBaseRef}" (repository must have at least one commit): ${baseShaRes.stderr}`
    );
  }
  const baseSha = existingTaskState?.baseSha || baseShaRes.stdout;

  if (useInPlace) {
    const currentBranchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
    return {
      worktreePath: repoRoot,
      branch: currentBranchRes.ok ? currentBranchRes.stdout : 'HEAD',
      baseRef: resolvedBaseRef,
      baseSha,
      created: false,
      inPlace: true,
      autoInPlaceReason: !opts.inPlace && isLinkedWorktree ? 'linked_git_worktree_detected' : null,
    };
  }

  const branch = `codex/${taskId}`;
  fs.mkdirSync(worktreesDir, { recursive: true });

  if (nestedExists) {
    const check = await runGit(['rev-parse', '--is-inside-work-tree'], nestedWorktreePath);
    if (!check.ok) {
      throw new Error(`Path exists but is not a valid git worktree: ${nestedWorktreePath}`);
    }
    return {
      worktreePath: nestedWorktreePath,
      branch,
      baseRef: resolvedBaseRef,
      baseSha,
      created: false,
      inPlace: false,
      autoInPlaceReason: null,
    };
  }

  const branchCheck = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot);
  const addArgs = branchCheck.ok
    ? ['worktree', 'add', nestedWorktreePath, branch]
    : ['worktree', 'add', '-b', branch, nestedWorktreePath, baseShaRes.stdout];

  const addRes = await runGit(addArgs, repoRoot);
  if (!addRes.ok) {
    throw new Error(`Failed to create worktree at ${nestedWorktreePath}: ${addRes.stderr}`);
  }

  return {
    worktreePath: nestedWorktreePath,
    branch,
    baseRef: resolvedBaseRef,
    baseSha: baseShaRes.stdout,
    created: true,
    inPlace: false,
    autoInPlaceReason: null,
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
  const gitCtx = await resolveGitContext(cwd);
  ensureLocalGitExcludes(gitCtx.gitCommonDir);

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

  const agPaths = getAgPaths(gitCtx.repoRoot, taskId);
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
    execDir: gitCtx.repoRoot,
    prompt: wrappedPrompt,
    timeoutSec,
    logPath: agPaths.logPath,
    tmpDir: agPaths.tmpDir,
    verbose: Boolean(opts.verbose),
  });

  const ok = execRes.code === 0 && !execRes.timedOut;
  const maxChars = opts.verbose ? MAX_FINAL_MSG_CHARS_VERBOSE : MAX_FINAL_MSG_CHARS;
  emitOutput(
    {
      ok,
      command: 'advise',
      taskId,
      profile,
      profileSource: execRes.profileSource,
      reasoningEffort: execRes.reasoningEffort,
      sandbox: 'read-only',
      cwd: gitCtx.repoRoot,
      exitCode: execRes.code,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      logPath: agPaths.logPath,
      advice: truncateText(execRes.finalMessage, maxChars),
    },
    {
      tailLines: execRes.tailLines,
      includeTail: !ok,
      verbose: Boolean(opts.verbose),
    }
  );

  process.exitCode = ok ? 0 : 1;
}

async function handleWork(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const gitCtx = await resolveGitContext(cwd);
  ensureLocalGitExcludes(gitCtx.gitCommonDir);

  const taskId = validateTaskId(opts.taskId);
  const timeoutSec = parseTimeoutSec(opts.timeout);
  const profile = opts.profile || 'sol';
  const reasoningEffort = parseReasoningEffort(opts.effort, 'work');
  const prompt = await resolveTextInput(opts.prompt, opts.promptFile, cwd, true);
  if (!prompt) {
    throw new Error('work requires --prompt, --prompt-file, or stdin input.');
  }

  const agPaths = getAgPaths(gitCtx.repoRoot, taskId);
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

  const wt = await resolveWorkTarget(gitCtx, taskId, opts, taskState);
  taskState.status = 'working';
  taskState.inPlace = wt.inPlace;
  taskState.baseRef = wt.baseRef;
  taskState.baseSha = wt.baseSha;
  taskState.branch = wt.branch;
  taskState.worktreePath = wt.worktreePath;
  saveState(agPaths.statePath, state);

  const priorIssuesBlock =
    taskState.lastVerdict === 'FAIL' && Array.isArray(taskState.lastIssues) && taskState.lastIssues.length > 0
      ? `\n\n--- PREVIOUS VERIFICATION ISSUES TO FIX ---\n${JSON.stringify(taskState.lastIssues, null, 2)}`
      : '';

  const postCmdNote = opts.postCmd
    ? '\nNote: The host runner will execute the build/test command immediately after you finish. Do NOT hang running network- or cache-blocked host builds inside the sandbox.'
    : '';

  const wrappedPrompt = [
    wt.inPlace
      ? 'You are acting as the Worker (Sol) inside an already-isolated workspace.'
      : 'You are acting as the isolated Worker (Sol) inside a dedicated Git worktree.',
    'Follow the project-local AGENTS.md / GEMINI.md rules (build, test, style, forbidden files) with highest priority.',
    'Implement the requested changes cleanly inside this workspace, run fast local checks if available, and report concisely what you changed and any test outcomes.',
    'Do NOT modify files outside this workspace and do NOT edit project AGENTS.md or global ~/.gemini/GEMINI.md.' + postCmdNote,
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
    verbose: Boolean(opts.verbose),
  });

  const codexOk = execRes.code === 0 && !execRes.timedOut;
  let postCmdRes = null;
  if (codexOk && opts.postCmd) {
    postCmdRes = await runPostCommand(opts, wt.worktreePath, agPaths.logPath, taskId);
    taskState.lastPostCmd = postCmdRes;
  }

  const diffInfo = await collectWorktreeDiffSummary(wt.worktreePath, wt.baseSha);
  const ok = codexOk && (!postCmdRes || postCmdRes.ok);

  pushHistory(taskState, {
    command: 'work',
    profile,
    reasoningEffort: execRes.reasoningEffort,
    inPlace: wt.inPlace,
    exitCode: execRes.code,
    timedOut: execRes.timedOut,
    postCmdOk: postCmdRes ? postCmdRes.ok : null,
    durationMs: execRes.durationMs,
  });
  saveState(agPaths.statePath, state);

  const maxChars = opts.verbose ? MAX_FINAL_MSG_CHARS_VERBOSE : MAX_FINAL_MSG_CHARS;
  const output = {
    ok,
    command: 'work',
    taskId,
    profile,
    profileSource: execRes.profileSource,
    reasoningEffort: execRes.reasoningEffort,
    sandbox: 'workspace-write',
    inPlace: wt.inPlace,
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
    escalationCount: taskState.escalationCount,
    escalateRecommended: taskState.escalateRecommended,
    statePath: agPaths.statePath,
    logPath: agPaths.logPath,
    summary: truncateText(execRes.finalMessage, maxChars),
  };

  if (wt.autoInPlaceReason) {
    output.autoInPlaceReason = wt.autoInPlaceReason;
  }
  if (postCmdRes) {
    output.postCmd = postCmdRes;
  }
  if (execRes.timedOut) {
    output.resumeHint =
      'Codex timed out, but partial edits above remain in the workspace. Resume with a narrower follow-up prompt covering only the unfinished items.';
  }

  emitOutput(output, {
    tailLines: execRes.tailLines,
    includeTail: !codexOk,
    verbose: Boolean(opts.verbose),
  });

  process.exitCode = ok ? 0 : 1;
}

async function handleVerify(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const gitCtx = await resolveGitContext(cwd);
  ensureLocalGitExcludes(gitCtx.gitCommonDir);

  const taskId = validateTaskId(opts.taskId);
  const timeoutSec = parseTimeoutSec(opts.timeout);
  const profile = opts.profile || 'astra';
  const reasoningEffort = parseReasoningEffort(opts.effort, 'verify');
  const requestedScope = parseVerifyScope(opts.scope);
  const maxEscalations = parseMaxEscalations(opts.maxEscalations);

  const agPaths = getAgPaths(gitCtx.repoRoot, taskId);
  ensureDirs(agPaths);

  const state = loadState(agPaths.statePath);
  const taskState = getOrCreateTaskState(state, taskId);

  const targetDir = opts.worktree
    ? path.resolve(cwd, opts.worktree)
    : taskState.worktreePath && fs.existsSync(taskState.worktreePath)
      ? taskState.worktreePath
      : fs.existsSync(agPaths.worktreePath)
        ? agPaths.worktreePath
        : gitCtx.repoRoot;

  if (!fs.existsSync(targetDir)) {
    throw new Error(`Target worktree/directory does not exist: ${targetDir}`);
  }

  const criteria =
    (await resolveTextInput(opts.criteria, opts.criteriaFile, cwd, false)) ||
    (await resolveTextInput(opts.prompt, opts.promptFile, cwd, true));

  const baseSha = opts.base || taskState.baseSha || 'HEAD';
  const diffInfo = await collectWorktreeDiffSummary(targetDir, baseSha);

  const hasPriorFail =
    taskState.lastVerdict === 'FAIL' && Array.isArray(taskState.lastIssues) && taskState.lastIssues.length > 0;
  const effectiveScope =
    requestedScope === 'auto' ? (hasPriorFail ? 'reverify' : 'full') : requestedScope;

  const schemaPath = path.join(agPaths.schemasDir, 'verify-output.schema.json');
  fs.writeFileSync(schemaPath, `${JSON.stringify(VERIFY_OUTPUT_SCHEMA, null, 2)}\n`, 'utf8');

  const postCmdBlock = taskState.lastPostCmd
    ? [
        '',
        '--- LATEST HOST POST-CMD BUILD/TEST RESULT ---',
        JSON.stringify(taskState.lastPostCmd, null, 2),
      ].join('\n')
    : '';

  const scopeInstructions =
    effectiveScope === 'reverify'
      ? [
          'AUDIT MODE: RE-VERIFICATION (follow-up round after prior FAIL).',
          'Prevent moving goalposts: focus strictly on (1) verifying every prior blocker/major issue listed below is resolved, (2) checking whether the latest edits introduced any concrete, reproducible regression, and (3) verifying test results.',
          'Do NOT return verdict="FAIL" for brand-new speculative/theoretical edge cases or stylistic nitpicks outside the prior issues and acceptance criteria; report non-blocking observations as severity="minor" with verdict="PASS".',
          '',
          '--- PRIOR VERIFICATION ISSUES TO RE-VERIFY ---',
          JSON.stringify(taskState.lastIssues || [], null, 2),
        ]
      : [
          'AUDIT MODE: FULL AUDIT (first-pass review).',
          'Check: (1) diff quality & scope, (2) real edge cases & error handling, (3) numerical/logical consistency, (4) test coverage & actual test results, and (5) compliance with project AGENTS.md / GEMINI.md rules.',
          'Set verdict="FAIL" only for real blocker/major defects that violate acceptance criteria, break correctness, or fail tests; put stylistic or theoretical polish in severity="minor" without failing.',
        ];

  const wrappedPrompt = [
    'You are acting as the independent READ-ONLY Verifier (Astra).',
    'Audit the implementation in this working directory strictly and objectively.',
    'Do NOT modify any files. Return ONLY JSON matching the provided output schema.',
    ...scopeInstructions,
    '',
    '--- ACCEPTANCE CRITERIA / CONTEXT ---',
    criteria || '(No explicit criteria supplied; verify correctness, edge cases, tests, and code quality based on the diff and repository.)',
    postCmdBlock,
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
    verbose: Boolean(opts.verbose),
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
  taskState.verifyCount = (taskState.verifyCount || 0) + 1;
  if (passed) {
    taskState.status = 'verified_pass';
    taskState.consecutiveFailures = 0;
    taskState.escalationCount = 0;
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

  const escalationCapReached = !passed && (taskState.escalationCount || 0) >= maxEscalations;

  pushHistory(taskState, {
    command: 'verify',
    profile,
    reasoningEffort: execRes.reasoningEffort,
    verifyScope: effectiveScope,
    verdict: verification.verdict,
    consecutiveFailures: taskState.consecutiveFailures,
    escalationCount: taskState.escalationCount,
    escalateRecommended: taskState.escalateRecommended,
    escalationCapReached,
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
      verifyScope: effectiveScope,
      sandbox: 'read-only',
      worktreePath: targetDir,
      verdict: verification.verdict,
      consecutiveFailures: taskState.consecutiveFailures,
      totalFailures: taskState.totalFailures,
      escalationCount: taskState.escalationCount,
      maxEscalations,
      escalateRecommended: taskState.escalateRecommended,
      escalationCapReached,
      exitCode: execRes.code,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      statePath: agPaths.statePath,
      logPath: agPaths.logPath,
      verification,
    },
    {
      tailLines: execRes.tailLines,
      includeTail: !execSucceeded || !parsed.ok,
      verbose: Boolean(opts.verbose),
    }
  );

  process.exitCode = passed ? 0 : execSucceeded ? 2 : 1;
}

async function handleEscalate(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const gitCtx = await resolveGitContext(cwd);
  ensureLocalGitExcludes(gitCtx.gitCommonDir);

  const taskId = validateTaskId(opts.taskId);
  const timeoutSec = parseTimeoutSec(opts.timeout);
  const profile = opts.profile || 'astra';
  const reasoningEffort = parseReasoningEffort(opts.effort, 'escalate');
  const maxEscalations = parseMaxEscalations(opts.maxEscalations);
  const mode = (opts.mode || 'fix').toLowerCase();
  if (mode !== 'fix' && mode !== 'analyze') {
    throw new Error(`Invalid --mode "${opts.mode}". Expected "fix" or "analyze".`);
  }

  const agPaths = getAgPaths(gitCtx.repoRoot, taskId);
  ensureDirs(agPaths);
  const state = loadState(agPaths.statePath);
  const taskState = getOrCreateTaskState(state, taskId);

  if (mode === 'fix' && (taskState.escalationCount || 0) >= maxEscalations && !opts.force) {
    emitOutput({
      ok: false,
      command: 'escalate',
      mode,
      taskId,
      blockedByEscalationCap: true,
      escalationCapReached: true,
      escalationCount: taskState.escalationCount,
      maxEscalations,
      consecutiveFailures: taskState.consecutiveFailures,
      lastIssues: taskState.lastIssues || [],
      message: `Task "${taskId}" reached the escalation cap (${taskState.escalationCount}/${maxEscalations}). Stop looping and escalate to the Coordinator or User (or run --mode analyze / pass --force to override).`,
      statePath: agPaths.statePath,
      logPath: agPaths.logPath,
    });
    process.exitCode = 2;
    return;
  }

  const extraPrompt = await resolveTextInput(opts.prompt, opts.promptFile, cwd, true);
  let execDir;
  let sandbox;
  let inPlace = Boolean(taskState.inPlace);

  if (mode === 'fix') {
    const wt = await resolveWorkTarget(gitCtx, taskId, opts, taskState);
    execDir = wt.worktreePath;
    sandbox = 'workspace-write';
    inPlace = wt.inPlace;
    taskState.inPlace = wt.inPlace;
    taskState.baseRef = wt.baseRef;
    taskState.baseSha = wt.baseSha;
    taskState.branch = wt.branch;
    taskState.worktreePath = wt.worktreePath;
  } else {
    execDir =
      taskState.worktreePath && fs.existsSync(taskState.worktreePath)
        ? taskState.worktreePath
        : fs.existsSync(agPaths.worktreePath)
          ? agPaths.worktreePath
          : gitCtx.repoRoot;
    sandbox = 'read-only';
  }

  const diffInfo = await collectWorktreeDiffSummary(execDir, taskState.baseSha || 'HEAD');
  const postCmdNote =
    mode === 'fix' && opts.postCmd
      ? '\nNote: The host runner will execute the build/test command immediately after you finish. Do NOT hang running network- or cache-blocked host builds inside the sandbox.'
      : '';

  const wrappedPrompt = [
    mode === 'fix'
      ? 'You are acting as the ESCALATION ENGINEER (Astra, workspace-write) after repeated worker verification failures.'
      : 'You are acting as the ESCALATION ANALYST (Astra, read-only) for cross root-cause analysis with the Orchestrator (Neon).',
    'Respect project-local AGENTS.md / GEMINI.md rules with highest priority.',
    mode === 'fix'
      ? 'Diagnose the true root cause, apply a minimal, clean, complete fix strictly targeting the recorded issues without unnecessary refactors, and report the root cause and exact changes.' + postCmdNote
      : 'Do NOT modify files. Perform a deep root-cause diagnosis explaining why previous attempts failed, exact file/line evidence, competing hypotheses, and a concrete minimal remediation plan.',
    '',
    `--- FAILURE HISTORY (consecutiveFailures=${taskState.consecutiveFailures}, totalFailures=${taskState.totalFailures}, escalationCount=${taskState.escalationCount}/${maxEscalations}) ---`,
    `Last Verdict: ${taskState.lastVerdict || 'unknown'}`,
    `Last Summary: ${taskState.lastSummary || '(none)'}`,
    `Last Issues:\n${JSON.stringify(taskState.lastIssues || [], null, 2)}`,
    '',
    '--- ORCHESTRATOR ESCALATION CONTEXT ---',
    extraPrompt || '(No additional notes provided; focus strictly on resolving the recorded verification issues.)',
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
    verbose: Boolean(opts.verbose),
  });

  const codexOk = execRes.code === 0 && !execRes.timedOut;
  let postCmdRes = null;
  if (mode === 'fix' && codexOk && opts.postCmd) {
    postCmdRes = await runPostCommand(opts, execDir, agPaths.logPath, taskId);
    taskState.lastPostCmd = postCmdRes;
  }

  const afterDiff = mode === 'fix' ? await collectWorktreeDiffSummary(execDir, taskState.baseSha || 'HEAD') : diffInfo;
  const ok = codexOk && (!postCmdRes || postCmdRes.ok);

  if (mode === 'fix') {
    taskState.escalationCount = (taskState.escalationCount || 0) + 1;
  }
  taskState.status = mode === 'fix' ? 'escalated_fixed' : 'escalated_analyzed';
  pushHistory(taskState, {
    command: 'escalate',
    mode,
    profile,
    reasoningEffort: execRes.reasoningEffort,
    inPlace,
    escalationCount: taskState.escalationCount,
    sandbox,
    exitCode: execRes.code,
    timedOut: execRes.timedOut,
    postCmdOk: postCmdRes ? postCmdRes.ok : null,
    durationMs: execRes.durationMs,
  });
  saveState(agPaths.statePath, state);

  const maxChars = opts.verbose ? MAX_FINAL_MSG_CHARS_VERBOSE : MAX_FINAL_MSG_CHARS;
  const output = {
    ok,
    command: 'escalate',
    mode,
    taskId,
    profile,
    profileSource: execRes.profileSource,
    reasoningEffort: execRes.reasoningEffort,
    sandbox,
    inPlace,
    worktreePath: execDir,
    consecutiveFailures: taskState.consecutiveFailures,
    escalationCount: taskState.escalationCount,
    maxEscalations,
    escalationCapReached: taskState.escalationCount >= maxEscalations,
    escalateRecommended: taskState.escalateRecommended,
    exitCode: execRes.code,
    timedOut: execRes.timedOut,
    durationMs: execRes.durationMs,
    gitStatus: afterDiff.status,
    diffStat: afterDiff.diffStat,
    statePath: agPaths.statePath,
    logPath: agPaths.logPath,
    summary: truncateText(execRes.finalMessage, maxChars),
  };

  if (postCmdRes) {
    output.postCmd = postCmdRes;
  }
  if (execRes.timedOut) {
    output.resumeHint =
      'Escalation timed out, but partial edits above remain in the workspace. Inspect diffStat before deciding whether to run a focused follow-up or report to the Coordinator.';
  }

  emitOutput(output, {
    tailLines: execRes.tailLines,
    includeTail: !codexOk,
    verbose: Boolean(opts.verbose),
  });

  process.exitCode = ok ? 0 : 1;
}

async function handleCleanup(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const { repoRoot } = await resolveGitContext(cwd);
  const taskId = validateTaskId(opts.taskId);

  const agPaths = getAgPaths(repoRoot, taskId);
  const worktreePath = agPaths.worktreePath;
  const branch = `codex/${taskId}`;

  const existingState = fs.existsSync(agPaths.statePath) ? loadState(agPaths.statePath) : null;
  const existingTask = existingState?.tasks?.[taskId] || null;
  const wasInPlace = Boolean(existingTask?.inPlace && !fs.existsSync(worktreePath));

  let worktreeRemoved = false;
  let branchDeleted = false;
  const notes = [];

  if (wasInPlace) {
    notes.push('Task ran in-place inside an existing workspace/worktree; skipped worktree and branch deletion.');
  } else {
    if (fs.existsSync(worktreePath)) {
      const rmArgs = opts.force
        ? ['worktree', 'remove', '--force', worktreePath]
        : ['worktree', 'remove', worktreePath];
      const rmRes = await runGit(rmArgs, repoRoot);
      if (!rmRes.ok && !opts.force) {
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
  }

  if (existingState && existingState.tasks[taskId]) {
    if (opts.purgeState) {
      delete existingState.tasks[taskId];
    } else {
      existingState.tasks[taskId].status = 'cleaned';
      existingState.tasks[taskId].cleanedAt = new Date().toISOString();
      pushHistory(existingState.tasks[taskId], {
        command: 'cleanup',
        inPlace: wasInPlace,
        worktreeRemoved,
        branchDeleted,
      });
    }
    saveState(agPaths.statePath, existingState);
  }

  emitOutput({
    ok: true,
    command: 'cleanup',
    taskId,
    inPlace: wasInPlace,
    worktreePath: wasInPlace ? repoRoot : worktreePath,
    worktreeRemoved,
    branch: wasInPlace ? existingTask?.branch || 'HEAD' : branch,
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
