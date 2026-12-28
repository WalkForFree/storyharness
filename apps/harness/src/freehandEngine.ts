import fs from 'node:fs';
import path from 'node:path';
import {
  executeSlot2ToolCall,
  formatRuntimeMeter,
  getToolsForProfile,
  LlamaClient,
  SlotScheduler,
  type ChatMessage,
  type LlamaTimings,
  type Slot2ProgressEvent,
} from '@story-harness/llm';
import {
  commitUnit,
  expandDesk,
  initStoryRepo,
  listMarkdownFiles,
  parseUnitMarkdown,
  readTextNormalized,
  runGit,
  writeTextNormalized,
  type CommitUnitResult,
} from '@story-harness/repo';
import {
  deriveBudgetsFromProps,
  type DerivedContextBudgets,
  type GenesisStep,
  type GenesisStepStatus,
  type ModelProfile,
  type NarrativeProfile,
} from '@story-harness/shared';
import { reconcileStoryState } from './storyManager.ts';
import { writeReaderTaste } from './genesisSeeding.ts';
import { deskBudgetsOf } from './budgets.ts';
import { formatInboundContext } from './inboundFormatter.ts';
import { loadPrompt } from './prompts.ts';

export interface FreehandEngineOptions {
  client: LlamaClient;
  scheduler: SlotScheduler;
  repoDir: string;
  stateDir: string;
  storyId: string;
  profile: ModelProfile;
  promptsDir?: string;
}

export interface FreehandGenesisInput {
  premise: string;
  narrativeProfile?: Partial<NarrativeProfile>;
  /** User-written prose preferences; kept as is in reader_taste.md. */
  readerTaste?: string;
  signal?: AbortSignal;
  onPhase?: (phase: 'splitting_bible' | 'ingesting_canon' | 'refreshing_indexes' | 'synthesizing_intent' | 'committing_genesis') => void;
  onCheckpoint?: (step: GenesisStep, status: GenesisStepStatus, message?: string) => void;
  onProgress?: (ev: Slot2ProgressEvent) => void;
  onToken?: (token: string) => void;
}

export interface FreehandTurnInput {
  externalInput?: string;
  worldConstraints?: string | string[] | Record<string, unknown>;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
  onToken?: (token: string) => void;
  onProgress?: (ev: Slot2ProgressEvent) => void;
}

export interface FreehandTurnResult {
  unitId: string;
  text: string;
  commitResult: CommitUnitResult | null;
  stepsUsed: number;
  transcriptPath: string;
  timings?: LlamaTimings;
}

function nextUnitId(repoDir: string): string {
  const files = listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md']));
  let maxNum = 0;
  for (const f of files) {
    const m = f.match(/unit_(\d+)\.md$/i);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return `unit_${String(maxNum + 1).padStart(2, '0')}`;
}

/**
 * Unified single-slot FreeHand execution engine backed by an editable `transcript.json`.
 * Lets capable models work directly in the repository with `bash(command, timeout_s?)`
 * and live runtime meter feedback while keeping hard lintRepo() + commitUnit() boundaries.
 */
export class FreehandEngine {
  private readonly opts: FreehandEngineOptions;
  private readonly systemPrompt: string;
  private readonly transcriptPath: string;
  private readonly startedAt = performance.now();

  constructor(options: FreehandEngineOptions) {
    this.opts = options;
    const base = loadPrompt('freehand_runtime', options.promptsDir);
    const layout = options.profile.include_layout_examples
      ? `\n\n${loadPrompt('layout_examples', options.promptsDir)}`
      : '';
    this.transcriptPath = path.join(options.stateDir, options.storyId, 'transcript.json');
    this.systemPrompt = `${base}${layout}\n\nEditable transcript path (outside Git): ${this.transcriptPath.replace(/\\/g, '/')}`;
  }

  getTranscriptPath(): string {
    return this.transcriptPath;
  }

  loadTranscript(): ChatMessage[] {
    if (fs.existsSync(this.transcriptPath)) {
      try {
        const parsed = JSON.parse(readTextNormalized(this.transcriptPath)) as ChatMessage[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          const messages = [...parsed];
          for (let i = messages.length - 1; i >= 0; i--) {
            const message = messages[i]!;
            if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
            const expected = new Set(message.tool_calls.map((call) => call.id));
            for (const later of messages.slice(i + 1)) if (later.role === 'tool' && later.tool_call_id) expected.delete(later.tool_call_id);
            if (expected.size) messages.splice(i);
            break;
          }
          return messages;
        }
      } catch {
        // Fallback to fresh transcript if edited into invalid JSON
      }
    }
    return [{ role: 'system', content: this.systemPrompt }];
  }

  saveTranscript(messages: ChatMessage[]): void {
    fs.mkdirSync(path.dirname(this.transcriptPath), { recursive: true });
    const temporary = `${this.transcriptPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(messages, null, 2) + '\n', 'utf8');
    fs.renameSync(temporary, this.transcriptPath);
  }

  private async resolveBudgets(signal?: AbortSignal): Promise<DerivedContextBudgets> {
    const props = await this.opts.client.fetchProps(this.opts.profile.safety.fallback_n_ctx, signal);
    return deriveBudgetsFromProps(this.opts.profile, props);
  }

  private deskMeter(budgets: DerivedContextBudgets) {
    const showrunner = expandDesk(this.opts.repoDir, 'desk_showrunner.md', budgets.deskShowrunnerTokens);
    const stage = expandDesk(this.opts.repoDir, 'desk_stage.md', budgets.deskStageTokens);
    return {
      showrunner: { used: showrunner.totalTokens, max: budgets.deskShowrunnerTokens },
      stage: { used: stage.totalTokens, max: budgets.deskStageTokens },
    };
  }

  private buildMeter(
    ctxTokens: number,
    cacheHitPct: number,
    budgets: DerivedContextBudgets,
    step?: number,
    maxSteps?: number
  ): string {
    const notice =
      ctxTokens >= budgets.compactionWarnTokens
        ? 'ctx high: prune or summarize older turns in transcript.json when convenient'
        : undefined;
    return formatRuntimeMeter({
      ctxTokens,
      ctxLimit: budgets.slotCtx,
      cacheHitPct,
      elapsedMs: performance.now() - this.startedAt,
      step,
      maxSteps,
      desks: this.deskMeter(budgets),
      notice,
    });
  }

  private async runLoop(
    userPrompt: string,
    opts: {
      signal?: AbortSignal;
      onToken?: (token: string) => void;
      onProgress?: (ev: Slot2ProgressEvent) => void;
      onStatus?: (message: string) => void;
      phase?: 'freehand_genesis' | 'freehand_turn';
    } = {}
  ): Promise<{ content: string; stepsUsed: number; timings?: LlamaTimings }> {
    const budgets = await this.resolveBudgets(opts.signal);
    const tools = getToolsForProfile(this.opts.profile.tools);
    const maxSteps = this.opts.profile.safety.safety_max_steps;

    let messages = this.loadTranscript();
    const initialMeter = this.buildMeter(0, 0, budgets);
    messages.push({ role: 'user', content: `${userPrompt}\n\n${initialMeter}` });
    this.saveTranscript(messages);

    let lastTimings: LlamaTimings | undefined;
    for (let step = 1; step <= maxSteps; step++) {
      opts.signal?.throwIfAborted();
      opts.onProgress?.({ type: 'step_start', step, maxSteps });

      const res = await this.opts.scheduler.run(
        { role: 'writer', priority: 'HIGH', signal: opts.signal },
        (slotSignal, physicalSlotId) =>
          this.opts.client.chatCompletions({
            id_slot: physicalSlotId,
            cache_prompt: true,
            temperature: this.opts.profile.samplers.temperature_tool ?? 0.5,
            tools,
            messages,
            signal: slotSignal,
            traceMeta: opts.phase
              ? {
                  storyId: this.opts.storyId,
                  phase: opts.phase,
                  step,
                }
              : undefined,
            onToken: (token, kind) => {
              if (kind === 'content') opts.onToken?.(token);
            },
          })
      );

      lastTimings = res.timings;
      const cacheTokens = res.timings?.cache_n ?? 0;
      const promptTokens = res.timings?.prompt_n ?? 0;
      const predictedTokens = res.timings?.predicted_n ?? 0;
      const contextTokens = cacheTokens + promptTokens + predictedTokens;
      const cacheHitPct = contextTokens > 0 ? (cacheTokens / contextTokens) * 100 : 0;

      const assistantMsg: ChatMessage = {
        role: 'assistant',
        content: res.content.length > 0 ? res.content : null,
        ...(res.reasoning_content ? { reasoning_content: res.reasoning_content } : {}),
        ...(res.tool_calls.length > 0 ? { tool_calls: res.tool_calls } : {}),
      };
      messages.push(assistantMsg);
      this.saveTranscript(messages);

      if (res.finish_reason !== 'tool_calls' || res.tool_calls.length === 0) {
        return { content: res.content, stepsUsed: step, timings: lastTimings };
      }

      const remainingCtxTokens = Math.max(0, budgets.slotCtx - contextTokens);
      for (const tc of res.tool_calls) {
        opts.signal?.throwIfAborted();
        const rawBefore = fs.existsSync(this.transcriptPath)
          ? readTextNormalized(this.transcriptPath)
          : '';
        const toolOutput = await executeSlot2ToolCall(this.opts.repoDir, tc, {
          defaultTimeoutS: this.opts.profile.safety.default_timeout_s,
          maxTimeoutS: this.opts.profile.safety.max_timeout_s,
          remainingCtxTokens,
          deskBudgets: deskBudgetsOf(budgets),
          allowGitWrite: false,
          signal: opts.signal,
        });

        // If the agent pruned/edited transcript.json during this bash call, reload it.
        const rawAfter = fs.existsSync(this.transcriptPath)
          ? readTextNormalized(this.transcriptPath)
          : '';
        if (rawAfter && rawAfter !== rawBefore) {
          messages = this.loadTranscript();
        }

        const meter = this.buildMeter(contextTokens, cacheHitPct, budgets, step, maxSteps);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: `${toolOutput}\n${meter}`,
        });
        this.saveTranscript(messages);
      }
    }

    throw new Error(`FreehandEngine exceeded safety_max_steps (${maxSteps}).`);
  }

  async igniteStory(input: FreehandGenesisInput): Promise<{ repoDir: string; unitId: string; tag: string; commitHash: string; authorIntent: string }> {
    initStoryRepo(this.opts.repoDir, { profile: input.narrativeProfile });
    reconcileStoryState(this.opts.stateDir, this.opts.storyId, this.opts.repoDir);
    input.onCheckpoint?.('repo', 'done');
    if (input.readerTaste?.trim()) writeReaderTaste(this.opts.repoDir, input.readerTaste);
    input.onCheckpoint?.('archives', 'skipped', 'FreeHand genesis does not run a separate archive ingestion checkpoint.');
    input.onCheckpoint?.('entities', 'running');
    input.onPhase?.('synthesizing_intent');

    const prompt = [
      loadPrompt('freehand_genesis', this.opts.promptsDir),
      '',
      `Premise:\n${input.premise}`,
    ].join('\n');

    await this.runLoop(prompt, {
      signal: input.signal,
      onToken: input.onToken,
      onProgress: input.onProgress,
      phase: 'freehand_genesis',
    });
    input.onCheckpoint?.('entities', 'done');
    input.onCheckpoint?.('intent', 'done');
    // The agent has repo access, so restore the user's own wording if it rewrote the file.
    if (input.readerTaste?.trim()) writeReaderTaste(this.opts.repoDir, input.readerTaste);

    const intentPath = path.join(this.opts.repoDir, 'author_intent.md');
    const authorIntent = fs.existsSync(intentPath)
      ? readTextNormalized(intentPath).trim()
      : `# Author Intent\n\n${input.premise}\n`;
    if (!fs.existsSync(intentPath)) {
      writeTextNormalized(intentPath, `${authorIntent}\n`);
    }

    input.onPhase?.('committing_genesis');
    input.onCheckpoint?.('unit_00', 'running');
    const commitRes = commitUnit(this.opts.repoDir, 'unit_00', { message: 'genesis (freehand)', deskBudgets: deskBudgetsOf(await this.resolveBudgets(input.signal)) });
    if (!commitRes.ok) {
      throw new Error(`Freehand genesis commit failed: ${commitRes.errors.map((e) => e.message).join('; ')}`);
    }
    input.onCheckpoint?.('unit_00', 'done');
    return {
      repoDir: this.opts.repoDir,
      unitId: 'unit_00',
      tag: commitRes.tag,
      commitHash: commitRes.commitHash,
      authorIntent,
    };
  }

  async executeTurn(input: FreehandTurnInput): Promise<FreehandTurnResult> {
    const unitId = nextUnitId(this.opts.repoDir);
    const unitRelPath = `units/${unitId}.md`;
    const unitAbsPath = path.join(this.opts.repoDir, unitRelPath);
    const constraintsText = input.worldConstraints
      ? formatInboundContext({
          repoDir: this.opts.repoDir,
          world_constraints: input.worldConstraints,
        }).worldConstraints
      : '';

    optsStatus(input, `FreeHand writing ${unitId}…`);
    const prompt = [
      `Advance the story by writing \`${unitRelPath}\` (with valid YAML frontmatter requiring \`meaning:\`, plus optional custom keys).`,
      loadPrompt('freehand_turn', this.opts.promptsDir),
      ...(input.externalInput ? ['', `Reader/Player Input:\n${input.externalInput}`] : []),
      ...(constraintsText ? ['', `World Constraints:\n${constraintsText}`] : []),
    ].join('\n');

    const res = await this.runLoop(prompt, {
      signal: input.signal,
      onToken: input.onToken,
      onProgress: input.onProgress,
      onStatus: input.onStatus,
      phase: 'freehand_turn',
    });

    if (!fs.existsSync(unitAbsPath) && res.content.trim().length > 0) {
      writeTextNormalized(
        unitAbsPath,
        `---\nstrand: main\nmeaning: ${unitId} generated in freehand_single mode\n---\n${res.content.trim()}\n`
      );
    }

    const eventsPath = path.join(this.opts.repoDir, 'turn_events.json');
    if (!fs.existsSync(eventsPath)) {
      writeTextNormalized(
        eventsPath,
        JSON.stringify({ plot_significance: 'minor', events: [] }, null, 2) + '\n'
      );
    }

    let text = res.content;
    if (fs.existsSync(unitAbsPath)) {
      try {
        text = parseUnitMarkdown(path.basename(unitAbsPath), readTextNormalized(unitAbsPath)).body;
      } catch {
        text = readTextNormalized(unitAbsPath);
      }
    }

    let commitResult: CommitUnitResult | null = null;
    if (fs.existsSync(unitAbsPath) || runGit(this.opts.repoDir, ['status', '--porcelain']).stdout.trim()) {
      commitResult = commitUnit(this.opts.repoDir, unitId, { message: `freehand turn: ${unitId}`, deskBudgets: deskBudgetsOf(await this.resolveBudgets(input.signal)) });
    }

    return {
      unitId,
      text,
      commitResult,
      stepsUsed: res.stepsUsed,
      transcriptPath: this.transcriptPath,
      timings: res.timings,
    };
  }
}

function optsStatus(input: FreehandTurnInput, message: string): void {
  input.onStatus?.(message);
}
