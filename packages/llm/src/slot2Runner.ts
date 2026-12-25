import fs from 'node:fs';
import path from 'node:path';
import {
  LlamaClient,
  type ChatMessage,
  type LlamaTimings,
  type ToolCall,
} from './client.ts';
import type { SlotScheduler, TaskPriority } from './scheduler.ts';
import { executeSlot2ToolCall, getToolsForProfile } from './tools.ts';
import { formatRuntimeMeter, runtimeContextLimit, type DeskMeterEntry } from './runtimeMeter.ts';

// Kept as a compatibility export, but intentionally empty: host applications own their
// editable system prompts (apps/harness/prompts/slot2_assistant.md in this workspace).
export const DEFAULT_SLOT2_SYSTEM_PROMPT = '';

export type Slot2LimitReason = 'max_steps' | 'max_duration';
export type Slot2LimitCode = 'SLOT2_MAX_STEPS' | 'SLOT2_MAX_DURATION';

export class Slot2LimitError extends Error {
  readonly code: Slot2LimitCode;
  readonly reason: Slot2LimitReason;
  readonly stepsUsed: number;
  readonly maxSteps: number;
  readonly elapsedMs: number;
  readonly maxDurationMs: number;
  readonly recoverable = true;

  constructor(input: { reason: Slot2LimitReason; stepsUsed: number; maxSteps: number; elapsedMs: number; maxDurationMs: number }) {
    const code = input.reason === 'max_steps' ? 'SLOT2_MAX_STEPS' : 'SLOT2_MAX_DURATION';
    super(input.reason === 'max_steps'
      ? `Slot2AgentRunner exceeded maxSteps (${input.maxSteps}) without completing.`
      : `Slot2AgentRunner exceeded maxDurationMs (${input.maxDurationMs}) between steps.`);
    this.name = 'Slot2LimitError';
    this.code = code;
    this.reason = input.reason;
    this.stepsUsed = input.stepsUsed;
    this.maxSteps = input.maxSteps;
    this.elapsedMs = input.elapsedMs;
    this.maxDurationMs = input.maxDurationMs;
  }
}

export interface Slot2AgentRunnerOptions {
  client: LlamaClient;
  scheduler: SlotScheduler;
  repoDir: string;
  systemPrompt?: string;
  maxSteps?: number;
  maxDurationMs?: number;
  temperature?: number;
  priority?: TaskPriority;
  toolTimeoutMs?: number;
  defaultTimeoutS?: number;
  maxTimeoutS?: number;
  maxOutputChars?: number;
  maxOutputLines?: number;
  allowedTools?: ReadonlyArray<'bash' | 'str_replace'>;
  ctxLimit?: number;
  deskMeter?: () => { showrunner?: DeskMeterEntry; stage?: DeskMeterEntry };
  allowGitWrite?: boolean;
  revertOnFailure?: boolean;
  /** Keep tool edits when this run hits its step or duration fuse. */
  preserveChangesOnLimit?: boolean;
  reasoningBudget?: number;
  reasoningBudgetMessage?: string;
  repeatPenalty?: number;
  traceLogger?: (entry: Record<string, unknown>) => void;
  traceFile?: string;
}

export interface Slot2RunRequest {
  freshSnapshot: string;
  task: string;
  systemPrompt?: string;
  maxSteps?: number;
  maxDurationMs?: number;
  temperature?: number;
  priority?: TaskPriority;
  toolTimeoutMs?: number;
  defaultTimeoutS?: number;
  maxTimeoutS?: number;
  maxOutputChars?: number;
  maxOutputLines?: number;
  allowedTools?: ReadonlyArray<'bash' | 'str_replace'>;
  ctxLimit?: number;
  deskMeter?: () => { showrunner?: DeskMeterEntry; stage?: DeskMeterEntry };
  allowGitWrite?: boolean;
  revertOnFailure?: boolean;
  /** Keep tool edits when this run hits its step or duration fuse. */
  preserveChangesOnLimit?: boolean;
  reasoningBudget?: number;
  repeatPenalty?: number;
  traceMeta?: {
    storyId?: string;
    phase?: string;
    unitId?: string;
  };
  signal?: AbortSignal;
  onToken?: (token: string, kind: 'content' | 'reasoning_content') => void;
  onProgress?: (ev: Slot2ProgressEvent) => void;
  onToolResult?: (step: number, toolCall: ToolCall, result: string) => void;
}

export type Slot2ProgressEvent =
  | { type: 'step_start'; step: number; maxSteps: number }
  | { type: 'tool_call'; step: number; tool: string; summary: string }
  | { type: 'tool_result'; step: number; tool: string; lintStatus: 'OK' | 'ERR' | 'NONE'; changedFiles: string[]; snippet: string }
  | { type: 'step_done'; step: number; cache_n: number; prompt_n: number; predicted_n: number; latencyMs: number };

export interface Slot2RunResult {
  content: string;
  stepsUsed: number;
  cacheHits: number;
  cachedTokens: number;
  timings?: LlamaTimings;
  stepTimings: LlamaTimings[];
}

function normalizeToolArguments(argumentsText: string): string {
  try {
    const normalize = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(normalize);
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, nested]) => [key, normalize(nested)])
        );
      }
      return value;
    };
    return JSON.stringify(normalize(JSON.parse(argumentsText)));
  } catch {
    return argumentsText.trim();
  }
}

function toolCallSignature(toolCall: ToolCall): string {
  return `${toolCall.function.name}\u0000${normalizeToolArguments(toolCall.function.arguments)}`;
}

const REPEAT_CALL_ERROR =
  'ERR [REPEAT_CALL]: You already ran this exact command and saw its output above. Proceed to edit files (or create missing entities like new characters) or finish now.';

/** Archive paths a Slot 2 run owns; Slot 0 prose (units/, staged/) is never rolled back. */
function listOwnedPaths(repoDir: string): string[] {
  const found: string[] = [];
  const visit = (rel: string) => {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(path.join(repoDir, rel)); } catch { return; }
    if (!stat.isDirectory()) found.push(rel);
    else for (const name of fs.readdirSync(path.join(repoDir, rel))) visit(`${rel}/${name}`);
  };
  visit('entities');
  for (const name of fs.readdirSync(repoDir)) {
    if (name === 'debts.yaml' || name === 'turn_events.json' || /^desk_.*\.md$/.test(name)) visit(name);
  }
  return found;
}

type ArchiveSnapshot = Map<string, Buffer>;

function snapshotArchive(repoDir: string): ArchiveSnapshot {
  const snapshot: ArchiveSnapshot = new Map();
  for (const rel of listOwnedPaths(repoDir)) {
    const full = path.join(repoDir, rel);
    if (fs.lstatSync(full).isFile()) snapshot.set(rel, fs.readFileSync(full));
  }
  return snapshot;
}

/**
 * Puts owned files back to their state at the start of the run, including uncommitted
 * work left by earlier phases, and removes files the run created.
 */
function restoreArchive(repoDir: string, snapshot: ArchiveSnapshot): void {
  // Remove additions (and symlinks) first so no restore writes through a new link.
  for (const rel of listOwnedPaths(repoDir)) {
    const full = path.join(repoDir, rel);
    if (!snapshot.has(rel) || !fs.lstatSync(full).isFile()) fs.rmSync(full, { force: true });
  }
  for (const [rel, content] of snapshot) {
    const full = path.join(repoDir, rel);
    if (fs.existsSync(full)) {
      if (fs.statSync(full).isFile() && fs.readFileSync(full).equals(content)) continue;
      fs.rmSync(full, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

/**
 * Runs an ephemeral per-request Slot 2 ReAct loop routed through SlotScheduler,
 * with automatic crash/timeout/maxSteps working-tree rollback when revertOnFailure is enabled.
 */
export class Slot2AgentRunner {
  private readonly options: Slot2AgentRunnerOptions;

  constructor(options: Slot2AgentRunnerOptions) {
    this.options = options;
  }

  async run(req: Slot2RunRequest): Promise<Slot2RunResult> {
    const systemPrompt = req.systemPrompt ?? this.options.systemPrompt ?? DEFAULT_SLOT2_SYSTEM_PROMPT;
    const configuredMaxSteps = Number(process.env.SLOT2_MAX_STEPS ?? 25);
    const envMaxSteps = Number.isInteger(configuredMaxSteps) && configuredMaxSteps > 0 ? configuredMaxSteps : 25;
    const maxSteps = req.maxSteps ?? this.options.maxSteps ?? envMaxSteps;
    const configuredDuration = req.maxDurationMs ?? this.options.maxDurationMs ?? 300_000;
    const maxDurationMs = Number.isFinite(configuredDuration) && configuredDuration >= 0
      ? configuredDuration
      : 300_000;
    const startedAt = performance.now();
    const temperature = req.temperature ?? this.options.temperature ?? 0.2;
    const priority = req.priority ?? this.options.priority ?? 'NORMAL';
    const toolTimeoutMs = req.toolTimeoutMs ?? this.options.toolTimeoutMs ?? (this.options.defaultTimeoutS ?? 30) * 1000;
    const maxOutputChars = req.maxOutputChars ?? this.options.maxOutputChars;
    const maxOutputLines = req.maxOutputLines ?? this.options.maxOutputLines;
    const tools = getToolsForProfile(this.options.allowedTools);
    const ctxLimit = this.options.ctxLimit ?? runtimeContextLimit();
    const revertOnFailure = req.revertOnFailure ?? this.options.revertOnFailure ?? true;
    const reasoningBudgetTokens = req.reasoningBudget ?? this.options.reasoningBudget ?? Number(process.env.SLOT2_REASONING_BUDGET_TOKENS ?? process.env.SLOT2_REASONING_BUDGET ?? 128);
    const repeatPenalty = req.repeatPenalty ?? this.options.repeatPenalty;
    const trace = (entry: Record<string, unknown>) => {
      const record = { at: new Date().toISOString(), ...entry };
      if (this.options.traceLogger) this.options.traceLogger(record);
      else this.options.client.writeTrace(entry);
      if (this.options.traceFile) fs.appendFileSync(this.options.traceFile, `${JSON.stringify(record)}\n`, 'utf8');
    };

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `${req.freshSnapshot}\n\n${req.task}` },
    ];

    const stepTimings: LlamaTimings[] = [];
    let cacheHits = 0;
    let cachedTokens = 0;
    let lastTimings: LlamaTimings | undefined;
    let previousStepToolCalls = new Set<string>();
    const snapshot = revertOnFailure ? snapshotArchive(this.options.repoDir) : undefined;

    try {
      for (let step = 1; step <= maxSteps; step++) {
        if (performance.now() - startedAt >= maxDurationMs) {
          throw new Slot2LimitError({ reason: 'max_duration', stepsUsed: step - 1, maxSteps, elapsedMs: performance.now() - startedAt, maxDurationMs });
        }
        if (req.signal?.aborted) {
          throw req.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        req.onProgress?.({ type: 'step_start', step, maxSteps });
        const stepStartedAt = performance.now();

        const res = await this.options.scheduler.run(
          { slotId: 2, priority, signal: req.signal },
          (slotSignal) =>
            this.options.client.chatCompletions({
              id_slot: 2,
              cache_prompt: true,
              temperature,
              ...(repeatPenalty !== undefined ? { repeat_penalty: repeatPenalty } : {}),
              reasoning_budget_tokens: reasoningBudgetTokens,
              ...(reasoningBudgetTokens > 0
                ? { reasoning_budget_message: this.options.reasoningBudgetMessage ?? '\n\nI have enough to act now.\n' }
                : {}),
              tools,
              messages,
              signal: slotSignal,
              traceMeta: req.traceMeta
                ? { ...req.traceMeta, step }
                : undefined,
              onToken: req.onToken,
            })
        );

        if (res.timings) {
          lastTimings = res.timings;
          stepTimings.push(res.timings);
          const cacheN = typeof res.timings.cache_n === 'number' ? res.timings.cache_n : 0;
          if (cacheN > 0) {
            cacheHits += 1;
            cachedTokens += cacheN;
          }
        }
        req.onProgress?.({ type: 'step_done', step, cache_n: res.timings?.cache_n ?? 0, prompt_n: res.timings?.prompt_n ?? 0, predicted_n: res.timings?.predicted_n ?? 0, latencyMs: Math.round(performance.now() - stepStartedAt) });

        const assistantMsg: ChatMessage = {
          role: 'assistant',
          content: res.content.length > 0 ? res.content : null,
          ...(res.reasoning_content ? { reasoning_content: res.reasoning_content } : {}),
        };
        if (res.tool_calls.length > 0) {
          assistantMsg.tool_calls = res.tool_calls;
        }
        messages.push(assistantMsg);

        if (res.finish_reason !== 'tool_calls' || res.tool_calls.length === 0) {
          return {
            content: res.content,
            stepsUsed: step,
            cacheHits,
            cachedTokens,
            timings: lastTimings,
            stepTimings,
          };
        }

        const currentStepToolCalls = new Set(res.tool_calls.map(toolCallSignature));

        for (const tc of res.tool_calls) {
          if (req.signal?.aborted) {
            throw req.signal.reason ?? new DOMException('Aborted', 'AbortError');
          }
          let parsedArgs: Record<string, unknown> = {};
          try { parsedArgs = JSON.parse(tc.function.arguments) as Record<string, unknown>; } catch { /* keep preview generic */ }
          const command = String(parsedArgs.cmd ?? parsedArgs.command ?? '').replace(/\s+/g, ' ').trim();
          const summary = tc.function.name === 'bash' ? command.slice(0, 140) || 'Run archive command' : String(parsedArgs.path ?? parsedArgs.file ?? 'Update archive file');
          req.onProgress?.({ type: 'tool_call', step, tool: tc.function.name, summary });
          const toolStartedAt = performance.now();
          const cacheTokens = res.timings?.cache_n ?? 0;
          const promptTokens = res.timings?.prompt_n ?? 0;
          const predictedTokens = res.timings?.predicted_n ?? 0;
          const contextTokens = cacheTokens + promptTokens + predictedTokens;
          const remainingCtxTokens = Math.max(0, ctxLimit - contextTokens);
          const toolOutput = previousStepToolCalls.has(toolCallSignature(tc))
            ? REPEAT_CALL_ERROR
            : await executeSlot2ToolCall(this.options.repoDir, tc, {
                timeoutMs: toolTimeoutMs,
                defaultTimeoutS: this.options.defaultTimeoutS,
                maxTimeoutS: this.options.maxTimeoutS,
                maxOutputChars,
                maxOutputLines,
                remainingCtxTokens,
                allowGitWrite: this.options.allowGitWrite,
                signal: req.signal,
              });
          trace({ slot: 2, endpoint: 'tool', step, tool: tc.function.name, args: tc.function.arguments, output: toolOutput.slice(0, 2500), lint_result: toolOutput.includes('[LINT') ? toolOutput.match(/\[LINT[^\]]*\]/)?.[0] : undefined });
          req.onToolResult?.(step, tc, toolOutput);
          const lint = toolOutput.match(/\[LINT\s*(OK|WARN|ERR)[^\]]*\]/i)?.[1]?.toUpperCase();
          const fileMatches: string[] = toolOutput.match(/(?:entities|units|archives|staged)\/[\w./-]+\.md|(?:debts|desk_[\w]+|narrative_profile|reader_taste)\.\w+/g) ?? [];
          const targetPath = parsedArgs.path ?? parsedArgs.file;
          if (typeof targetPath === 'string' && /(?:entities|units|archives|staged)\/|^(?:debts|desk_|narrative_profile|reader_taste)/.test(targetPath)) fileMatches.push(targetPath.replace(/\\/g, '/'));
          req.onProgress?.({ type: 'tool_result', step, tool: tc.function.name, lintStatus: lint === 'OK' ? 'OK' : lint === 'ERR' ? 'ERR' : 'NONE', changedFiles: [...new Set(fileMatches)], snippet: toolOutput.replace(/\s+/g, ' ').slice(0, 220) });
          const cacheHitPct = contextTokens > 0 ? (cacheTokens / contextTokens) * 100 : 0;
          const desks = this.options.deskMeter?.();
          const meteredToolOutput = `${toolOutput}\n${formatRuntimeMeter({ ctxTokens: contextTokens, ctxLimit, cacheHitPct, elapsedMs: performance.now() - toolStartedAt, step, maxSteps, desks })}`;
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: meteredToolOutput,
          });
        }
        previousStepToolCalls = currentStepToolCalls;
      }

      throw new Slot2LimitError({ reason: 'max_steps', stepsUsed: maxSteps, maxSteps, elapsedMs: performance.now() - startedAt, maxDurationMs });
    } catch (err) {
      const preserveLimitedEdits = err instanceof Slot2LimitError && (req.preserveChangesOnLimit ?? this.options.preserveChangesOnLimit) === true;
      if (snapshot && !preserveLimitedEdits) restoreArchive(this.options.repoDir, snapshot);
      throw err;
    }
  }
}
