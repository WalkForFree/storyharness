import fs from 'node:fs';
import path from 'node:path';
import {
  LlamaClient,
  SlotScheduler,
  type ChatMessage,
  type LlamaTimings,
} from '@story-harness/llm';
import {
  countTokens,
  expandDesk,
  listMarkdownFiles,
  parseUnitMarkdown,
  readTextNormalized,
} from '@story-harness/repo';
import type { NarrativeProfile } from '@story-harness/shared';
import { formatInboundContext } from './inboundFormatter.ts';
import { loadPrompt } from './prompts.ts';
import type { Beat } from './slot1Session.ts';

export interface Slot0Samplers {
  temperature?: number;
  min_p?: number;
  top_p?: number;
  top_k?: number;
  dry_multiplier?: number;
  repeat_penalty?: number;
  dry_base?: number;
  dry_allowed_length?: number;
  xtc_probability?: number;
  xtc_threshold?: number;
  n_predict?: number;
  stop?: string[];
}

export interface Slot0WriterOptions {
  client: LlamaClient;
  scheduler: SlotScheduler;
  promptsDir?: string;
  rollingUnitTokenBudget?: number;
  samplers?: Slot0Samplers;
}

export interface GenerateUnitInput {
  repoDir: string;
  activeBeats: Beat[];
  canonLocks?: string[];
  strand?: string;
  externalInput?: string;
  worldConstraints?: string | string[] | Record<string, unknown>;
  profileOverride?: Partial<NarrativeProfile>;
  samplersOverride?: Partial<Slot0Samplers>;
  signal?: AbortSignal;
  onToken?: (token: string) => void;
  trailingContext?: string;
  priority?: 'HIGH' | 'NORMAL' | 'LOW';
}

export interface GenerateUnitResult {
  text: string;
  prompt: string;
  timings?: LlamaTimings;
}

function sortUnitFilesByNumber(files: string[]): string[] {
  return [...files].sort((a, b) => {
    const aNum = Number.parseInt(a.match(/\d+/)?.[0] ?? '-1', 10);
    const bNum = Number.parseInt(b.match(/\d+/)?.[0] ?? '-1', 10);
    return aNum - bNum || a.localeCompare(b);
  });
}

class ThinkingMarkupFilter {
  private pending = '';
  private inThinkingBlock = false;
  private output = '';

  constructor(private readonly onText?: (text: string) => void) {}

  push(chunk: string): void {
    this.pending += chunk;
    this.process();
  }

  finish(): string {
    if (!this.inThinkingBlock) {
      // Do not leak a partial opening tag if the stream ends mid-token.
      const lower = this.pending.toLowerCase();
      if (!'<think>'.startsWith(lower)) this.emit(this.pending);
    }
    this.pending = '';
    return this.output;
  }

  private process(): void {
    while (this.pending.length > 0) {
      const lower = this.pending.toLowerCase();
      const marker = this.inThinkingBlock ? '</think>' : '<think>';
      const markerIndex = lower.indexOf(marker);
      const strayCloseIndex = this.inThinkingBlock ? -1 : lower.indexOf('</think>');
      if (strayCloseIndex >= 0 && (markerIndex < 0 || strayCloseIndex < markerIndex)) {
        this.emit(this.pending.slice(0, strayCloseIndex));
        this.pending = this.pending.slice(strayCloseIndex + '</think>'.length);
        continue;
      }
      if (markerIndex >= 0) {
        if (!this.inThinkingBlock) this.emit(this.pending.slice(0, markerIndex));
        this.pending = this.pending.slice(markerIndex + marker.length);
        this.inThinkingBlock = !this.inThinkingBlock;
        continue;
      }

      const retain = this.longestMarkerPrefixSuffix(lower, marker);
      const safeLength = this.pending.length - retain;
      if (!this.inThinkingBlock && safeLength > 0) {
        this.emit(this.pending.slice(0, safeLength));
      }
      this.pending = this.pending.slice(safeLength);
      return;
    }
  }

  private longestMarkerPrefixSuffix(value: string, marker: string): number {
    for (let length = Math.min(value.length, marker.length - 1); length > 0; length--) {
      if (value.endsWith(marker.slice(0, length))) return length;
    }
    return 0;
  }

  private emit(text: string): void {
    if (!text) return;
    this.output += text;
    this.onText?.(text);
  }
}

/**
 * Scene Writer / Medium Director on id_slot: 0.
 * Maintains a stable cached prefix ([Director Voice + narrative profile + reader_taste] + [Rolling Published Units])
 * with a trailing replaceable turn ([Expanded desk_stage.md + Formatted world_constraints + Active Beats]).
 * Outputs strictly pure natural text with suppressThinking: true.
 */
export class Slot0Writer {
  private readonly options: Slot0WriterOptions;
  private readonly directorPrompt: string;
  private readonly rollingBudget: number;
  private readonly defaultSamplers: Slot0Samplers;

  constructor(options: Slot0WriterOptions) {
    this.options = options;
    this.directorPrompt = loadPrompt('slot0_director', options.promptsDir);
    this.rollingBudget = options.rollingUnitTokenBudget ?? 1800;
    this.defaultSamplers = {
      temperature: 0.85,
      min_p: 0.05,
      dry_multiplier: 0,
      repeat_penalty: 1.05,
      dry_base: 1.75,
      dry_allowed_length: 2,
      xtc_probability: 0.1,
      xtc_threshold: 0.1,
      ...(options.samplers ?? {}),
    };
  }

  async polishText(repoDir: string, text: string, instruction: string, signal?: AbortSignal): Promise<string> {
    const res = await this.options.scheduler.run({ slotId: 0, priority: 'HIGH', signal }, (slotSignal) =>
      this.options.client.applyTemplateAndComplete({
        id_slot: 0,
        messages: [
          { role: 'system', content: loadPrompt('slot0_taste_polish', this.options.promptsDir) },
          { role: 'user', content: `Reader taste instruction:\n${instruction}\n\nExisting staged passage:\n${text}` },
        ], suppressThinking: true, cache_prompt: true, temperature: 0.45, signal: slotSignal,
        traceMeta: { storyId: path.basename(repoDir), phase: 'slot0_taste_polish' },
      }));
    return res.content.trim();
  }

  private collectRollingUnits(repoDir: string): string {
    const unitFiles = sortUnitFilesByNumber(
      listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md']))
    );
    if (unitFiles.length === 0) return '';

    const selected: string[] = [];
    let usedTokens = 0;
    for (let i = unitFiles.length - 1; i >= 0; i--) {
      const file = unitFiles[i]!;
      try {
        const parsed = parseUnitMarkdown(
          file,
          readTextNormalized(path.join(repoDir, 'units', file))
        );
        const body = parsed.body.trim();
        if (!body) continue;
        const tok = countTokens(body);
        if (selected.length > 0 && usedTokens + tok > this.rollingBudget) {
          break;
        }
        selected.unshift(body);
        usedTokens += tok;
      } catch {
        // skip unparseable files
      }
    }

    return selected.join('\n\n');
  }

  async generateUnit(input: GenerateUnitInput): Promise<GenerateUnitResult> {
    const tastePath = path.join(input.repoDir, 'reader_taste.md');
    const readerTaste = fs.existsSync(tastePath)
      ? readTextNormalized(tastePath).trim()
      : '';

    const systemParts = [this.directorPrompt];
    const inbound = formatInboundContext({
      repoDir: input.repoDir,
      strand: input.strand ?? 'main',
      world_constraints: input.worldConstraints,
      profileOverride: input.profileOverride,
    });
    systemParts.push('', '## Narrative Profile', inbound.profileGuidance);
    if (readerTaste.length > 0) {
      systemParts.push('', '## Reader Taste', readerTaste);
    }

    const rollingUnits = this.collectRollingUnits(input.repoDir);
    const messages: ChatMessage[] = [{ role: 'system', content: systemParts.join('\n') }];

    if (rollingUnits.length > 0) {
      messages.push({
        role: 'user',
        content: `Published Story So Far:\n\n${rollingUnits}`,
      });
      messages.push({
        role: 'assistant',
        content: 'Continuing seamlessly from the established narrative.',
      });
    }

    // Trailing replaceable block (never stacked)
    const stageDesk = expandDesk(input.repoDir, 'desk_stage.md');

    const beatLines = input.activeBeats.map(
      (b) => `- (${b.beat_id}) ${b.summary}`
    );

    const trailingParts: string[] = [];
    if (stageDesk.expandedText.trim().length > 0) {
      trailingParts.push('### Stage Desk\n' + stageDesk.expandedText.trim());
    }
    if (inbound.worldConstraints.length > 0) {
      trailingParts.push('### Binding World Facts and Constraints\n' + inbound.worldConstraints);
    }
    if (beatLines.length > 0) {
      trailingParts.push('### Active Beats to Render\n' + beatLines.join('\n'));
    }
    if (input.canonLocks && input.canonLocks.length > 0) {
      trailingParts.push(
        '### Non-Negotiable Canon Locks\n' + input.canonLocks.map((l) => `- ${l}`).join('\n')
      );
    }
    if (input.externalInput && input.externalInput.trim().length > 0) {
      trailingParts.push('### Immediate Input / Trigger\n' + input.externalInput.trim());
    }
    if (input.trailingContext?.trim()) trailingParts.push(input.trailingContext.trim());
    trailingParts.push('Write the next narrative passage in pure prose now.');

    messages.push({ role: 'user', content: trailingParts.join('\n\n') });

    const samplers = { ...this.defaultSamplers, ...(input.samplersOverride ?? {}) };
    const textFilter = new ThinkingMarkupFilter(input.onToken);
    const completion = await this.options.scheduler.run(
      { slotId: 0, priority: input.priority ?? 'HIGH', signal: input.signal },
      (slotSignal) =>
        this.options.client.applyTemplateAndComplete({
          id_slot: 0,
          messages,
          suppressThinking: true,
          cache_prompt: true,
          ...samplers,
          signal: slotSignal,
          onToken: (token) => textFilter.push(token),
          traceMeta: {
            storyId: path.basename(input.repoDir),
            phase: 'slot0_generate',
          },
        })
    );
    const text = textFilter.finish().trim();

    return {
      text,
      prompt: completion.prompt,
      timings: completion.timings,
    };
  }
}
