import fs from 'node:fs';
import path from 'node:path';
import {
  lintRepo,
  normalizeNewlines,
  readTextNormalized,
  runGit,
  toPosixPath,
  writeTextNormalized,
  type LintResult,
} from '@story-harness/repo';
import type { OpenAIToolDefinition, ToolCall } from './client.ts';

export const BASH_TOOL: OpenAIToolDefinition = {
  type: 'function',
  function: {
    name: 'bash',
    description:
      'Execute a bash command inside the story archive repository (Git Bash on Windows). Output limit scales with available context headroom; markdown/YAML/JSON changes are automatically checked by lintRepo.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Bash command to execute in the repository working directory',
        },
        timeout_s: {
          type: 'integer',
          description: 'Optional command timeout in seconds (1-300, default 30).',
        },
        timeout_sec: {
          type: 'integer',
          description: 'Alias for timeout_s.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
};

export const STR_REPLACE_TOOL: OpenAIToolDefinition = {
  type: 'function',
  function: {
    name: 'str_replace',
    description:
      'Replace an exact unique string inside a repository file (relative path only, LF line endings normalized). Automatically runs lintRepo after editing.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path inside the repository (no ../ traversal or absolute paths)',
        },
        old_string: {
          type: 'string',
          description: 'Exact substring to replace (must match exactly once)',
        },
        new_string: {
          type: 'string',
          description: 'Replacement string',
        },
      },
      required: ['path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
  },
};

export const SLOT2_TOOLS: OpenAIToolDefinition[] = [BASH_TOOL, STR_REPLACE_TOOL];

export function getToolsForProfile(
  allowed: ReadonlyArray<'bash' | 'str_replace'> = ['bash', 'str_replace']
): OpenAIToolDefinition[] {
  const result: OpenAIToolDefinition[] = [];
  if (allowed.includes('bash')) result.push(BASH_TOOL);
  if (allowed.includes('str_replace')) result.push(STR_REPLACE_TOOL);
  return result.length > 0 ? result : [BASH_TOOL];
}

export interface BashExecOptions {
  timeoutMs?: number;
  timeoutSec?: number;
  defaultTimeoutS?: number;
  maxTimeoutS?: number;
  signal?: AbortSignal;
  maxOutputChars?: number;
  maxOutputLines?: number;
  remainingCtxTokens?: number;
  allowGitWrite?: boolean;
  /** @deprecated Use maxOutputChars. */
  maxChars?: number;
  /** @deprecated Use maxOutputLines. */
  maxLines?: number;
}

export interface BashExecResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  output: string;
  lint?: LintResult;
}

export function resolveBashTimeoutMs(
  timeoutSec?: number,
  callerTimeoutMs?: number,
  defaultTimeoutS = 30,
  maxTimeoutS = 300
): number {
  const safeMax = Math.max(1, Math.floor(maxTimeoutS));
  const safeDefault = Math.min(safeMax, Math.max(1, Math.floor(defaultTimeoutS)));
  if (timeoutSec === undefined) return callerTimeoutMs ?? safeDefault * 1000;
  const safeSeconds = Number.isFinite(timeoutSec)
    ? Math.min(safeMax, Math.max(1, Math.floor(timeoutSec)))
    : safeDefault;
  return safeSeconds * 1000;
}

export function computeDynamicOutputLimits(remainingCtxTokens?: number): {
  maxChars: number;
  maxLines: number;
} {
  if (remainingCtxTokens === undefined || !Number.isFinite(remainingCtxTokens)) {
    return { maxChars: 2500, maxLines: 80 };
  }
  // Allocate up to 25% of remaining free context headroom, capped so one stray `cat` cannot blow VRAM.
  const tokenBudget = Math.min(16_000, Math.max(625, Math.floor(remainingCtxTokens * 0.25)));
  const maxChars = tokenBudget * 4;
  const maxLines = Math.max(80, Math.min(2000, Math.floor(maxChars / 40)));
  return { maxChars, maxLines };
}

const SECRET_ENV_RE = /(api_key|token|secret|^ssh_)/i;

export function stripSecretEnv(
  source: Record<string, string | undefined>
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === 'LLAMA_API_KEY' || SECRET_ENV_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

function attemptsDirectGitWrite(command: string): boolean {
  // Slot 2 may inspect Git history, but commits and tags are reserved for commitUnit().
  // Tokenize simple command segments so `git show commit` remains a read while
  // `git -C <repo> commit` and `command git tag` are blocked.
  const segments = command.split(/&&|\|\||[;|\n]/g);
  const optionsWithValue = new Set([
    '-C',
    '-c',
    '--git-dir',
    '--work-tree',
    '--namespace',
    '--exec-path',
    '--super-prefix',
    '--config-env',
  ]);
  for (const segment of segments) {
    const tokens = segment.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s()]+/g) ?? [];
    let commandIndex = 0;
    while (['command', 'env'].includes(tokens[commandIndex]?.toLowerCase() ?? '')) {
      commandIndex++;
    }
    while (tokens[commandIndex]?.includes('=') && !tokens[commandIndex]?.startsWith('-')) {
      commandIndex++;
    }
    const executable = (tokens[commandIndex] ?? '').replace(/^['"]|['"]$/g, '').toLowerCase();
    if (executable !== 'git' && executable !== 'git.exe' && !executable.endsWith('/git.exe')) {
      continue;
    }

    let subcommandIndex = commandIndex + 1;
    while (subcommandIndex < tokens.length) {
      const token = (tokens[subcommandIndex] ?? '').replace(/^['"]|['"]$/g, '');
      if (!token.startsWith('-')) break;
      const option = token.split('=', 1)[0]!;
      subcommandIndex += optionsWithValue.has(option) && !token.includes('=') ? 2 : 1;
    }
    const subcommand = (tokens[subcommandIndex] ?? '').replace(/^['"]|['"]$/g, '').toLowerCase();
    if (subcommand === 'commit' || subcommand === 'tag') return true;
  }
  return false;
}

let cachedRgDir: string | null | undefined;

function findWindowsRgDir(): string | null {
  if (cachedRgDir !== undefined) return cachedRgDir;

  const envRg = process.env.RG_PATH;
  if (envRg && fs.existsSync(envRg)) {
    cachedRgDir = path.dirname(envRg);
    return cachedRgDir;
  }

  // Check if rg.exe is already on PATH
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, 'rg.exe'))) {
      cachedRgDir = dir;
      return cachedRgDir;
    }
  }

  // Fallback: check VS Code bundled ripgrep on Windows if present
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const vscodeRoot = path.join(localAppData, 'Programs', 'Microsoft VS Code');
    if (fs.existsSync(vscodeRoot)) {
      try {
        for (const entry of fs.readdirSync(vscodeRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const candidate1 = path.join(
            vscodeRoot,
            entry.name,
            'resources',
            'app',
            'node_modules.asar.unpacked',
            '@vscode',
            'ripgrep-universal',
            'bin',
            'win32-x64'
          );
          if (fs.existsSync(path.join(candidate1, 'rg.exe'))) {
            cachedRgDir = candidate1;
            return cachedRgDir;
          }
          const candidate2 = path.join(
            vscodeRoot,
            entry.name,
            'resources',
            'app',
            'extensions',
            'copilot',
            'node_modules',
            '@github',
            'copilot',
            'sdk',
            'ripgrep',
            'bin',
            'win32-x64'
          );
          if (fs.existsSync(path.join(candidate2, 'rg.exe'))) {
            cachedRgDir = candidate2;
            return cachedRgDir;
          }
        }
      } catch {
        // ignore search errors
      }
    }
  }

  cachedRgDir = null;
  return null;
}

export function resolveBashPath(): string {
  const envBash = process.env.BASH_PATH;
  if (envBash && fs.existsSync(envBash)) {
    return envBash;
  }
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return 'bash';
}

function buildSandboxEnv(bashPath: string): Record<string, string | undefined> {
  const env = stripSecretEnv({ ...process.env });
  if (process.platform === 'win32') {
    const extraDirs: string[] = [];
    if (path.isAbsolute(bashPath)) {
      const gitRoot = path.resolve(path.dirname(bashPath), '..');
      for (const sub of ['usr\\bin', 'mingw64\\bin', 'ucrt64\\bin', 'cmd']) {
        const d = path.join(gitRoot, sub);
        if (fs.existsSync(d)) extraDirs.push(d);
      }
    }
    const rgDir = findWindowsRgDir();
    if (rgDir) extraDirs.push(rgDir);

    const existingPath = env.PATH ?? env.Path ?? '';
    const merged = [...extraDirs, existingPath].filter((x) => x.length > 0).join(path.delimiter);
    env.PATH = merged;
    env.Path = merged;
    env.MSYS_NO_PATHCONV = '1';
  }
  return env;
}

function killProcessTree(pid: number): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    Bun.spawnSync({
      cmd: ['taskkill', '/PID', String(pid), '/T', '/F'],
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore if already dead
      }
    }
  }
}

async function readStreamSafe(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } catch {
    // stream canceled or closed on process kill
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return out;
}

export function truncateToolOutput(
  rawText: string,
  maxChars = 2500,
  maxLines = 80
): string {
  const normalized = normalizeNewlines(rawText);
  if (normalized.length === 0) return '';

  const lines = normalized.split('\n');
  const approxTok = Math.max(1, Math.ceil(normalized.length / 4));
  const stats = `[output: ${lines.length} lines / ~${approxTok} tok]`;
  if (lines.length <= maxLines && normalized.length <= maxChars) {
    return `${normalized}\n${stats}`;
  }

  const kept: string[] = [];
  let charCount = 0;

  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const line = lines[i]!;
    const sepLen = kept.length > 0 ? 1 : 0;
    if (charCount + sepLen + line.length > maxChars) {
      if (kept.length === 0) {
        kept.push(line.slice(0, maxChars));
        charCount = kept[0]!.length;
      }
      break;
    }
    kept.push(line);
    charCount += sepLen + line.length;
  }

  const omittedLines = Math.max(0, lines.length - kept.length);
  const keptText = kept.join('\n');
  const omittedChars = Math.max(0, normalized.length - keptText.length);
  // Counts cover everything the command printed, which may span several files.
  return `${keptText}\n[combined command output: ${lines.length} lines / ~${approxTok} tok]\n[TRUNCATED: ${omittedLines} more lines (${omittedChars} chars) omitted — read one file at a time; use sed -n / rg to slice]`;
}

export function formatLintSuffix(lint: LintResult): string {
  const formatIssue = (e: LintResult['errors'][number]) => {
    const loc = e.file ? `${e.file}${e.line ? `:${e.line}` : ''}: ` : '';
    return `- [${e.code}] ${loc}${e.message}`;
  };
  if (lint.ok && lint.warnings.length === 0) {
    return '[LINT OK]';
  }
  const sections: string[] = [];
  if (lint.warnings.length > 0) {
    sections.push(`[LINT WARN:\n${lint.warnings.map(formatIssue).join('\n')}\n]`);
  }
  if (!lint.ok) {
    sections.push(`[LINT ERR:\n${lint.errors.map(formatIssue).join('\n')}\n]`);
  }
  return sections.join('\n');
}

function hasChangedArchiveFiles(repoDir: string): boolean {
  const res = runGit(repoDir, ['status', '--porcelain', '-uall']);
  if (res.exitCode !== 0) return false;
  for (const line of res.stdout.split('\n')) {
    if (line.length < 4) continue;
    let filePart = line.slice(3).trim();
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    const renameIdx = filePart.indexOf(' -> ');
    if (renameIdx >= 0) filePart = filePart.slice(renameIdx + 4);
    if (/\.(md|yaml|yml|json)$/i.test(filePart)) {
      return true;
    }
  }
  return false;
}

/**
 * Executes a shell command inside repoDir using Git Bash (on Windows),
 * enforcing timeout/abort tree termination, output truncation, and post-command lintRepo.
 */
export async function executeBashTool(
  repoDir: string,
  command: string,
  options: BashExecOptions = {}
): Promise<BashExecResult> {
  const timeoutMs = resolveBashTimeoutMs(
    options.timeoutSec,
    options.timeoutMs,
    options.defaultTimeoutS,
    options.maxTimeoutS
  );
  const dynamicLimits = computeDynamicOutputLimits(options.remainingCtxTokens);
  const maxChars = options.maxOutputChars ?? options.maxChars ?? dynamicLimits.maxChars;
  const maxLines = options.maxOutputLines ?? options.maxLines ?? dynamicLimits.maxLines;
  const bashPath = resolveBashPath();

  if (!options.allowGitWrite && attemptsDirectGitWrite(command)) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      aborted: false,
      output: 'Error: Slot 2 may not run git commit or git tag; commitUnit() is the deterministic commit path.',
    };
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      aborted: true,
      output: '[ABORTED before command start]',
    };
  }

  const proc = Bun.spawn({
    cmd: [bashPath, '-c', command],
    cwd: repoDir,
    env: buildSandboxEnv(bashPath),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let timedOut = false;
  let aborted = false;

  const stdoutPromise = readStreamSafe(proc.stdout);
  const stderrPromise = readStreamSafe(proc.stderr);

  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(proc.pid);
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);

  const onAbort = () => {
    aborted = true;
    killProcessTree(proc.pid);
    try {
      proc.kill();
    } catch {
      // ignore
    }
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  let exitCode: number | null = null;
  try {
    exitCode = await proc.exited;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }

  // Ensure streams finish or don't hang after tree kill
  const [stdoutRaw, stderrRaw] = await Promise.race([
    Promise.all([stdoutPromise, stderrPromise]),
    new Promise<[string, string]>((resolve) =>
      setTimeout(() => resolve(['', '']), 500)
    ),
  ]);

  const combinedParts: string[] = [];
  if (stdoutRaw.trim().length > 0) combinedParts.push(stdoutRaw.trimEnd());
  if (stderrRaw.trim().length > 0) combinedParts.push(stderrRaw.trimEnd());
  const combined = combinedParts.join('\n');

  const truncated = truncateToolOutput(combined, maxChars, maxLines);
  const outSections: string[] = [];
  if (truncated.length > 0) outSections.push(truncated);

  if (timedOut) {
    outSections.push(`[TIMEOUT after ${timeoutMs}ms]`);
  } else if (aborted) {
    outSections.push('[ABORTED]');
  } else if (exitCode !== 0) {
    outSections.push(`[EXIT ${exitCode}]`);
  }

  let lint: LintResult | undefined;
  if (!timedOut && !aborted && hasChangedArchiveFiles(repoDir)) {
    lint = lintRepo(repoDir);
    outSections.push(formatLintSuffix(lint));
  }

  return {
    ok: !timedOut && !aborted && exitCode === 0 && (lint ? lint.ok : true),
    exitCode,
    timedOut,
    aborted,
    output: outSections.join('\n'),
    lint,
  };
}

export interface StrReplaceResult {
  ok: boolean;
  output: string;
  lint?: LintResult;
}

/**
 * Replaces an exact unique substring in a relative repository file,
 * normalizing CRLF -> LF and immediately running lintRepo.
 */
export function executeStrReplaceTool(
  repoDir: string,
  relPath: string,
  oldString: string,
  newString: string
): StrReplaceResult {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, output: 'Error: path must be a non-empty relative path.' };
  }

  if (
    path.isAbsolute(relPath) ||
    /^[a-zA-Z]:/.test(relPath) ||
    relPath.startsWith('\\\\') ||
    relPath.startsWith('/')
  ) {
    return {
      ok: false,
      output: `Error: path "${relPath}" must be relative to the repository root (absolute paths are forbidden).`,
    };
  }

  const repoRoot = path.resolve(repoDir);
  const targetPath = path.resolve(repoRoot, relPath);
  if (!targetPath.startsWith(repoRoot + path.sep)) {
    return {
      ok: false,
      output: `Error: path "${relPath}" escapes the repository root.`,
    };
  }

  const posixRel = toPosixPath(path.relative(repoRoot, targetPath));
  if (posixRel === '.git' || posixRel.startsWith('.git/')) {
    return {
      ok: false,
      output: `Error: direct edits inside .git/ are forbidden.`,
    };
  }

  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
    return {
      ok: false,
      output: `Error: file "${posixRel}" does not exist.`,
    };
  }

  const oldNorm = normalizeNewlines(oldString);
  const newNorm = normalizeNewlines(newString);

  if (oldNorm.length === 0) {
    return {
      ok: false,
      output: 'Error: old_string must be non-empty.',
    };
  }

  const content = readTextNormalized(targetPath);

  // Count exact matches
  let matchCount = 0;
  let firstMatchIdx = -1;
  let searchFrom = 0;
  while (true) {
    const idx = content.indexOf(oldNorm, searchFrom);
    if (idx === -1) break;
    if (firstMatchIdx === -1) firstMatchIdx = idx;
    matchCount++;
    searchFrom = idx + oldNorm.length;
  }

  if (matchCount === 0) {
    return {
      ok: false,
      output: `Error: old_string not found in "${posixRel}". Ensure exact text and indentation match.`,
    };
  }
  if (matchCount > 1) {
    return {
      ok: false,
      output: `Error: old_string matched ${matchCount} times in "${posixRel}". Provide more surrounding context lines to make it unique.`,
    };
  }

  const updated =
    content.slice(0, firstMatchIdx) +
    newNorm +
    content.slice(firstMatchIdx + oldNorm.length);

  writeTextNormalized(targetPath, updated);

  const lint = lintRepo(repoRoot);
  const output = `Replaced 1 occurrence in ${posixRel}.\n${formatLintSuffix(lint)}`;
  return {
    ok: lint.ok,
    output,
    lint,
  };
}

/**
 * Dispatches an OpenAI-format tool call from Slot 2 (strictly bash or str_replace).
 */
export async function executeSlot2ToolCall(
  repoDir: string,
  toolCall: ToolCall,
  options: BashExecOptions = {}
): Promise<string> {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(toolCall.function.arguments || '{}') as Record<string, unknown>;
  } catch (err) {
    return `Error: invalid JSON tool arguments for "${toolCall.function.name}": ${(err as Error).message}`;
  }

  if (toolCall.function.name === 'bash') {
    const command = args.command;
    if (typeof command !== 'string' || command.trim().length === 0) {
      return 'Error: bash tool requires a non-empty string "command" argument.';
    }
    const requestedTimeout = args.timeout_s ?? args.timeout_sec;
    const maxS = options.maxTimeoutS ?? 300;
    const timeoutSec =
      typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout)
        ? Math.min(maxS, Math.max(1, Math.floor(requestedTimeout)))
        : options.timeoutSec;
    const res = await executeBashTool(repoDir, command, { ...options, timeoutSec });
    return res.output || '[OK]';
  }

  if (toolCall.function.name === 'str_replace') {
    const targetPath = args.path;
    const oldStr = args.old_string;
    const newStr = args.new_string;
    if (
      typeof targetPath !== 'string' ||
      typeof oldStr !== 'string' ||
      typeof newStr !== 'string'
    ) {
      return 'Error: str_replace requires string arguments "path", "old_string", and "new_string".';
    }
    const res = executeStrReplaceTool(repoDir, targetPath, oldStr, newStr);
    return res.output;
  }

  return `Error: unknown tool "${toolCall.function.name}". Only "bash" and "str_replace" are permitted.`;
}
