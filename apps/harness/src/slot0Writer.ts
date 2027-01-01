import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  LlamaClient,
  SlotScheduler,
  type ChatMessage,
  type LlamaTimings,
  type ThinkingTags,
  runtimeContextLimit,
} from '@story-harness/llm';
import { resolveThinkingBudget } from '@story-harness/shared';
import {
  countTokens,
  diffDeskItems,
  expandDesk,
  listMarkdownFiles,
  parseUnitMarkdown,
  readRepoId,
  readTextNormalized,
  writeTextNormalized,
  type DeskItemSnapshot,
  type ExpandedDeskItem,
} from '@story-harness/repo';
import type { HorizonNote, NarrativeProfile } from '@story-harness/shared';
import { formatInboundContext } from './inboundFormatter.ts';
import { loadPrompt } from './prompts.ts';
import type { Beat } from './slot1Session.ts';
import { GENESIS_UNIT_ID } from './genesisSeeding.ts';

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
  /** Directory outside the story repo where the standing set is persisted; in memory only when omitted. */
  stateDir?: string;
  storyId?: string;
  /** The story's repo, used to reject a tape stamped by another one; otherwise learned from generateUnit. */
  repoDir?: string;
  /** The set is struck before a turn that would take the tape past this many tokens. */
  compactionWarnTokens?: number;
  samplers?: Slot0Samplers;
  /** Leave thinking enabled on scene generation (default: suppressed). */
  enableThinking?: boolean;
  /** Used when thinking is enabled: -1 (default) unrestricted, 0 off, > 0 capped. */
  thinkingBudgetTokens?: number;
  budgetMessage?: string;
  /** Model-specific reasoning tags (profile reasoning.thinking_tags). */
  thinkingTags?: ThinkingTags;
}

export interface Slot0StandingSet {
  /** Identity of the repo this tape was written for. */
  repoId?: string;
  setId: string;
  signature: string;
  messages: ChatMessage[];
  deskSnapshot: DeskItemSnapshot[];
  lastUnitId?: string;
  /** A generated turn (e.g. a staged unit) that has not been committed to the tape yet. */
  pending?: Slot0Turn & { unitId: string };
}

/** What one generation sent, kept so the final prose can be appended to the tape later. */
export interface Slot0Turn {
  storyId: string;
  setId: string;
  signature: string;
  /** Present only when this turn opens a new set. */
  systemMessage?: string;
  userMessage: string;
  deskSnapshot: DeskItemSnapshot[];
}

export interface GenerateUnitInput {
  repoDir: string;
  unitId?: string;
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
  horizon?: HorizonNote | null;
  castFocus?: { present: string[]; absent: string[] } | null;
  lockedEntities?: ReadonlySet<string>;
}

export interface GenerateUnitResult {
  text: string;
  prompt: string;
  timings?: LlamaTimings;
  turn: Slot0Turn;
}

const SEAM_BRIDGE_TOKENS = 300;

function sortUnitFilesByNumber(files: string[]): string[] {
  return [...files].sort((a, b) => {
    const aNum = Number.parseInt(a.match(/\d+/)?.[0] ?? '-1', 10);
    const bNum = Number.parseInt(b.match(/\d+/)?.[0] ?? '-1', 10);
    return aNum - bNum || a.localeCompare(b);
  });
}

/** Trailing excerpt of a unit: whole paragraphs where they fit, otherwise the last words. */
function trailingExcerpt(body: string, budget = SEAM_BRIDGE_TOKENS): string {
  const paragraphs = body.trim().split(/\n\s*\n/);
  const kept: string[] = [];
  for (let i = paragraphs.length - 1; i >= 0; i--) {
    if (countTokens([paragraphs[i]!, ...kept].join('\n\n')) > budget) break;
    kept.unshift(paragraphs[i]!);
  }
  if (kept.length > 0) return kept.join('\n\n');
  const words = paragraphs.at(-1)!.split(' ');
  while (words.length > 1 && countTokens(words.join(' ')) > budget) words.splice(0, Math.ceil(words.length / 10));
  return words.join(' ');
}

/** Desk items with unique keys: free-text notes all share the pointer "(note)". */
function snapshotItems(items: ExpandedDeskItem[]): Array<ExpandedDeskItem> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = item.pointer === '(note)' ? `(note) ${item.content}` : item.pointer;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { ...item, pointer: count === 1 ? base : `${base} (${count})` };
  });
}

function formatDeskBlock(item: ExpandedDeskItem): string {
  if (item.resolvedPointer === '(note)') return item.content;
  const header = `### ${item.resolvedPointer}${item.sticky ? ` | sticky: ${item.sticky}` : ''}`;
  return item.content ? `${header}\n${item.content}` : header;
}

export function formatDeskDelta(before: DeskItemSnapshot[], after: ExpandedDeskItem[]): string {
  const { added, updated, removed } = diffDeskItems(before, after);
  const sections: string[] = [];
  if (added.length) sections.push(['Added to stage:', ...added.map(formatDeskBlock)].join('\n\n'));
  if (updated.length) sections.push(['Updated on stage:', ...updated.map(({ item }) => formatDeskBlock(item))].join('\n\n'));
  if (removed.length) sections.push(`Removed from stage: ${removed.map((item) => item.pointer).join(', ')}`);
  return sections.length ? ['Stage Desk changes:', ...sections].join('\n\n') : 'Stage Desk: no changes.';
}

class ThinkingMarkupFilter {
  private pending = '';
  private inThinkingBlock = false;
  private output = '';
  private readonly opens: string[];
  private readonly closes: string[];

  // <think> is always stripped; a profile's own tags are stripped alongside it.
  constructor(private readonly onText?: (text: string) => void, tags?: ThinkingTags) {
    this.opens = ['<think>', ...(tags ? [tags.start.toLowerCase()] : [])];
    this.closes = ['</think>', ...(tags ? [tags.end.toLowerCase()] : [])];
  }

  push(chunk: string): void {
    this.pending += chunk;
    this.process();
  }

  finish(): string {
    if (!this.inThinkingBlock) {
      // Do not leak a partial opening tag if the stream ends mid-token.
      const lower = this.pending.toLowerCase();
      if (!this.opens.some((open) => open.startsWith(lower))) this.emit(this.pending);
    }
    this.pending = '';
    return this.output;
  }

  private process(): void {
    while (this.pending.length > 0) {
      const lower = this.pending.toLowerCase();
      // Outside a block a stray closing tag is dropped too.
      const markers = this.inThinkingBlock ? this.closes : [...this.opens, ...this.closes];
      let found: { index: number; marker: string } | undefined;
      for (const marker of markers) {
        const index = lower.indexOf(marker);
        if (index >= 0 && (!found || index < found.index)) found = { index, marker };
      }
      if (found) {
        if (!this.inThinkingBlock) this.emit(this.pending.slice(0, found.index));
        this.pending = this.pending.slice(found.index + found.marker.length);
        this.inThinkingBlock = this.opens.includes(found.marker);
        continue;
      }

      const retain = Math.max(...markers.map((marker) => this.longestMarkerPrefixSuffix(lower, marker)));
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
 * Scene Writer / Medium Director on id_slot: 0, running an append-only "standing set":
 * [system: director voice + profile + reader taste] then alternating user turns and committed prose.
 * The first turn carries the full stage desk; later turns carry only its delta. Nothing already on
 * the tape is edited, so llama-server can extend its KV cache; the set is struck (rebuilt) instead.
 * Outputs strictly pure natural text; thinking is suppressed unless enableThinking is set.
 */
export class Slot0Writer {
  private readonly options: Slot0WriterOptions;
  private readonly directorPrompt: string;
  private readonly compactionWarnTokens: number;
  private readonly defaultSamplers: Slot0Samplers;
  private readonly sets = new Map<string, Slot0StandingSet>();
  private readonly repoDirs = new Map<string, string>();

  constructor(options: Slot0WriterOptions) {
    this.options = options;
    this.directorPrompt = loadPrompt('slot0_director', options.promptsDir);
    this.compactionWarnTokens = options.compactionWarnTokens ?? Math.floor(runtimeContextLimit() * 0.75);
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

  private setFile(storyId: string): string | undefined {
    return this.options.stateDir ? path.join(this.options.stateDir, `${storyId}.slot0.json`) : undefined;
  }

  private repoId(storyId: string): string | undefined {
    const repoDir = this.repoDirs.get(storyId) ?? this.options.repoDir;
    return repoDir ? readRepoId(repoDir) : undefined;
  }

  private loadSet(storyId: string): Slot0StandingSet {
    const repoId = this.repoId(storyId);
    const foreign = (candidate: Slot0StandingSet) => repoId !== undefined && candidate.repoId !== repoId;
    let set = this.sets.get(storyId);
    if (set && !foreign(set)) return set;
    set = undefined;
    const file = this.setFile(storyId);
    try {
      if (file && fs.existsSync(file)) {
        const saved = JSON.parse(readTextNormalized(file)) as Slot0StandingSet;
        if (Array.isArray(saved.messages) && Array.isArray(saved.deskSnapshot) && !foreign(saved)) set = saved;
      }
    } catch { /* a corrupt tape just opens a fresh set */ }
    set ??= { repoId, setId: randomUUID(), signature: '', messages: [], deskSnapshot: [] };
    this.sets.set(storyId, set);
    return set;
  }

  private saveSet(storyId: string, next: Slot0StandingSet): void {
    const set = { ...next, repoId: this.repoId(storyId) ?? next.repoId };
    this.sets.set(storyId, set);
    const file = this.setFile(storyId);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeTextNormalized(file, JSON.stringify(set, null, 2) + '\n');
  }

  getStandingSet(storyId = this.options.storyId): Slot0StandingSet | undefined {
    return storyId ? this.loadSet(storyId) : undefined;
  }

  /** Replaces whatever is on file with an empty set stamped for this repo. */
  anchorFreshSet(storyId: string, repoId: string): void {
    this.saveSet(storyId, { repoId, setId: randomUUID(), signature: '', messages: [], deskSnapshot: [] });
  }

  /** Strikes the set: clears the tape and any uncommitted turn, and erases slot 0 (best effort). */
  async resetStandingSet(storyId = this.options.storyId): Promise<void> {
    for (const id of storyId ? [storyId] : [...this.sets.keys()]) {
      this.saveSet(id, { setId: randomUUID(), signature: '', messages: [], deskSnapshot: [] });
    }
    try { await this.options.client.eraseSlot(this.options.scheduler.resolveSlot('writer')); }
    catch (error) {
      // 501 is the client's one-time warning already.
      if ((error as { status?: number }).status !== 501) console.warn('[Slot0] slot erase failed', error instanceof Error ? error.message : error);
    }
  }

  /**
   * Appends a finished turn to the tape. `finalProse` is the audited/patched unit text. A turn from a
   * set that has since been struck is dropped; the next generation opens a fresh set instead.
   */
  commitUnitToTape(storyId: string, unitId: string, finalProse: string, turn?: Slot0Turn): boolean {
    const set = this.loadSet(storyId);
    const source = turn ?? (set.pending?.unitId === unitId ? set.pending : undefined);
    if (!source || source.setId !== set.setId) return false;
    const opening = source.systemMessage !== undefined;
    if (!opening && set.messages.length === 0) return false;
    const messages: ChatMessage[] = opening ? [{ role: 'system', content: source.systemMessage! }] : [...set.messages];
    messages.push({ role: 'user', content: source.userMessage }, { role: 'assistant', content: finalProse.trim() });
    this.saveSet(storyId, { repoId: set.repoId, setId: set.setId, signature: source.signature, messages, deskSnapshot: source.deskSnapshot, lastUnitId: unitId });
    return true;
  }

  async polishText(repoDir: string, text: string, instruction: string, signal?: AbortSignal): Promise<string> {
    const res = await this.options.scheduler.run({ role: 'writer', priority: 'HIGH', signal }, (slotSignal, physicalSlotId) =>
      this.options.client.applyTemplateAndComplete({
        id_slot: physicalSlotId,
        messages: [
          { role: 'system', content: loadPrompt('slot0_taste_polish', this.options.promptsDir) },
          { role: 'user', content: `Reader taste instruction:\n${instruction}\n\nExisting staged passage:\n${text}` },
        ], suppressThinking: true, cache_prompt: true, temperature: 0.45, signal: slotSignal,
        traceMeta: { storyId: path.basename(repoDir), phase: 'slot0_taste_polish' },
      }));
    return res.content.trim();
  }

  private latestCommittedUnit(repoDir: string): { unitId: string; body: string } | undefined {
    const files = sortUnitFilesByNumber(listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md'])));
    const file = files.at(-1);
    // The genesis anchor is a summary, not prose to continue from.
    if (!file || file === `${GENESIS_UNIT_ID}.md`) return undefined;
    let body = '';
    try { body = parseUnitMarkdown(file, readTextNormalized(path.join(repoDir, 'units', file))).body.trim(); }
    catch { /* an unparseable unit gives no seam bridge */ }
    return { unitId: file.replace(/\.md$/i, ''), body };
  }

  async generateUnit(input: GenerateUnitInput): Promise<GenerateUnitResult> {
    const storyId = this.options.storyId ?? path.basename(input.repoDir);
    this.repoDirs.set(storyId, input.repoDir);
    const tastePath = path.join(input.repoDir, 'reader_taste.md');
    const readerTaste = fs.existsSync(tastePath)
      ? readTextNormalized(tastePath).trim()
      : '';
    const inbound = formatInboundContext({
      repoDir: input.repoDir,
      strand: input.strand ?? 'main',
      world_constraints: input.worldConstraints,
      profileOverride: input.profileOverride,
    });
    const signature = createHash('sha256')
      .update(JSON.stringify([inbound.profile, readerTaste, this.directorPrompt]))
      .digest('hex');
    const rawDeskItems = expandDesk(input.repoDir, 'desk_stage.md').items.filter((item) => {
      if (!input.lockedEntities || input.lockedEntities.size === 0) return true;
      const m = item.resolvedPointer.match(/\[\[entities\/([^#\]]+)\.md/);
      return !(m && input.lockedEntities.has(m[1]!));
    });
    const desk = snapshotItems(rawDeskItems);
    const deskSnapshot = desk.map(({ pointer, content, tokens, sticky }) => ({ pointer, content, tokens, sticky }));
    const latest = this.latestCommittedUnit(input.repoDir);

    const turnParts: string[] = [];
    if (inbound.worldConstraints.length > 0) {
      turnParts.push('### Binding World Facts and Constraints\n' + inbound.worldConstraints);
    }
    if (input.activeBeats.length > 0) {
      const beatLines = input.activeBeats.map((b) => {
        const chapterLine = b.chapter_title?.trim()
          ? `  Chapter Opening: ${b.chapter_title.trim()}\n`
          : '';
        return `${chapterLine}- (${b.beat_id}) ${b.summary}`;
      });
      turnParts.push('### Active Beats to Render\n' + beatLines.join('\n'));
    }
    if (input.canonLocks && input.canonLocks.length > 0) {
      turnParts.push(
        '### Non-Negotiable Canon Locks\n' + input.canonLocks.map((l) => `- ${l}`).join('\n')
      );
    }
    if (input.horizon) {
      turnParts.push(
        [
          "## Director's Horizon",
          `- Temperature: ${input.horizon.temperature}`,
          `- Pacing: ${input.horizon.pacing_weight}`,
          `- Play As: ${input.horizon.play_as}`,
          `- Tension Underneath: ${input.horizon.tension_underneath}`,
          `- Leave Unresolved: ${input.horizon.leave_unresolved}`,
        ].join('\n')
      );
    }
    if (input.castFocus && (input.castFocus.present.length > 0 || input.castFocus.absent.length > 0)) {
      turnParts.push(
        [
          '## Cast Focus',
          ...(input.castFocus.present.length > 0 ? [`- On set: ${input.castFocus.present.join(', ')}`] : []),
          ...(input.castFocus.absent.length > 0 ? [`- Off-scene this beat: ${input.castFocus.absent.join(', ')}`] : []),
        ].join('\n')
      );
    }
    if (input.trailingContext?.trim()) turnParts.push(input.trailingContext.trim());
    if (input.externalInput && input.externalInput.trim().length > 0) {
      turnParts.push('### Immediate Input / Trigger\n' + input.externalInput.trim());
    }
    turnParts.push('Write the next narrative passage in pure prose now.');

    let set = this.loadSet(storyId);
    let userMessage = [formatDeskDelta(set.deskSnapshot, desk), ...turnParts].join('\n\n');
    if (set.messages.length > 0) {
      const tapeTokens = set.messages.reduce((sum, m) => sum + countTokens(m.content ?? ''), 0);
      const strike = set.signature !== signature
        || set.lastUnitId !== latest?.unitId
        || tapeTokens + countTokens(userMessage) > this.compactionWarnTokens;
      if (strike) {
        await this.resetStandingSet(storyId);
        set = this.loadSet(storyId);
      }
    }

    let systemMessage: string | undefined;
    if (set.messages.length === 0) {
      const systemParts = [this.directorPrompt, '', '## Narrative Profile', inbound.profileGuidance];
      if (readerTaste.length > 0) systemParts.push('', '## Reader Taste', readerTaste);
      systemMessage = systemParts.join('\n');
      const opening: string[] = [];
      if (desk.length > 0) opening.push('### Stage Desk\n' + desk.map(formatDeskBlock).join('\n\n'));
      if (latest?.body) opening.push('### End of the Previous Unit (continue from here)\n' + trailingExcerpt(latest.body));
      userMessage = [...opening, ...turnParts].join('\n\n');
    }

    const turn: Slot0Turn = { storyId, setId: set.setId, signature, systemMessage, userMessage, deskSnapshot };
    const messages: ChatMessage[] = [
      ...(systemMessage !== undefined ? [{ role: 'system' as const, content: systemMessage }] : set.messages),
      { role: 'user', content: userMessage },
    ];
    const samplers = { ...this.defaultSamplers, ...(input.samplersOverride ?? {}) };
    const textFilter = new ThinkingMarkupFilter(input.onToken, this.options.thinkingTags);
    const thinkingBudget = resolveThinkingBudget(this.options.enableThinking ?? false, this.options.thinkingBudgetTokens);
    const completion = await this.options.scheduler.run(
      { role: 'writer', priority: input.priority ?? 'HIGH', signal: input.signal },
      (slotSignal, physicalSlotId) =>
        this.options.client.applyTemplateAndComplete({
          id_slot: physicalSlotId,
          messages,
          suppressThinking: thinkingBudget === 0,
          ...(thinkingBudget !== 0 ? { reasoning_budget_tokens: thinkingBudget } : {}),
          ...(thinkingBudget > 0 ? { reasoning_budget_message: this.options.budgetMessage } : {}),
          thinkingTags: this.options.thinkingTags,
          cache_prompt: true,
          ...samplers,
          signal: slotSignal,
          onToken: (token) => textFilter.push(token),
          traceMeta: {
            storyId: path.basename(input.repoDir),
            phase: 'slot0_generate',
            unitId: input.unitId,
          },
        })
    );
    const text = textFilter.finish().trim();
    if (input.unitId) this.saveSet(storyId, { ...this.loadSet(storyId), pending: { ...turn, unitId: input.unitId } });

    return {
      turn,
      text,
      prompt: completion.prompt,
      timings: completion.timings,
    };
  }
}
