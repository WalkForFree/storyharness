import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import {
  ChapterCardSchema,
  SlimAuditResultSchema,
  type ChapterCard,
  type DailiesNote,
  type NarrativeProfile,
} from '@story-harness/shared';
import {
  LlamaClient,
  SlotScheduler,
  type ChatMessage,
  type LlamaTimings,
  type OpenAIToolDefinition,
  formatRuntimeMeter,
  runtimeContextLimit,
} from '@story-harness/llm';
import {
  countTokens,
  expandDesk,
  listMarkdownFiles,
  OMITTED_HEADING,
  parseUnitMarkdown,
  readRepoId,
  readTextNormalized,
  runGit,
  writeTextNormalized,
} from '@story-harness/repo';
import { cleanAuthorIntent, isValidAuthorIntent, preserveIntentSections } from './authorIntent.ts';
import { createPreload, derivePreloadBudget, fetchSlotCtx } from './preloadBudget.ts';
import { GENESIS_UNIT_ID, stripTierBForVault, trimSummaryAtBoundary } from './genesisSeeding.ts';
import type { BudgetSource } from './budgets.ts';
import { loadPrompt } from './prompts.ts';
import { formatArchiveListing, isUnsupportedSlotErase, type Slot2Service } from './slot2Service.ts';
import { reconcileStoryState } from './storyManager.ts';

export const BeatSchema = z.object({
  beat_id: z.string().min(1),
  unit_hint: z.string().optional(),
  strand: z.string().optional(),
  chapter_title: z.string().trim().min(1).optional(),
  summary: z.string().min(1),
  canon_locks: z.array(z.string()).optional(),
  cast_focus: z.object({
    present: z.array(z.string()).default([]),
    absent: z.array(z.string()).default([]),
  }).optional(),
  pacing_weight: z.enum(['breathe', 'tighten', 'snap', 'aftermath']).optional(),
  horizon_tweak: z.string().nullable().optional(),
});
export type Beat = z.infer<typeof BeatSchema>;
export type ArcBeat = Beat;

export function createBeatQueueSchema(maxBeats = 3) {
  const safeMax = Math.max(1, Math.min(12, Math.floor(maxBeats)));
  return z.object({
    ordering: z
      .enum(['linear', 'end_first', 'strand_by_strand', 'tentpole_first'])
      .default('linear'),
    beats: z.array(BeatSchema).min(1).max(safeMax),
    canon_locks: z.array(z.string()).default([]),
  });
}

export const BeatQueueSchema = createBeatQueueSchema(3);
export type BeatQueue = z.infer<typeof BeatQueueSchema>;

export const AuditPatchSchema = z.object({
  old_text: z.string().min(1),
  new_text: z.string(),
  reason: z.string().min(1),
});
export type AuditPatch = z.infer<typeof AuditPatchSchema>;

export const AuditVerdictSchema = z.object({
  verdict: z.enum(['CLEAN', 'PATCH_REQUIRED']),
  patches: z.array(AuditPatchSchema).default([]),
  completed_beats: z.array(z.string()).default([]),
  hooks_kept: z.array(z.string()).default([]),
  delta_summary: z.string().optional(),
  continuity_diverged: z.boolean().optional(),
  scene_job_delivered: z.boolean().optional(),
  vault_leaks: z.array(z.string()).optional(),
  absent_cast_violations: z.array(z.string()).optional(),
  lock_violations: z.array(z.string()).optional(),
  act_break_ready: z.boolean().optional(),
});
export type AuditVerdict = z.infer<typeof AuditVerdictSchema>;
const DEFAULT_BUDGET_MESSAGE = '\n\nI have enough to act now.\n';
const CLOSING_EXCERPT_WORDS = 200;

/** The last ~200 words of a passage, keeping its line breaks. */
function closingExcerpt(body: string): string {
  const words = [...body.trim().matchAll(/\S+/g)];
  if (words.length <= CLOSING_EXCERPT_WORDS) return body.trim();
  return `…${body.trim().slice(words[words.length - CLOSING_EXCERPT_WORDS]!.index)}`;
}

const TurnGateSchema = z.object({ valid: z.boolean(), reason: z.string() });

export const CONSULT_ASSISTANT_TOOL: OpenAIToolDefinition = {
  type: 'function',
  function: {
    name: 'consult_assistant',
    description:
      'Consult Slot 2 (Archive Assistant) for canonical lore, entity details, or verbatim quotes from the archive.',
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'What canonical detail or lore to check' },
        need: { type: 'string', description: 'Why this fact is needed for plotting or auditing' },
        verbatim: {
          type: 'boolean',
          description: 'True if exact lines/quotes are needed rather than a summary',
        },
      },
      required: ['request', 'need'],
      additionalProperties: false,
    },
  },
};

const CONSOLIDATE_BUDGET_TOKENS = 512;

const AUDIT_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'unit_audit_verdict',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['CLEAN', 'PATCH_REQUIRED'] },
        patches: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              old_text: { type: 'string' },
              new_text: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['old_text', 'new_text', 'reason'],
          },
        },
        completed_beats: { type: 'array', items: { type: 'string' } },
        hooks_kept: { type: 'array', items: { type: 'string' } },
      },
      required: ['verdict', 'patches', 'completed_beats', 'hooks_kept'],
    },
  },
};

const SLIM_AUDIT_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'slim_unit_audit_verdict',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        verdict: { type: 'string', enum: ['CLEAN', 'PATCH_REQUIRED'] },
        lock_violations: { type: 'array', items: { type: 'string' } },
        vault_leaks: { type: 'array', items: { type: 'string' } },
        absent_cast_violations: { type: 'array', items: { type: 'string' } },
        scene_job_delivered: { type: 'boolean' },
        continuity_diverged: { type: 'boolean' },
        delta_summary: { type: 'string' },
        hooks_spotted: { type: 'array', items: { type: 'string' } },
        patches: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              find: { type: 'string' },
              replace: { type: 'string' },
            },
            required: ['find', 'replace'],
          },
        },
        act_break_ready: { type: 'boolean' },
        delivered_beat_ids: { type: 'array', items: { type: 'string' } },
      },
      required: ['verdict', 'delta_summary', 'patches', 'delivered_beat_ids', 'hooks_spotted'],
    },
  },
};

function checkHorizonLeaks(card: ChapterCard, lockedEntities: ReadonlySet<string>): string[] {
  const leaks: string[] = [];
  const surface = JSON.stringify({
    horizon: card.horizon,
    upcoming_beats: card.upcoming_beats.map((b) => ({
      scene_job: b.scene_job,
      horizon_tweak: b.horizon_tweak,
      anchors: b.anchors,
    })),
  });
  for (const slug of lockedEntities) {
    if (new RegExp(`\\b${slug.replace(/_/g, '[\\s_]')}\\b`, 'i').test(surface)) {
      leaks.push(`Locked entity "${slug}" mentioned in Slot 0 direction`);
    }
  }
  const surfaceLower = surface.toLowerCase();
  for (const guardrail of card.vault_guardrails) {
    const g = guardrail.trim();
    if (g.length >= 12 && surfaceLower.includes(g.toLowerCase())) {
      leaks.push(`Vault guardrail leaked verbatim: "${g}"`);
    }
  }
  return leaks;
}

function chapterCardToBeatQueue(card: ChapterCard, maxBeats: number): BeatQueue {
  return {
    ordering: 'linear',
    canon_locks: [],
    beats: card.upcoming_beats.slice(0, maxBeats).map((b, idx) => ({
      beat_id: b.beat_id,
      summary: b.scene_job,
      canon_locks: b.anchors,
      ...(idx === 0 && card.chapter_title ? { chapter_title: card.chapter_title } : {}),
      cast_focus: b.cast_focus,
      pacing_weight: b.pacing_weight,
      horizon_tweak: b.horizon_tweak,
    })),
  };
}

function sortUnitFilesByNumber(files: string[]): string[] {
  return [...files].sort((a, b) => {
    const aNum = Number.parseInt(a.match(/\d+/)?.[0] ?? '-1', 10);
    const bNum = Number.parseInt(b.match(/\d+/)?.[0] ?? '-1', 10);
    return aNum - bNum || a.localeCompare(b);
  });
}

function extractJsonPayload(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  return JSON.parse(stripEchoedFooters(candidate));
}

/**
 * Drops echoed `[meter: ...]` / `[Unit ... Approved ...]` footers that follow a complete
 * JSON value. The cut is only made where the text before it parses, so the same markers
 * inside JSON strings are left alone.
 */
function stripEchoedFooters(text: string): string {
  for (const match of text.matchAll(/\[(?:meter:|Unit [^\]\n|]*Approved\b)/g)) {
    const head = text.slice(0, match.index).trimEnd();
    try {
      JSON.parse(head);
      return head;
    } catch { /* marker is inside the JSON, or the prefix is not JSON */ }
  }
  return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseBeatQueue(raw: string, maxBeats = 3): BeatQueue {
  const schema = createBeatQueueSchema(maxBeats);
  const parsed = extractJsonPayload(raw);
  const payload = isRecord(parsed) ? (parsed.beat_queue ?? parsed) : parsed;
  if (!isRecord(payload)) return schema.parse(payload);

  const normalized = {
    ...payload,
    beats: Array.isArray(payload.beats)
      ? payload.beats.map((beat) =>
          isRecord(beat) ? { ...beat, beat_id: beat.beat_id ?? beat.id } : beat
        )
      : payload.beats,
  };
  return schema.parse(normalized);
}

/** Headings and section entries of an archive INDEX.md, without link targets. */
function indexTitles(index: string): string[] {
  return index.split('\n')
    .filter((line) => /^\s*(?:#{1,6}|[-*])\s+/.test(line))
    .map((line) => line.replace(/\]\([^)]*\)/g, ']').trim());
}

/** Share of the slot always available to archive indexes, however full the desk is. */
const INDEX_RESERVE_RATIO = 0.1;

/**
 * Shortens index entries until they fit: shorter summaries, then titles only, then ranges of
 * sections, and at worst a line saying how many there are.
 */
function fitIndex(titles: string[], rel: string, budget: number): string {
  const fits = (text: string) => countTokens(text) <= budget;
  const entries = titles.filter((line) => /^\s*[-*]\s/.test(line));
  const shorten = (words: number) => titles.map((line) => {
    const [head, summary] = line.split(' :: ');
    const cleaned = summary?.replace(/\s*\{[^}]*\}$/, '').trim() ?? '';
    const short = words > 0 && cleaned ? trimSummaryAtBoundary(cleaned, words) : '';
    return short ? `${head} :: ${short}` : head!;
  }).join('\n');
  for (const text of [titles.join('\n'), shorten(16), shorten(8), shorten(0)]) if (fits(text)) return text.trim();
  const name = (line: string) => line.match(/\[(.*)\]/)?.[1] ?? line.replace(/^\s*[-*]\s+/, '');
  for (let size = 2; size < entries.length * 2; size *= 2) {
    const grouped: string[] = [];
    for (let i = 0; i < entries.length; i += size) {
      const group = entries.slice(i, i + size);
      grouped.push(`- sections ${i + 1}-${i + group.length}: ${name(group[0]!)}${group.length > 1 ? ` … ${name(group.at(-1)!)}` : ''}`);
    }
    const text = [`(grouped; full list in ${rel})`, ...grouped].join('\n');
    if (fits(text)) return text;
  }
  return `${entries.length} sections listed in ${rel}; use consult_assistant.`;
}

export interface AuditRules {
  world_constraints?: unknown;
  narrative_profile?: unknown;
}

export interface Slot1SessionOptions {
  client: LlamaClient;
  scheduler: SlotScheduler;
  slot2Service: Slot2Service;
  repoDir: string;
  promptsDir?: string;
  actConsolidateThreshold?: number;
  compactionWarnTokens?: number;
  ctxLimit?: number;
  deskShowrunnerBudget?: number;
  /** Profile-derived limits; an explicit ctxLimit or budget above wins. */
  budgets?: BudgetSource;
  /** Profile budget slot count; overrides llama-server's reported total slots. */
  budgetSlots?: number;
  temperature?: number;
  stateDir?: string;
  /** reasoning_budget_tokens for tool-enabled planning turns (default 384). */
  toolBudgetTokens?: number;
  /** Budget for tool-free calls (audit, consolidate, turn gate): 0 (default) off, -1 unrestricted. */
  nonToolBudgetTokens?: number;
  budgetMessage?: string;
  /** Optional live reader for narrative_profile.yaml; falls back to reading disk. */
  getNarrativeProfile?: () => Partial<NarrativeProfile> | undefined;
}

interface Slot1Checkpoint {
  messageCount: number;
  authorIntentSnapshot: string;
  messages: ChatMessage[];
  messageLength: number;
  authorIntent: string;
  pendingNotes?: string[];
  activeChapterCard?: ChapterCard | null;
  lockedEntities?: string[];
  recentDailies?: DailiesNote[];
}

/**
 * Persistent Author / Showrunner session on id_slot: 1.
 * Maintains an append-only KV-friendly messages[] history within each Act,
 * routes consult_assistant tool calls to Slot 2, and runs ephemeral 1-pass audits
 * without polluting messages[] with raw QA prompts or diffs.
 */
export class Slot1Session {
  private readonly options: Slot1SessionOptions;
  private readonly authorPrompt: string;
  private readonly auditPrompt: string;
  private get ctxLimit(): number {
    return this.options.ctxLimit ?? this.options.budgets?.current().slotCtx ?? runtimeContextLimit();
  }
  private get compactionWarnTokens(): number {
    return this.options.compactionWarnTokens ?? this.options.budgets?.current().compactionWarnTokens ?? Math.floor(this.ctxLimit * 0.75);
  }
  private get actConsolidateThreshold(): number {
    return this.options.actConsolidateThreshold ?? Math.floor(this.ctxLimit * 0.92);
  }
  private get deskShowrunnerBudget(): number | undefined {
    return this.options.deskShowrunnerBudget ?? this.options.budgets?.current().deskShowrunnerTokens;
  }
  private messages: ChatMessage[];
  private lastReportedTokens = 0;
  private lastCacheHitPct = 0;
  private readonly sessionStartedAt = performance.now();
  private pendingActBreak = false;
  private scenesSinceConsolidation = 0;
  private readonly toolBudgetTokens: number;
  private readonly nonToolBudgetTokens: number;
  private readonly budgetMessage: string;
  /** Harness notes awaiting the next user turn, so messages[] keeps alternating roles. */
  private pendingNotes: string[];
  private activeChapterCard: ChapterCard | null = null;
  private lockedEntities = new Set<string>();
  private recentDailies: DailiesNote[] = [];
  private readonly checkpoints = new Map<string, Slot1Checkpoint>();
  private readonly backgroundEvolutions = new Set<Promise<string>>();

  private readonly repoId: string | undefined;

  constructor(options: Slot1SessionOptions) {
    this.options = options;
    if (options.stateDir) reconcileStoryState(options.stateDir, path.basename(options.repoDir), options.repoDir);
    this.repoId = readRepoId(options.repoDir);
    this.authorPrompt = loadPrompt('slot1_author', options.promptsDir);
    this.auditPrompt = loadPrompt('slot1_audit', options.promptsDir);
    this.toolBudgetTokens = options.toolBudgetTokens ?? 384;
    this.nonToolBudgetTokens = options.nonToolBudgetTokens ?? 0;
    this.budgetMessage = options.budgetMessage ?? DEFAULT_BUDGET_MESSAGE;
    this.pendingNotes = this.loadPendingNotes();
    this.loadRuntimeExtras();
    this.messages = this.loadMessages() ?? this.buildInitialMessages();
    if (runGit(options.repoDir, ['rev-parse', '--verify', 'refs/tags/unit_00']).exitCode === 0 && !this.loadCheckpoint('unit_00')) {
      this.checkpoint('unit_00');
    }
    this.persistMessages();
  }

  getActiveChapterCard(): ChapterCard | null {
    return this.activeChapterCard;
  }

  getLockedEntities(): Set<string> {
    return new Set(this.lockedEntities);
  }

  setLockedEntities(slugs: string[]): void {
    this.lockedEntities = new Set(slugs.map((s) => s.trim()).filter(Boolean));
    this.persistMessages();
  }

  unlockEntities(slugs: string[]): void {
    let changed = false;
    for (const raw of slugs) {
      const slug = raw.trim();
      if (this.lockedEntities.delete(slug)) changed = true;
    }
    if (changed) this.persistMessages();
  }

  recordDailies(note: DailiesNote): void {
    this.recentDailies = [...this.recentDailies.slice(-4), note];
    this.persistMessages();
  }

  getRecentDailies(): readonly DailiesNote[] {
    return this.recentDailies;
  }

  clearActiveChapterCard(): void {
    this.activeChapterCard = null;
    this.persistMessages();
  }

  addVaultGuardrail(note: string): void {
    const trimmed = note.trim();
    if (!trimmed || !this.activeChapterCard) return;
    if (!this.activeChapterCard.vault_guardrails.includes(trimmed)) {
      this.activeChapterCard = {
        ...this.activeChapterCard,
        vault_guardrails: [...this.activeChapterCard.vault_guardrails, trimmed],
      };
      this.persistMessages();
    }
  }

  /**
   * Anchor context, by priority: intent and showrunner desk, then the entity and archive
   * indexes, then recent prose in whatever room is left below the compaction warn line.
   */
  private buildInitialMessages(extraRecap?: string | string[]): ChatMessage[] {
    const intentPath = path.join(this.options.repoDir, 'author_intent.md');
    const authorIntent = fs.existsSync(intentPath)
      ? readTextNormalized(intentPath).trim()
      : '# Author Intent\n(not yet set)';

    const initContextParts = ['## Author Intent', authorIntent];
    const showrunnerPath = path.join(this.options.repoDir, 'desk_showrunner.md');
    if (fs.existsSync(showrunnerPath)) {
      const showrunner = expandDesk(this.options.repoDir, 'desk_showrunner.md', {
        budgetTokens: this.deskShowrunnerBudget,
        audience: 'showrunner',
        omitOverflow: true,
        // The repo map below renders every index, so a desk pointer to one would repeat it.
        exclude: (pointer) => /^\[\[(?:entities|archives\/[^/\]]+)\/INDEX\.md[\]#]/.test(pointer),
      });
      const desk = showrunner.items
        .map((item) => {
          const content = stripTierBForVault(item.content);
          if (item.resolvedPointer === '(note)') return content;
          const header = `### ${item.resolvedPointer}${item.sticky ? ` | sticky: ${item.sticky}` : ''}`;
          return content ? `${header}\n${content}` : header;
        });
      if (showrunner.omitted.length > 0) {
        desk.push([OMITTED_HEADING, ...showrunner.omitted.map((item) => `- ${item.resolvedPointer}`)].join('\n'));
      }
      initContextParts.push('', '## Showrunner Desk', desk.join('\n\n').trim());
      if (!showrunner.ok) {
        // The per-item cost table would spend the tokens just saved; one line says what happened.
        const warnings = showrunner.errors.map((error) => error.startsWith('[DESK_BUDGET_EXCEEDED]') ? error.split(' Item costs:')[0]! : error);
        initContextParts.push('', '### Showrunner Desk Expansion Warnings', warnings.map((error) => `- ${error}`).join('\n'));
      }
    }

    const room = this.compactionWarnTokens - countTokens([this.authorPrompt, ...initContextParts].join('\n'));
    const repoMap = this.buildRepoMap(room);
    const recap = this.buildRecap(room - countTokens(repoMap), extraRecap);
    if (recap) initContextParts.push('', '## Recent Published Units', recap);
    initContextParts.push('', repoMap);
    initContextParts.push(formatRuntimeMeter({ ctxTokens: countTokens(initContextParts.join('\n')), ctxLimit: this.ctxLimit, cacheHitPct: 0, elapsedMs: 0 }));

    return [
      { role: 'system', content: this.authorPrompt },
      { role: 'user', content: initContextParts.join('\n') },
      { role: 'assistant', content: 'Understood. Author session anchored and ready.' },
    ];
  }

  /** The newest passages that fit, in story order; older ones are dropped first. */
  private buildRecap(budget: number, extraRecap?: string | string[]): string {
    const unitsDir = path.join(this.options.repoDir, 'units');
    const given = [extraRecap ?? []].flat().filter((text) => text.trim());
    const passages = given.length > 0
      ? given.map((text) => ({ text: text.trim(), label: 'an earlier passage' }))
      : sortUnitFilesByNumber(listMarkdownFiles(unitsDir, new Set(['TIMELINE.md', `${GENESIS_UNIT_ID}.md`])))
        .slice(-2)
        .map((file) => ({ text: parseUnitMarkdown(path.basename(file), readTextNormalized(path.join(unitsDir, file))).body, label: `units/${file}` }));
    const kept: string[] = [];
    let first = passages.length;
    while (first > 0 && countTokens([passages[first - 1]!.text, ...kept].join('\n\n')) <= budget) {
      kept.unshift(passages[--first]!.text);
    }
    return [
      ...passages.slice(0, first).map((passage) => `Omitted (token budget): ${passage.label}; use consult_assistant.`),
      ...kept,
    ].join('\n\n');
  }

  /**
   * What exists on disk: archive paths, the entity index, then every archive's semantic index.
   * Indexes have a reserved share and are shortened to it, never dropped.
   */
  private buildRepoMap(budget: number): string {
    const { repoDir } = this.options;
    const parts = [['## Archives', ...formatArchiveListing(repoDir)].join('\n')];
    // Never evicted: off-stage entities are on neither desk, so this is how Slot 1 knows they exist.
    const entityIndex = path.join(repoDir, 'entities', 'INDEX.md');
    if (fs.existsSync(entityIndex)) parts.push(`## Entity Index\n${readTextNormalized(entityIndex).trim()}`);
    const archiveRoot = path.join(repoDir, 'archives');
    const indexes = !fs.existsSync(archiveRoot) ? [] : fs.readdirSync(archiveRoot).sort()
      .filter((name) => fs.existsSync(path.join(archiveRoot, name, 'INDEX.md')));
    let room = Math.max(budget - countTokens(parts.join('\n\n')), Math.floor(this.ctxLimit * INDEX_RESERVE_RATIO));
    indexes.forEach((name, i) => {
      const rel = `archives/${name}/INDEX.md`;
      const titles = indexTitles(readTextNormalized(path.join(archiveRoot, name, 'INDEX.md')));
      const block = `## Sections: archives/${name}\n${fitIndex(titles, rel, Math.floor(room / (indexes.length - i)))}`;
      room -= countTokens(block);
      parts.push(block);
    });
    return parts.join('\n\n');
  }

  getPendingNotes(): readonly string[] {
    return this.pendingNotes;
  }

  getMessages(): readonly ChatMessage[] {
    return this.messages;
  }

  checkpoint(unitTag: string): void {
    if (unitTag !== GENESIS_UNIT_ID) this.scenesSinceConsolidation += 1;
    const intentPath = path.join(this.options.repoDir, 'author_intent.md');
    const authorIntentSnapshot = fs.existsSync(intentPath) ? readTextNormalized(intentPath) : '# Author Intent\n';
    this.checkpoints.set(unitTag, {
      messageCount: this.messages.length,
      authorIntentSnapshot,
      messages: structuredClone(this.messages),
      messageLength: this.messages.length,
      authorIntent: authorIntentSnapshot,
      pendingNotes: [...this.pendingNotes],
      activeChapterCard: this.activeChapterCard ? structuredClone(this.activeChapterCard) : null,
      lockedEntities: [...this.lockedEntities],
      recentDailies: structuredClone(this.recentDailies),
    });
    this.persistCheckpoints();
  }

  truncateToCheckpoint(unitTag: string): void {
    const checkpoint = this.checkpoints.get(unitTag) ?? this.loadCheckpoint(unitTag);
    if (!checkpoint) throw new Error(`No Slot 1 checkpoint exists for ${unitTag}.`);
    this.messages = structuredClone(checkpoint.messages);
    this.pendingNotes = [...(checkpoint.pendingNotes ?? [])];
    this.activeChapterCard = checkpoint.activeChapterCard ? structuredClone(checkpoint.activeChapterCard) : null;
    if (checkpoint.lockedEntities) this.lockedEntities = new Set(checkpoint.lockedEntities);
    if (checkpoint.recentDailies) this.recentDailies = structuredClone(checkpoint.recentDailies);
    const targetNumber = Number(unitTag.match(/\d+/)?.[0] ?? Number.MAX_SAFE_INTEGER);
    for (const key of this.checkpoints.keys()) {
      const keyNumber = Number(key.match(/\d+/)?.[0] ?? Number.MAX_SAFE_INTEGER);
      if (keyNumber > targetNumber) this.checkpoints.delete(key);
    }
    const intentPath = path.join(this.options.repoDir, 'author_intent.md');
    writeTextNormalized(intentPath, checkpoint.authorIntentSnapshot ?? checkpoint.authorIntent);
    this.persistCheckpoints();
    this.persistMessages();
  }

  /** False once the repo was deleted or replaced: a retired session must not write into its successor's state. */
  private ownsRepo(): boolean { return readRepoId(this.options.repoDir) === this.repoId; }

  private checkpointFile(): string | undefined {
    return this.options.stateDir ? path.join(this.options.stateDir, `${path.basename(this.options.repoDir)}.json`) : undefined;
  }

  private loadMessages(): ChatMessage[] | undefined {
    const file = this.checkpointFile(); if (!file || !fs.existsSync(file)) return undefined;
    try {
      const value = (JSON.parse(readTextNormalized(file)) as { slot1Messages?: unknown }).slot1Messages;
      if (Array.isArray(value) && value.length >= 3 && value.every((item) => {
        if (!item || typeof item !== 'object') return false;
        const message = item as Record<string, unknown>;
        return ['system', 'user', 'assistant', 'tool'].includes(String(message.role))
          && (typeof message.content === 'string' || message.content === null)
          && (message.tool_calls === undefined || (Array.isArray(message.tool_calls) && message.tool_calls.every((call) => call && typeof call === 'object' && typeof (call as Record<string, unknown>).id === 'string')));
      })) {
        for (let i = value.length - 1; i >= 0; i--) {
          const message = value[i] as Record<string, unknown>;
          if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
          const pending = new Set(message.tool_calls.map((call) => (call as Record<string, unknown>).id));
          for (const later of value.slice(i + 1) as Array<Record<string, unknown>>) if (later.role === 'tool' && typeof later.tool_call_id === 'string') pending.delete(later.tool_call_id);
          if (pending.size) return undefined;
          break;
        }
        return value as ChatMessage[];
      }
    } catch { /* reconstruct from durable story files */ }
    return undefined;
  }

  private loadRuntimeExtras(): void {
    const file = this.checkpointFile();
    if (!file || !fs.existsSync(file)) return;
    try {
      const data = JSON.parse(readTextNormalized(file)) as {
        activeChapterCard?: ChapterCard | null;
        lockedEntities?: string[];
        recentDailies?: DailiesNote[];
        ignition?: { locked_entities?: string[] };
      };
      if (data.activeChapterCard) {
        const parsed = ChapterCardSchema.safeParse(data.activeChapterCard);
        if (parsed.success) this.activeChapterCard = parsed.data;
      }
      const locked = Array.isArray(data.lockedEntities)
        ? data.lockedEntities
        : Array.isArray(data.ignition?.locked_entities)
          ? data.ignition.locked_entities
          : [];
      this.lockedEntities = new Set(locked.filter((s): s is string => typeof s === 'string'));
      if (Array.isArray(data.recentDailies)) {
        this.recentDailies = data.recentDailies;
      }
    } catch { /* ignore corrupt runtime extras */ }
  }

  private persistMessages(): void {
    const file = this.checkpointFile(); if (!file || !this.ownsRepo()) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let state: Record<string, unknown> = {};
    try { if (fs.existsSync(file)) state = JSON.parse(readTextNormalized(file)) as Record<string, unknown>; } catch { /* replace corrupt runtime state */ }
    writeTextNormalized(file, JSON.stringify({
      ...state,
      repoId: this.repoId,
      slot1Messages: this.messages,
      slot1PendingNotes: this.pendingNotes,
      activeChapterCard: this.activeChapterCard,
      lockedEntities: [...this.lockedEntities],
      recentDailies: this.recentDailies,
    }, null, 2) + '\n');
  }

  private loadPendingNotes(): string[] {
    const file = this.checkpointFile(); if (!file || !fs.existsSync(file)) return [];
    try {
      const value = (JSON.parse(readTextNormalized(file)) as { slot1PendingNotes?: unknown }).slot1PendingNotes;
      return Array.isArray(value) ? value.filter((note): note is string => typeof note === 'string') : [];
    } catch { return []; }
  }

  private bufferNote(note: string): void { this.pendingNotes.push(note); this.persistMessages(); }

  /** Sends pending notes at the head of a new user turn. */
  private appendTurnRequest(content: string): { message: ChatMessage; notes: string[] } {
    const notes = this.pendingNotes;
    this.pendingNotes = [];
    return { message: this.appendMeteredUser([...notes, content].join('\n\n')), notes };
  }

  /** Drops a failed turn (request and any tool rounds) and keeps its notes pending. */
  private rollbackTurn(turn: { message: ChatMessage; notes: string[] }): void {
    const index = this.messages.indexOf(turn.message);
    if (index < 0) return;
    this.messages.splice(index);
    this.pendingNotes = [...turn.notes, ...this.pendingNotes];
    this.persistMessages();
  }

  private pushMessage(message: ChatMessage): void { this.messages.push(message); this.persistMessages(); }

  private persistCheckpoints(): void {
    const file = this.checkpointFile();
    if (!file || !this.ownsRepo()) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let state: Record<string, unknown> = {};
    if (fs.existsSync(file)) {
      try { state = JSON.parse(readTextNormalized(file)) as Record<string, unknown>; } catch { /* replace corrupt state */ }
    }
    fs.writeFileSync(file, JSON.stringify({ ...state, repoId: this.repoId, checkpoints: Object.fromEntries(this.checkpoints) }, null, 2));
  }

  private loadCheckpoint(unitTag: string): Slot1Checkpoint | undefined {
    const file = this.checkpointFile();
    if (!file || !fs.existsSync(file)) return undefined;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { checkpoints?: Record<string, Slot1Checkpoint> };
      const checkpoint = data.checkpoints?.[unitTag];
      if (checkpoint) this.checkpoints.set(unitTag, checkpoint);
      return checkpoint;
    } catch { return undefined; }
  }

  async evolveMacroplot(recentTurnsSummary: string, deskDelta?: string, signal?: AbortSignal): Promise<string> {
    const task = this.runMacroplotEvolution(recentTurnsSummary, deskDelta, signal);
    this.backgroundEvolutions.add(task);
    void task.then(
      () => this.backgroundEvolutions.delete(task),
      () => this.backgroundEvolutions.delete(task)
    );
    return task;
  }

  async preemptBackgroundAndWait(): Promise<void> {
    this.preemptBackground();
    while (this.backgroundEvolutions.size > 0) {
      await Promise.allSettled([...this.backgroundEvolutions]);
    }
  }

  private async runMacroplotEvolution(recentTurnsSummary: string, deskDelta?: string, signal?: AbortSignal): Promise<string> {
    const compassPath = path.join(this.options.repoDir, 'macro_compass.md');
    const previous = fs.existsSync(compassPath) ? readTextNormalized(compassPath) : '## Macro Compass\n(no active macro guidance)\n';
    const request = [
      loadPrompt('slot1_macro_evolve', this.options.promptsDir),
      '### Current Macro Compass', previous, '### Recent Turns', recentTurnsSummary,
      deskDelta ? `### Slot 2 Desk Delta\n${deskDelta}` : '',
    ].filter(Boolean).join('\n\n');
    const turn = this.appendTurnRequest(request);
    let res;
    try {
      for (let round = 0; round < 4; round++) {
        res = await this.options.scheduler.run({ role: 'showrunner', priority: 'LOW', signal }, (slotSignal, physicalSlotId) =>
          this.options.client.chatCompletions({
            id_slot: physicalSlotId,
            cache_prompt: true,
            temperature: this.options.temperature ?? 0.5,
            reasoning_budget_tokens: this.toolBudgetTokens,
            ...(this.toolBudgetTokens > 0 ? { reasoning_budget_message: this.budgetMessage } : {}),
            tools: [CONSULT_ASSISTANT_TOOL],
            messages: this.messages,
            signal: slotSignal,
            traceMeta: {
              storyId: path.basename(this.options.repoDir),
              phase: 'slot1_macro_evolve',
            },
          }));
        if (!res.tool_calls.length) break;
        this.pushMessage({ role: 'assistant', content: res.content || null, tool_calls: res.tool_calls });
        for (const call of res.tool_calls) {
          let content: string;
          if (call.function.name !== 'consult_assistant') {
            content = `Unknown tool \"${call.function.name}\". Only consult_assistant is permitted.`;
          } else {
            try {
              const args = JSON.parse(call.function.arguments || '{}') as { request?: string; need?: string; verbatim?: boolean };
              content = (await this.options.slot2Service.consultAssistant(this.options.repoDir, {
                request: args.request ?? '', need: args.need ?? '', verbatim: args.verbatim, priority: 'HIGH', signal,
              })).brief;
            } catch (error) { content = `consult_assistant error: ${(error as Error).message}`; }
          }
          this.pushMessage({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: this.meterToolReply(content) });
        }
        if (round === 3) throw new Error('Slot1Session.evolveMacroplot exceeded maximum consult_assistant rounds.');
      }
      if (!res) throw new Error('Slot1Session.evolveMacroplot did not receive a response.');
    } catch (error) {
      this.rollbackTurn(turn);
      throw error;
    }
    this.recordTimings(res.timings);
    this.pushMessage({ role: 'assistant', content: res.content });
    const match = res.content.match(/## Macro Compass[\s\S]*?(?=\n## |$)/);
    const compass = match?.[0]?.trim() ?? `## Macro Compass\n${res.content.trim()}`;
    writeTextNormalized(compassPath, compass + '\n');
    return compass;
  }

  private nonToolReasoning(override?: string) {
    const budget = override === undefined ? this.nonToolBudgetTokens : Number(override);
    return {
      reasoning_budget_tokens: budget,
      ...(budget > 0 ? { reasoning_budget_message: this.budgetMessage } : {}),
    };
  }

  appendSteering(message: string): void { this.bufferNote(message); }
  preemptBackground(): number { return this.options.scheduler.preemptLow('showrunner'); }

  async verifyLiveTurn(text: string, worldFacts: string, signal?: AbortSignal): Promise<{ valid: boolean; reason: string }> {
    const res = await this.options.scheduler.run({ role: 'assistant', priority: 'HIGH', signal }, (slotSignal, physicalSlotId) => this.options.client.chatCompletions({
      id_slot: physicalSlotId, cache_prompt: true, temperature: 0,
      ...this.nonToolReasoning(),
      response_format: { type: 'json_schema', json_schema: { name: 'turn_gate', strict: true, schema: { type: 'object', properties: { valid: { type: 'boolean' }, reason: { type: 'string' } }, required: ['valid', 'reason'] } } },
      messages: [
        { role: 'system', content: loadPrompt('slot2_turn_gate', this.options.promptsDir) },
        { role: 'user', content: `World facts:\n${worldFacts}\n\nLive passage:\n${text}` },
      ], signal: slotSignal,
      traceMeta: {
        storyId: path.basename(this.options.repoDir),
        phase: 'slot1_turn_gate',
      },
    }));
    return TurnGateSchema.parse(extractJsonPayload(res.content));
  }

  estimateMessageTokens(): number {
    const localCount = countTokens(
      this.messages.map((m) => `${m.role}: ${m.content ?? ''}`).join('\n')
    );
    return Math.max(this.lastReportedTokens, localCount);
  }

  private recordTimings(timings?: LlamaTimings): void {
    if (!timings) return;
    const promptN = typeof timings.prompt_n === 'number' ? timings.prompt_n : 0;
    const cacheN = typeof timings.cache_n === 'number' ? timings.cache_n : 0;
    const promptTotal = promptN + cacheN;
    this.lastCacheHitPct = promptTotal > 0 ? (cacheN / promptTotal) * 100 : this.lastCacheHitPct;
    // Exclude predicted_n so discarded <thought> tokens never inflate Slot 1's context estimate.
    if (promptTotal > 0) {
      this.lastReportedTokens = promptTotal;
    }
  }

  private contextPercent(): number { return (this.estimateMessageTokens() / this.ctxLimit) * 100; }

  private meterLine(ctxTokens: number): string {
    const notice =
      ctxTokens >= this.compactionWarnTokens
        ? 'ctx high: consolidate author_intent.md when convenient'
        : undefined;
    return formatRuntimeMeter({
      ctxTokens,
      ctxLimit: this.ctxLimit,
      cacheHitPct: this.lastCacheHitPct,
      elapsedMs: performance.now() - this.sessionStartedAt,
      notice,
    });
  }

  private appendMeteredUser(content: string): ChatMessage {
    const ctxTokens = this.estimateMessageTokens();
    const message: ChatMessage = { role: 'user', content: `${content}\n${this.meterLine(ctxTokens)}` };
    this.pushMessage(message);
    return message;
  }

  private meterToolReply(content: string): string {
    return `${content}\n${this.meterLine(this.estimateMessageTokens())}`;
  }

  private readNarrativeProfile(): Partial<NarrativeProfile> | undefined {
    const provided = this.options.getNarrativeProfile?.();
    if (provided) return provided;
    const profilePath = path.join(this.options.repoDir, 'narrative_profile.yaml');
    if (!fs.existsSync(profilePath)) return undefined;
    try {
      const parsed = YAML.parse(readTextNormalized(profilePath));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Partial<NarrativeProfile>;
      }
    } catch { /* ignore unreadable profile */ }
    return undefined;
  }

  private getBeatQueueConfig(): { maxBeats: number; chapterMarkers: boolean } {
    const profile = this.readNarrativeProfile();
    const rawMax = typeof profile?.beat_queue_max === 'number' ? Math.floor(profile.beat_queue_max) : 3;
    const maxBeats = Math.max(1, Math.min(12, rawMax));
    const chapterMarkers = profile?.chapter_markers === true;
    return { maxBeats, chapterMarkers };
  }

  /**
   * Appends a beat-planning request to Slot 1's persistent session, handles any
   * consult_assistant tool calls via Slot 2, and returns a 1..maxBeats unit BeatQueue.
   */
async draftArcBeats(
    deskDelta?: string,
    direction?: string,
    signal?: AbortSignal
  ): Promise<{ queue: BeatQueue; timings?: LlamaTimings; consultCount: number }> {
    const { maxBeats, chapterMarkers } = this.getBeatQueueConfig();
    const latest = this.latestUnitBody(); // <-- move here

    const promptParts: string[] = [
      `Draft the next 1 to ${maxBeats} unit Beat Queue (\`ordering\`, \`beats\`, \`canon_locks\`) as JSON.`,
      'Plan one coherent dramatic sequence within that cap; stop shorter before major phase shifts or uncertain turning points so you can consult canon first.',
      chapterMarkers
        ? [
            'Chapter markers are enabled (`chapter_title` field on a beat object):',
            !latest
              ? '- This is the opening of the story: the FIRST beat MUST include `chapter_title` (e.g. "Chapter 1: Low-Level Ruins").'
              : '- Set `chapter_title` ONLY on a beat that opens a new chapter or major dramatic section; omit it on continuing beats inside the same chapter.',
            '- Required shape when starting a chapter: `{ "beat_id": "...", "chapter_title": "Chapter 1: ...", "summary": "...", "canon_locks": [...] }`.',
          ].join('\n')
        : 'Omit `chapter_title` from all beats.',
      'If a planned beat touches an upcoming phase, mechanic, location, or character not already expanded on your desk, call consult_assistant first instead of guessing.',
    ];
    if (deskDelta && deskDelta.trim().length > 0) {
      promptParts.push('', '### Latest Archive Desk Delta', deskDelta.trim());
    }
    if (this.recentDailies.length > 0) {
      promptParts.push(
        '',
        '### Recent Dailies',
        this.recentDailies
          .slice(-3)
          .map((d) => `- [${d.unit_id}] ${d.delta}${d.pushback ? ` (pushback: ${d.pushback})` : ''}`)
          .join('\n')
      );
    }
    if (direction && direction.trim().length > 0) {
      promptParts.push('', '### Author/Reader Direction', direction.trim());
    }

    const excerpt = latest
      ? `\n\n### Closing Lines of the Latest Unit (continue from this live moment; do not skip past it)\n${closingExcerpt(latest)}`
      : '';

    const turn = this.appendTurnRequest(promptParts.join('\n') + excerpt);
    try {
      const drafted = await this.completeBeatDraft(maxBeats, signal);
      // The excerpt is for this draft only: drop it so prose never piles up in the session.
      if (excerpt) {
        turn.message.content = turn.message.content!.replace(excerpt, () => '');
        this.persistMessages();
      }
      return drafted;
    } catch (error) {
      this.rollbackTurn(turn);
      throw error;
    }
  }

  private latestUnitBody(): string | undefined {
    const dir = path.join(this.options.repoDir, 'units');
    const file = sortUnitFilesByNumber(listMarkdownFiles(dir, new Set(['TIMELINE.md']))).at(-1);
    if (!file || file === `${GENESIS_UNIT_ID}.md`) return undefined;
    try {
      return parseUnitMarkdown(file, readTextNormalized(path.join(dir, file))).body.trim();
    } catch {
      return undefined;
    }
  }

  private async completeBeatDraft(
    maxBeats: number,
    signal?: AbortSignal
  ): Promise<{ queue: BeatQueue; timings?: LlamaTimings; consultCount: number }> {
    let consultCount = 0;
    let lastTimings: LlamaTimings | undefined;

    for (let round = 0; round < 6; round++) {
      const res = await this.options.scheduler.run(
        { role: 'showrunner', priority: 'HIGH', signal },
        (slotSignal, physicalSlotId) =>
          this.options.client.chatCompletions({
            id_slot: physicalSlotId,
            cache_prompt: true,
            temperature: this.options.temperature ?? 0.5,
            reasoning_budget_tokens: this.toolBudgetTokens,
            ...(this.toolBudgetTokens > 0 ? { reasoning_budget_message: this.budgetMessage } : {}),
            tools: [CONSULT_ASSISTANT_TOOL],
            // llama.cpp rejects combining json_schema response_format with tools.
            // The prompt requests JSON and BeatQueueSchema validates it locally.
            messages: this.messages,
            signal: slotSignal,
            traceMeta: {
              storyId: path.basename(this.options.repoDir),
              phase: 'slot1_draft_beats',
            },
          })
      );

      lastTimings = res.timings;
      this.recordTimings(res.timings);
      const hasActBreakMarker = res.content.includes('[[ACT_BREAK_READY]]');
      const responseContent = res.content.replace(/\s*\[\[ACT_BREAK_READY\]\]\s*/g, '\n').trim();
      if (hasActBreakMarker && this.contextPercent() >= 65) this.pendingActBreak = true;

      if (res.tool_calls.length > 0) {
        this.pushMessage({
          role: 'assistant',
          content: responseContent.length > 0 ? responseContent : null,
          tool_calls: res.tool_calls,
        });

        for (const tc of res.tool_calls) {
          consultCount++;
          let toolResult: string;
          if (tc.function.name === 'consult_assistant') {
            try {
              const args = JSON.parse(tc.function.arguments || '{}') as {
                request?: string;
                need?: string;
                verbatim?: boolean;
              };
              const consultRes = await this.options.slot2Service.consultAssistant(
                this.options.repoDir,
                {
                  request: args.request ?? '',
                  need: args.need ?? '',
                  verbatim: args.verbatim,
                  priority: 'HIGH',
                  signal,
                }
              );
              toolResult = consultRes.brief;
            } catch (err) {
              toolResult = `consult_assistant error: ${(err as Error).message}`;
            }
          } else {
            toolResult = `Unknown tool "${tc.function.name}". Only consult_assistant is permitted.`;
          }

          this.pushMessage({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: this.meterToolReply(toolResult),
          });
        }
        continue;
      }

      try {
        const parsed = await this.parseOrPromoteDraft(responseContent, maxBeats, signal);
        return { queue: parsed, timings: lastTimings, consultCount };
      } catch {
        // Some model responses need a tool-free constrained formatting pass.
      }

      this.pushMessage({ role: 'assistant', content: responseContent });
      this.appendMeteredUser('Now return the final Chapter Card or Beat Queue as JSON matching the requested schema. Do not call tools.');
      const finalRes = await this.options.scheduler.run(
        { role: 'showrunner', priority: 'HIGH', signal },
        (slotSignal, physicalSlotId) =>
          this.options.client.chatCompletions({
            id_slot: physicalSlotId,
            cache_prompt: true,
            temperature: this.options.temperature ?? 0.5,
            reasoning_budget_tokens: this.toolBudgetTokens,
            ...(this.toolBudgetTokens > 0 ? { reasoning_budget_message: this.budgetMessage } : {}),
            // Keep the same tool definition as the first planning call so llama.cpp
            // can reuse Slot 1's exact prompt prefix. JSON is validated locally.
            tools: [CONSULT_ASSISTANT_TOOL],
            messages: this.messages,
            signal: slotSignal,
            traceMeta: {
              storyId: path.basename(this.options.repoDir),
              phase: 'slot1_draft_beats',
            },
          })
      );
      lastTimings = finalRes.timings;
      this.recordTimings(finalRes.timings);
      const hasActBreak = finalRes.content.includes('[[ACT_BREAK_READY]]');
      const cleanContent = finalRes.content.replace(/\s*\[\[ACT_BREAK_READY\]\]\s*/g, '\n').trim();
      if (hasActBreak && this.contextPercent() >= 65) this.pendingActBreak = true;
      const parsed = await this.parseOrPromoteDraft(cleanContent, maxBeats, signal);
      return { queue: parsed, timings: lastTimings, consultCount };
    }

    throw new Error('Slot1Session.draftArcBeats exceeded maximum consult_assistant rounds.');
  }

  private async parseOrPromoteDraft(rawContent: string, maxBeats: number, signal?: AbortSignal): Promise<BeatQueue> {
    const rawJson = extractJsonPayload(rawContent);
    const cardParsed = ChapterCardSchema.safeParse(rawJson);
    if (!cardParsed.success) {
      const queue = parseBeatQueue(rawContent, maxBeats);
      this.pushMessage({ role: 'assistant', content: rawContent });
      return queue;
    }

    let card = cardParsed.data;
    this.pushMessage({ role: 'assistant', content: rawContent });

    if (card.chapter_unlocks.length > 0) {
      this.unlockEntities(card.chapter_unlocks);
    }

    if (card.lookup_needed && card.lookup_needed.length > 0) {
      try {
        const lookup = await this.options.slot2Service.consultAssistant(this.options.repoDir, {
          request: card.lookup_needed.join(', '),
          need: 'Chapter Card lookup_needed',
          priority: 'HIGH',
          signal,
        });
        this.bufferNote(`[Chapter Lookup: ${lookup.brief}]`);
      } catch {
        // Non-fatal: continue with available context.
      }
    }

    const leaks = checkHorizonLeaks(card, this.lockedEntities);
    if (leaks.length > 0) {
      this.appendMeteredUser(
        [
          'Pre-flight leak check failed. Rewrite the Chapter Card JSON translating locked entities or vault guardrails into playable present-tense direction without naming them:',
          ...leaks.map((l) => `- ${l}`),
        ].join('\n')
      );
      const rewriteRes = await this.options.scheduler.run(
        { role: 'showrunner', priority: 'HIGH', signal },
        (slotSignal, physicalSlotId) =>
          this.options.client.chatCompletions({
            id_slot: physicalSlotId,
            cache_prompt: true,
            temperature: this.options.temperature ?? 0.4,
            reasoning_budget_tokens: this.toolBudgetTokens,
            ...(this.toolBudgetTokens > 0 ? { reasoning_budget_message: this.budgetMessage } : {}),
            tools: [CONSULT_ASSISTANT_TOOL],
            messages: this.messages,
            signal: slotSignal,
            traceMeta: {
              storyId: path.basename(this.options.repoDir),
              phase: 'slot1_draft_beats_rewrite',
            },
          })
      );
      this.recordTimings(rewriteRes.timings);
      const cleanRewrite = rewriteRes.content.replace(/\s*\[\[ACT_BREAK_READY\]\]\s*/g, '\n').trim();
      const reparsed = ChapterCardSchema.safeParse(extractJsonPayload(cleanRewrite));
      if (reparsed.success) {
        card = reparsed.data;
        this.pushMessage({ role: 'assistant', content: cleanRewrite });
      }
    }

    this.activeChapterCard = card;
    this.persistMessages();
    return chapterCardToBeatQueue(card, maxBeats);
  }

  /**
   * Builds the audit's user message from disk, independent of this.messages. The beats,
   * rules, and draft are always sent; canon files are added while they fit the slot.
   */
  private async buildAuditRequest(
    unitId: string,
    draft: string,
    activeBeats: Beat[],
    rules?: AuditRules
  ): Promise<string> {
    const { repoDir } = this.options;
    const card = this.activeChapterCard;
    const task = [
      '### Active Beats',
      JSON.stringify(activeBeats, null, 2),
      ...(card && card.vault_guardrails.length > 0
        ? ['', '### Vault Guardrails (must not leak)', ...card.vault_guardrails.map((g) => `- ${g}`)]
        : []),
      ...(rules?.world_constraints !== undefined
        ? ['', '### World Constraints', JSON.stringify(rules.world_constraints, null, 2)]
        : []),
      ...(rules?.narrative_profile !== undefined
        ? ['', '### Narrative Profile', JSON.stringify(rules.narrative_profile, null, 2)]
        : []),
      '',
      `### Unit "${unitId}" Prose`,
      draft,
    ].join('\n');

    const limits = await this.options.budgets?.refresh();
    const slotCtx = Math.min(
      this.ctxLimit,
      limits?.slotCtx ?? await fetchSlotCtx(this.options.client, undefined, undefined, this.options.budgetSlots)
    );
    const canon = createPreload(derivePreloadBudget(slotCtx, `${this.auditPrompt}\n${task}`));

    const stage = expandDesk(repoDir, 'desk_stage.md', limits?.deskStageTokens);
    if (stage.expandedText.trim()) {
      canon.add(`### Stage Desk\n${stage.expandedText.trim()}`, 'Omitted: Stage Desk (exceeds token budget).');
    }
    if (!card) {
      const intentPath = path.join(repoDir, 'author_intent.md');
      if (fs.existsSync(intentPath)) {
        canon.add(`### Author Intent\n${readTextNormalized(intentPath).trim()}`, 'Omitted: author_intent.md (exceeds token budget).');
      }
      const staged = new Set(stage.items.map((item) => item.resolvedPointer));
      for (const item of expandDesk(repoDir, 'desk_showrunner.md', this.deskShowrunnerBudget).items) {
        if (item.pointer !== '(note)' && staged.has(item.resolvedPointer)) continue;
        const label = item.pointer === '(note)' ? 'note' : item.resolvedPointer;
        canon.add(`### Showrunner Canon ${label}\n${item.content}`, `Omitted: ${label} (exceeds token budget).`);
      }
    }

    return [canon.text(), task].filter(Boolean).join('\n\n');
  }

  /**
   * Executes a single-pass ephemeral unit audit + Story Hook harvest without leaving
   * the raw audit prompt or patch diffs inside Slot 1's persistent messages[].
   */
  async auditAndHarvest(
    unitId: string,
    stagedOrLiveText: string,
    activeBeats: Beat[],
    signal?: AbortSignal,
    rules?: AuditRules
  ): Promise<{ verdict: AuditVerdict; timings?: LlamaTimings }> {
    const auditMessages: ChatMessage[] = [
      { role: 'system', content: this.auditPrompt },
      { role: 'user', content: await this.buildAuditRequest(unitId, stagedOrLiveText, activeBeats, rules) },
    ];

    const res = await this.options.scheduler.run(
      { role: 'assistant', priority: 'HIGH', signal },
      (slotSignal, physicalSlotId) =>
        this.options.client.chatCompletions({
          id_slot: physicalSlotId,
          cache_prompt: true,
          temperature: 0.1,
          ...this.nonToolReasoning(process.env.SLOT1_AUDIT_REASONING_BUDGET_TOKENS ?? process.env.SLOT1_AUDIT_REASONING_BUDGET),
          response_format: this.activeChapterCard ? SLIM_AUDIT_RESPONSE_FORMAT : AUDIT_RESPONSE_FORMAT,
          messages: auditMessages,
          signal: slotSignal,
          traceMeta: {
            storyId: path.basename(this.options.repoDir),
            phase: 'slot1_audit',
            unitId,
          },
        })
    );

    const rawJson = extractJsonPayload(res.content);
    const slimParsed = SlimAuditResultSchema.safeParse(rawJson);
    let verdict: AuditVerdict;
    if (slimParsed.success) {
      const slim = slimParsed.data;
      if (slim.act_break_ready && this.contextPercent() >= 65) {
        this.pendingActBreak = true;
      }
      verdict = {
        verdict: slim.verdict,
        patches: slim.patches.map((p) => ({
          old_text: p.find,
          new_text: p.replace,
          reason: slim.lock_violations[0] ?? slim.vault_leaks[0] ?? slim.absent_cast_violations[0] ?? 'Audit patch',
        })),
        completed_beats: slim.delivered_beat_ids,
        hooks_kept: slim.hooks_spotted,
        delta_summary: slim.delta_summary,
        continuity_diverged: slim.continuity_diverged,
        scene_job_delivered: slim.scene_job_delivered,
        vault_leaks: slim.vault_leaks,
        absent_cast_violations: slim.absent_cast_violations,
        lock_violations: slim.lock_violations,
        act_break_ready: slim.act_break_ready,
      };
    } else {
      verdict = AuditVerdictSchema.parse(rawJson);
    }

    // Buffer only the concise approval summary; the raw audit prompt and diffs stay ephemeral.
    const delivered =
      verdict.completed_beats.length > 0 ? verdict.completed_beats.join(', ') : 'none';
    const hooks = verdict.hooks_kept.length > 0 ? verdict.hooks_kept.join('; ') : 'none';
    this.scenesSinceConsolidation += 1;
    this.bufferNote(`[Unit ${unitId} Approved | Delivered beats: ${delivered} | Hooks kept: ${hooks}]`);

    return { verdict, timings: res.timings };
  }

  shouldConsolidateAct(): boolean {
    const tokensBefore = this.estimateMessageTokens();
    const naturalBreak = this.pendingActBreak && this.contextPercent() >= 65;
    if (tokensBefore < this.actConsolidateThreshold && !naturalBreak) return false;
    if (this.scenesSinceConsolidation >= 1) return true;
    // Right after an anchor, a rebuild only helps if the session itself grew: the desks come back with it.
    const anchor = countTokens(this.messages.slice(0, 3).map((m) => `${m.role}: ${m.content ?? ''}`).join('\n'));
    return tokensBefore >= this.ctxLimit || tokensBefore - anchor >= this.actConsolidateThreshold / 2;
  }

  /**
   * The same thinking switch as planning turns: flipping it changes the system prefix of some
   * templates (Gemma's <|think|>) and throws away Slot 1's KV cache.
   */
  private consolidateReasoning() {
    if (this.toolBudgetTokens === -1) return {};
    if (this.toolBudgetTokens === 0) return { reasoning_budget_tokens: 0 };
    return { reasoning_budget_tokens: CONSOLIDATE_BUDGET_TOKENS, reasoning_budget_message: this.budgetMessage };
  }

  /**
   * Consolidates long-running Slot 1 session into author_intent.md when token usage
   * crosses actConsolidateThreshold, then resets messages[] keeping author_intent.md + last 2 units.
   */
  async consolidateAct(
    repoDir: string,
    signal?: AbortSignal
  ): Promise<{ consolidated: boolean; tokensBefore: number }> {
    const tokensBefore = this.estimateMessageTokens();
    const naturalBreak = this.pendingActBreak && this.contextPercent() >= 65;
    if (tokensBefore < this.actConsolidateThreshold && !naturalBreak) {
      return { consolidated: false, tokensBefore };
    }

    const consolidateReq: ChatMessage = {
      role: 'user',
      content: `${[...this.pendingNotes, loadPrompt('slot1_act_consolidate', this.options.promptsDir)].join('\n\n')}\n${formatRuntimeMeter({ ctxTokens: tokensBefore, ctxLimit: this.ctxLimit, cacheHitPct: this.lastCacheHitPct, elapsedMs: performance.now() - this.sessionStartedAt })}`,
    };

    const res = await this.options.scheduler.run(
      { role: 'showrunner', priority: 'NORMAL', signal },
      (slotSignal, physicalSlotId) =>
        this.options.client.chatCompletions({
          id_slot: physicalSlotId,
          cache_prompt: true,
          temperature: 0.3,
          ...this.consolidateReasoning(),
          // Tool definitions are part of the prompt prefix too; the prompt forbids calling them.
          tools: [CONSULT_ASSISTANT_TOOL],
          messages: [...this.messages, consolidateReq],
          signal: slotSignal,
          traceMeta: {
            storyId: path.basename(this.options.repoDir),
            phase: 'slot1_consolidate',
          },
        })
    );

    const updatedIntent = cleanAuthorIntent(
      res.content.replace(/\[\[ACT_BREAK_READY\]\]/g, '').replace(/^[ \t]*\[meter:[^\n]*$/gm, '')
    );
    if (isValidAuthorIntent(updatedIntent)) {
      const intentPath = path.join(repoDir, 'author_intent.md');
      const previous = fs.existsSync(intentPath) ? readTextNormalized(intentPath) : '';
      writeTextNormalized(intentPath, preserveIntentSections(previous, updatedIntent) + '\n');
      this.pendingNotes = [];
    } else if (tokensBefore < this.actConsolidateThreshold) {
      // Natural act break with an unusable rewrite: keep the session and retry later.
      return { consolidated: false, tokensBefore };
    }
    // At the hard threshold the context is reset even if the old intent had to be kept.

    // Keep last 2 committed units as clean recap in reset context
    const unitFiles = sortUnitFilesByNumber(
      listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md']))
    );
    const lastTwo = unitFiles.slice(-2);
    const recapBlocks: string[] = [];
    for (const file of lastTwo) {
      try {
        const parsed = parseUnitMarkdown(
          file,
          readTextNormalized(path.join(repoDir, 'units', file))
        );
        recapBlocks.push(`### ${parsed.unitId}\n${parsed.body.trim()}`);
      } catch {
        // skip unparseable unit
      }
    }

    this.messages = this.buildInitialMessages(recapBlocks);
    this.persistMessages();
    this.lastReportedTokens = 0;
    this.pendingActBreak = false;
    this.scenesSinceConsolidation = 0;
    // The new transcript is already saved; a server without slot actions just keeps its old cache.
    try { await this.options.client.eraseSlot(this.options.scheduler.resolveSlot('showrunner'), signal); }
    catch (error) { if (!isUnsupportedSlotErase(error)) throw error; }

    return { consolidated: true, tokensBefore };
  }
}
