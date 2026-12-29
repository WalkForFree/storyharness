import fs from 'node:fs';
import type { ArchiveBrief, GenesisTaxonomyConfig, MapChunkOutput } from '@story-harness/shared';
import path from 'node:path';
import {
  LlamaClient,
  LlamaError,
  Slot2AgentRunner,
  Slot2LimitError,
  SlotScheduler,
  type LlamaTimings,
  type Slot2ProgressEvent,
  type TaskPriority,
} from '@story-harness/llm';
import {
  commitUnit,
  diffDeskItems,
  expandDesk,
  listMarkdownFiles,
  loadDebts,
  normalizeNewlines,
  readTextNormalized,
  toPosixPath,
  writeTextNormalized,
} from '@story-harness/repo';
import {
  createPreload,
  DEFAULT_COMPACTION_WARN_RATIO,
  derivePreloadBudget,
  fetchSlotCtx,
  preloadFileBlock,
  preloadOmission,
} from './preloadBudget.ts';
import {
  collectProjectableClaims,
  computeArchiveCacheKey,
  entitySlugs,
  emptyBrief,
  enrichArchiveIndexes,
  listAllArchiveSections,
  listArchiveDirs,
  listArchiveSections,
  mapSection,
  mergeBriefs,
  PROJECT_CLAIMS_BATCH_SIZE,
  projectClaimBatch,
  projectWork,
  readArchiveLayer1Cache,
  reduceEntity,
  resolveArchiveCacheDir,
  routeClaims,
  seedWorkBrief,
  taxonomyBlock,
  writeArchiveLayer1Cache,
  writeCompiledEntity,
  claimsHash,
  needsCompile,
  provisionalEntity,
  type ProjectionResult,
  type RoutedClaims,
  type WrittenEntity,
  type GenesisCallContext,
} from './genesisSeeding.ts';
import { deskBudgetsOf, type BudgetSource } from './budgets.ts';
import { loadPrompt } from './prompts.ts';

export interface Slot2ServiceOptions {
  client: LlamaClient;
  scheduler: SlotScheduler;
  promptsDir?: string;
  maxSteps?: number;
  maxDurationMs?: number;
  toolTimeoutMs?: number;
  reasoningBudget?: number;
  /** Injected when a capped budget is hit. */
  reasoningBudgetMessage?: string;
  /** Optional mild repeat penalty forwarded to Slot 2 tool-loop calls. */
  repeatPenalty?: number;
  stateDir?: string;
  /** Profile compaction_warn_ratio; bounds how much is preloaded into tool loops. */
  compactionWarnRatio?: number;
  /** Context size to assume when llama-server /props is unavailable. */
  fallbackNCtx?: number;
  /** Profile budget slot count; overrides llama-server's reported total slots. */
  budgetSlots?: number;
  /** Profile-derived slot context and desk limits. */
  budgets?: BudgetSource;
  /** Profile genesis_concurrency. */
  genesisConcurrency?: number;
  /** Optional override for per-archive Layer 1 cache directory. */
  archiveCacheDir?: string;
}

export interface ConsultAssistantInput {
  request: string;
  need: string;
  verbatim?: boolean;
  priority?: TaskPriority;
  signal?: AbortSignal;
}

export interface ConsultAssistantResult {
  brief: string;
  stepsUsed: number;
  cacheHits: number;
  timings?: LlamaTimings;
}

export interface SnapshotOptions {
  /** Inline every desk pointer target (default). False keeps only the raw desk files and their token totals. */
  includeExpandedDesks?: boolean;
  /** debts.yaml is already in the prompt verbatim, so list only each debt's computed age. */
  debtsPreloaded?: boolean;
}

export interface ReconcileAndCurateInput {
  unitId: string;
  unitPath: string;
  unitText: string;
  hookNotes?: string[];
  isMaterialHint?: boolean;
  externalSignals?: Record<string, unknown>;
  strictEngineAuthority?: boolean;
  authorizedEvents?: unknown[];
  signal?: AbortSignal;
}

export interface ReconcileAndCurateResult {
  unitId: string;
  commitHash: string;
  tag: string;
  deskDelta: string;
  stepsUsed: number;
  cacheHits: number;
  timings?: LlamaTimings;
}

export interface IngestArchiveInput {
  sourcePathOrUrl?: string;
  sourceName: string;
  type: 'md' | 'local' | 'url' | 'fanfic' | 'crawl';
  /** UTF-8 Markdown uploaded by a browser file picker; never treated as a server-side path. */
  bibleText?: string;
  /** A previous genesis ingestion stopped before finishing its canon pass. */
  resumePartial?: boolean;
  /** Per-run continuation budget; the profile default remains unchanged. */
  ingestMaxSteps?: number;
  signal?: AbortSignal;
  onProgress?: (ev: Slot2ProgressEvent) => void;
  onPhase?: (phase: 'splitting_bible') => void;
}

export interface SeedArchiveEntitiesInput {
  /** Layer 1 reading brief; when omitted, derived per-archive without T0. */
  brief?: ArchiveBrief;
  premise?: string;
  /** Author intent text used by Layer 2 projection; falls back to author_intent.md on disk. */
  authorIntent?: string;
  taxonomy?: GenesisTaxonomyConfig;
  /** Optional precomputed Layer 2 projection. */
  projection?: ProjectionResult;
  onBriefSeeded?: (brief: ArchiveBrief) => void;
  onProjection?: (projection: ProjectionResult) => void;
  archiveCacheDir?: string;
  /** Map output of sections an earlier run finished; they are not mapped again. */
  mapped?: Record<string, MapChunkOutput>;
  /** Compile what `mapped` holds without mapping anything more (the user skipped the rest). */
  reduceOnly?: boolean;
  onSectionSeeded?: (path: string, ir: MapChunkOutput) => void;
  /** Entity files earlier runs compiled; those still unedited may be replaced. */
  written?: Record<string, WrittenEntity>;
  onEntityWritten?: (slug: string, written: WrittenEntity) => void;
  ingestMaxSteps?: number;
  /** Whole-pass duration fuse; defaults to SLOT2_INGEST_MAX_DURATION_MS or 10 minutes. */
  ingestMaxDurationMs?: number;
  signal?: AbortSignal;
  onProgress?: (ev: Slot2ProgressEvent) => void;
}

export interface IngestArchiveResult {
  archiveDir: string;
  indexPath: string;
}

export interface SeedArchiveEntitiesResult {
  stepsUsed: number;
  erasedSlot: number | null;
  /** Entity slugs the compiler produced claims for. */
  compiled: string[];
  brief?: ArchiveBrief;
  routed?: RoutedClaims;
}

export function isUnsupportedSlotErase(error: unknown): boolean {
  if (!(error instanceof LlamaError)) return false;

  return error.status === 501
    && /^\/slots\/\d+\?action=erase$/i.test(error.endpoint)
    && /does not support slots action|not_supported_error/i.test(error.bodySnippet ?? error.message);
}

export interface MarkdownArchiveSection {
  source: string;
  heading: string;
  relativePath: string;
  lineCount: number;
  approxTokens?: number;
}

/** Dense sections are split by size as well as by line count. */
const SECTION_CHAR_LIMIT = 8_000;

function formatApproxTokens(tokens: number): string {
  return tokens < 1000 ? `~${tokens} tok` : `~${(tokens / 1000).toFixed(1)}k tok`;
}

function markdownLineCount(text: string): number {
  const lines = normalizeNewlines(text).split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.length;
}

function headingSlug(heading: string): string {
  return heading.replace(/^#{1,6}\s*/, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'section';
}

function joinedLength(lines: string[]): number {
  return lines.reduce((sum, line) => sum + line.length + 1, 0);
}

/** Packs body lines into chunks that, with the repeated prefix, respect both caps. A single oversized line stays whole. */
function chunkLines(prefix: string[], body: string[], limit: number): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = joinedLength(prefix);
  for (const line of body) {
    if (current.length > 0 && (prefix.length + current.length >= limit || chars + line.length + 1 > SECTION_CHAR_LIMIT)) {
      chunks.push([...prefix, ...current]);
      current = [];
      chars = joinedLength(prefix);
    }
    current.push(line);
    chars += line.length + 1;
  }
  if (current.length > 0) chunks.push([...prefix, ...current]);
  return chunks;
}

function splitMarkdownLines(heading: string, lines: string[], limit = 150): Array<{ heading: string; lines: string[] }> {
  const fits = (block: string[]) => block.length <= limit && joinedLength(block) <= SECTION_CHAR_LIMIT;
  if (fits(lines)) return [{ heading, lines }];
  // Only a heading is worth repeating as context; headingless text is split as is.
  const parent = /^#{1,6}\s/.test(lines[0] ?? '') ? [lines[0]!] : [];
  const pack = (title: string, prefix: string[], body: string[]) => {
    const chunks = chunkLines(prefix, body, limit);
    return chunks.map((chunk, i) => ({ heading: chunks.length > 1 ? `${title} (part ${i + 1})` : title, lines: chunk }));
  };
  const h3Starts = lines.flatMap((line, index) => /^###\s+/.test(line) ? [index] : []);
  if (h3Starts.length === 0) return pack(heading, parent, lines.slice(parent.length));

  const parts: Array<{ heading: string; lines: string[] }> = [];
  const preamble = lines.slice(parent.length, h3Starts[0]!);
  if (preamble.some((line) => line.trim())) parts.push(...pack(`${heading} (introduction)`, parent, preamble));
  for (let i = 0; i < h3Starts.length; i++) {
    const subsection = lines.slice(h3Starts[i]!, h3Starts[i + 1] ?? lines.length);
    const subheading = subsection[0]!.trim();
    const title = `${heading} / ${subheading.replace(/^###\s+/, '')}`;
    if (fits([...parent, ...subsection])) parts.push({ heading: title, lines: [...parent, ...subsection] });
    else parts.push(...pack(title, [...parent, subheading], subsection.slice(1)));
  }
  return parts;
}

/** Split long archive Markdown into deterministic, heading-preserving files and write an index. */
export function splitLongMarkdownArchive(archiveDir: string, lineThreshold = 100): MarkdownArchiveSection[] {
  const sources = fs.readdirSync(archiveDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md') && entry.name.toLowerCase() !== 'index.md')
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const sections: MarkdownArchiveSection[] = [];
  const sectionDir = path.join(archiveDir, 'sections');
  for (const source of sources) {
    const sourceText = readTextNormalized(path.join(archiveDir, source));
    const lines = sourceText.split('\n');
    if (lines.at(-1) === '') lines.pop();
    if (lines.length <= lineThreshold && joinedLength(lines) <= SECTION_CHAR_LIMIT) continue;

    const groups: Array<{ heading: string; lines: string[] }> = [];
    const preamble: string[] = [];
    let current: { heading: string; lines: string[] } | undefined;
    for (const line of lines) {
      if (/^##\s+/.test(line)) {
        current = { heading: line.trim(), lines: [line] };
        groups.push(current);
      } else if (current) current.lines.push(line);
      else preamble.push(line);
    }
    if (preamble.some((line) => line.trim())) groups.unshift({ heading: `# ${path.basename(source, '.md')} — Introduction`, lines: preamble });
    if (groups.length === 0) groups.push({ heading: `# ${path.basename(source, '.md')}`, lines });

    for (const group of groups) {
      for (const part of splitMarkdownLines(group.heading, group.lines)) {
        const index = String(sections.length + 1).padStart(3, '0');
        const relativePath = `sections/${index}_${headingSlug(part.heading)}.md`;
        const text = `${part.lines.join('\n').trimEnd()}\n`;
        fs.mkdirSync(sectionDir, { recursive: true });
        writeTextNormalized(path.join(archiveDir, relativePath), text);
        sections.push({ source, heading: part.heading, relativePath, lineCount: markdownLineCount(text), approxTokens: Math.ceil(text.length / 4) });
      }
    }
  }
  if (sections.length > 0) {
    const toc = [
      '# Archive INDEX',
      '',
      'Deterministic section map for long Markdown sources. Source files remain archived unchanged.',
      '',
      '## Sections',
      ...sources.flatMap((source) => {
        const parts = sections.filter((section) => section.source === source);
        // A source short enough to stay whole is its own section.
        if (parts.length === 0) return [`- [${source}](./${source})`];
        return parts.map((section) => `- [${section.heading}](./${toPosixPath(section.relativePath)}) — ${section.lineCount} lines, ${formatApproxTokens(section.approxTokens ?? 0)} (source: ${section.source})`);
      }),
      '',
    ].join('\n');
    writeTextNormalized(path.join(archiveDir, 'INDEX.md'), toc);
  }
  return sections;
}

function getLatestNumericUnit(repoDir: string): number {
  const unitFiles = listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md']));
  let maxNum = 0;
  for (const f of unitFiles) {
    const m = f.match(/(\d+)/);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return maxNum;
}

/** Deterministic path-only listing of archives/; never reads archive prose. */
export function formatArchiveListing(repoDir: string): string[] {
  const root = path.join(repoDir, 'archives');
  const entriesOf = (dir: string) => fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!fs.existsSync(root)) return ['(none)'];

  const lines: string[] = [];
  for (const entry of entriesOf(root)) {
    const rel = `archives/${entry.name}`;
    if (!entry.isDirectory()) {
      lines.push(`- ${rel}`);
      continue;
    }
    lines.push(`- ${rel}/`);
    const children = entriesOf(path.join(root, entry.name));
    for (const child of children) {
      if (!child.isDirectory() && /\.(md|txt)$/i.test(child.name)) lines.push(`  - ${rel}/${child.name}`);
      else if (child.isDirectory() && child.name !== 'sections') lines.push(`  - ${rel}/${child.name}/`);
    }
    const hasSections = children.some((child) => child.isDirectory() && child.name === 'sections');
    const sectionCount = hasSections
      ? entriesOf(path.join(root, entry.name, 'sections')).filter((file) => file.isFile() && /\.md$/i.test(file.name)).length
      : 0;
    lines.push(hasSections ? `  - ${rel}/sections/ (${sectionCount} .md files)` : '  - sections/: none');
  }
  return lines.length > 0 ? lines : ['(none)'];
}

function capBriefWords(text: string, maxWords = 150): string {
  const trimmed = text.trim();
  if (!trimmed) return 'Unestablished in canon';
  const words = trimmed.split(/\s+/);
  return words.length <= maxWords ? trimmed : words.slice(0, maxWords).join(' ');
}

function computeDeskDelta(
  before: ReturnType<typeof expandDesk>,
  after: ReturnType<typeof expandDesk>
): string {
  const diff = diffDeskItems(before.items, after.items);
  const added = diff.added.map((it) => `+ ${it.pointer} (${it.tokens}t)`);
  const removed = diff.removed.map((it) => `- ${it.pointer} (${it.tokens}t)`);
  const updated = diff.updated.map(({ previous, item }) => `~ ${item.pointer} (${previous.tokens}t -> ${item.tokens}t)`);

  const changes = [...added, ...removed, ...updated];
  if (changes.length === 0) {
    return `DeskDelta (desk_showrunner.md ${after.totalTokens}/${after.maxTokens}t): no pointer changes.`;
  }
  return `DeskDelta (desk_showrunner.md ${before.totalTokens}t -> ${after.totalTokens}/${after.maxTokens}t):\n${changes.join('\n')}`;
}

export class Slot2Service {
  private readonly options: Slot2ServiceOptions;
  private readonly systemPrompt: string;

  constructor(options: Slot2ServiceOptions) {
    this.options = options;
    this.systemPrompt = loadPrompt('slot2_assistant', options.promptsDir);
  }

  private expandDeskFile(repoDir: string, desk: 'desk_showrunner.md' | 'desk_stage.md') {
    const limits = this.options.budgets && deskBudgetsOf(this.options.budgets.current());
    return expandDesk(repoDir, desk, limits?.[desk]);
  }

  private commit(repoDir: string, unitId: string) {
    const budgets = this.options.budgets?.current();
    return commitUnit(repoDir, unitId, { deskBudgets: budgets && deskBudgetsOf(budgets) });
  }

  private async slotCtx(signal?: AbortSignal): Promise<number> {
    if (this.options.budgets) return (await this.options.budgets.refresh(signal)).slotCtx;
    return fetchSlotCtx(this.options.client, this.options.fallbackNCtx, signal, this.options.budgetSlots);
  }

  /** Runner options shared by every Slot 2 tool loop: one context size and one set of desk limits. */
  private async runnerLimits(repoDir: string, signal?: AbortSignal) {
    const ctxLimit = await this.slotCtx(signal);
    const budgets = this.options.budgets?.current();
    if (!budgets) return { ctxLimit };
    return {
      ctxLimit,
      deskBudgets: deskBudgetsOf(budgets),
      deskMeter: () => ({
        showrunner: { used: this.expandDeskFile(repoDir, 'desk_showrunner.md').totalTokens, max: budgets.deskShowrunnerTokens },
        stage: { used: this.expandDeskFile(repoDir, 'desk_stage.md').totalTokens, max: budgets.deskStageTokens },
      }),
    };
  }

  private runtimeFile(repoDir: string): string | undefined {
    return this.options.stateDir ? path.join(this.options.stateDir, `${path.basename(repoDir)}.json`) : undefined;
  }

  private savePendingReconcile(repoDir: string, value: { unitId: string; unitPath: string } | null): void {
    const file = this.runtimeFile(repoDir);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let state: Record<string, unknown> = {};
    try { if (fs.existsSync(file)) state = JSON.parse(readTextNormalized(file)) as Record<string, unknown>; } catch { /* replace corrupt state */ }
    const next = { ...state };
    if (value) next.pending_reconcile = value; else delete next.pending_reconcile;
    writeTextNormalized(file, JSON.stringify(next, null, 2) + '\n');
  }

  getPendingReconcile(repoDir: string): { unitId: string; unitPath: string } | undefined {
    const file = this.runtimeFile(repoDir);
    if (!file || !fs.existsSync(file)) return undefined;
    try {
      const value = (JSON.parse(readTextNormalized(file)) as { pending_reconcile?: unknown }).pending_reconcile;
      if (value && typeof value === 'object' && typeof (value as Record<string, unknown>).unitId === 'string' && typeof (value as Record<string, unknown>).unitPath === 'string') return value as { unitId: string; unitPath: string };
    } catch { /* corrupt state */ }
    return undefined;
  }

  /**
   * Builds the fresh per-request archive snapshot for Slot 2:
   * entities/INDEX.md + archives/ path listing + expanded desk sizes + active debts (with [STALE >8u] flags).
   */
  buildFreshSnapshot(repoDir: string, { includeExpandedDesks = true, debtsPreloaded = false }: SnapshotOptions = {}): string {
    const indexPath = path.join(repoDir, 'entities', 'INDEX.md');
    const indexContent = fs.existsSync(indexPath)
      ? readTextNormalized(indexPath).trim()
      : '# Entity Index\n(empty)';

    const showrunner = this.expandDeskFile(repoDir, 'desk_showrunner.md');
    const stage = this.expandDeskFile(repoDir, 'desk_stage.md');

    const formatDeskBlock = (label: string, rawContent: string, d: ReturnType<typeof expandDesk>) => {
      const header = `- ${label}: ${d.totalTokens}/${d.maxTokens} tok${d.overBudget ? ' [OVER BUDGET]' : ''}`;
      const rawBlock = `### RAW FILE CONTENT — ${label} (actual pointer lines stored in this file)\n${rawContent.trim() || '(empty)'}`;
      if (!includeExpandedDesks) return `${rawBlock}\n\n${header} (pointer targets not expanded)`;
      if (d.items.length === 0) return `${rawBlock}\n\n### EXPANDED PREVIEW — ${label} (READ-ONLY token reference; not stored in the desk file)\n${header} (empty)`;
      const items = d.items
        .map((it) => {
          const content = it.content
            .split('\n')
            .map((line) => `      ${line}`)
            .join('\n');
          const sticky = it.sticky ? ` | sticky: ${it.sticky}` : '';
          return `  - ${it.pointer}${sticky}: ${it.tokens} tok${content ? `\n${content}` : ''}`;
        })
        .join('\n');
      return `${rawBlock}\n\n### EXPANDED PREVIEW — ${label} (READ-ONLY token reference; not stored in the desk file)\n${header}\n${items}`;
    };
    const showrunnerRaw = fs.existsSync(path.join(repoDir, 'desk_showrunner.md'))
      ? readTextNormalized(path.join(repoDir, 'desk_showrunner.md')).trim()
      : '';
    const stageRaw = fs.existsSync(path.join(repoDir, 'desk_stage.md'))
      ? readTextNormalized(path.join(repoDir, 'desk_stage.md')).trim()
      : '';

    const maxUnit = getLatestNumericUnit(repoDir);
    const { debts } = loadDebts(repoDir);
    const activeDebts = debts.filter((d) => d.status !== 'RESOLVED');
    const debtLines =
      activeDebts.length === 0
        ? ['- (none)']
        : activeDebts.map((d) => {
            const createdNum =
              typeof d.created_unit === 'number'
                ? d.created_unit
                : Number.parseInt(d.created_unit.match(/(\d+)/)?.[1] ?? '0', 10);
            const age = Math.max(0, maxUnit - createdNum);
            return debtsPreloaded
              ? `- ${d.debt_id} [age: ${age}u]`
              : `- ${d.debt_id} (${d.type} | ${d.status} | [age: ${age}u]) — ${d.summary}`;
          });

    return [
      '## Archive Snapshot',
      '### Entity Index',
      indexContent,
      '',
      '### Archives',
      ...formatArchiveListing(repoDir),
      '',
      '### Desk Budgets',
      formatDeskBlock('desk_showrunner.md', showrunnerRaw, showrunner),
      formatDeskBlock('desk_stage.md', stageRaw, stage),
      '',
      '### Active Debts',
      ...debtLines,
    ].join('\n');
  }

  /**
   * Answers Slot 1 lore/canon queries using ephemeral Slot 2 investigation.
   */
  async consultAssistant(
    repoDir: string,
    input: ConsultAssistantInput
  ): Promise<ConsultAssistantResult> {
    const runner = new Slot2AgentRunner({
      client: this.options.client,
      scheduler: this.options.scheduler,
      repoDir,
      systemPrompt: this.systemPrompt,
      maxSteps: this.options.maxSteps,
      maxDurationMs: this.options.maxDurationMs,
      priority: input.priority ?? 'HIGH',
      toolTimeoutMs: this.options.toolTimeoutMs,
      reasoningBudget: this.options.reasoningBudget ?? Number(process.env.SLOT2_REASONING_BUDGET_TOKENS ?? process.env.SLOT2_REASONING_BUDGET ?? 128),
      reasoningBudgetMessage: this.options.reasoningBudgetMessage,
      repeatPenalty: this.options.repeatPenalty,
      revertOnFailure: true,
      ...(await this.runnerLimits(repoDir, input.signal)),
    });

    const snapshot = this.buildFreshSnapshot(repoDir);
    const task = [
      'Answer the following canon consultation concisely (<= 150 words).',
      'Do NOT edit repo files or invent missing lore; if absent from the archive, answer "Unestablished in canon".',
      `- Request: ${input.request}`,
      `- Need: ${input.need}`,
      `- Verbatim quotes required: ${input.verbatim ? 'yes' : 'no'}`,
    ].join('\n');

    const res = await runner.run({
      freshSnapshot: snapshot,
      task,
      signal: input.signal,
      traceMeta: {
        storyId: path.basename(repoDir),
        phase: 'slot2_research',
      },
    });

    return {
      brief: capBriefWords(res.content),
      stepsUsed: res.stepsUsed,
      cacheHits: res.cacheHits,
      timings: res.timings,
    };
  }

  /**
   * Preloads the files reconciliation always needs, in priority order: the unit,
   * debts.yaml, then entities linked from the desks while they fit the slot budget.
   */
  private async buildReconcilePreload(
    repoDir: string,
    input: ReconcileAndCurateInput,
    fixedText: string
  ): Promise<{ text: string; debtsPreloaded: boolean }> {
    const slotCtx = await this.slotCtx(input.signal);
    const preload = createPreload(derivePreloadBudget(slotCtx, fixedText, this.options.compactionWarnRatio ?? DEFAULT_COMPACTION_WARN_RATIO));
    const addFile = (rel: string) => {
      const full = path.join(repoDir, rel);
      return fs.existsSync(full) && preload.add(preloadFileBlock(rel, readTextNormalized(full)), preloadOmission(rel));
    };

    // The unit is the subject of the run: leaving it out would only cost a `cat` step.
    const unitRel = toPosixPath(input.unitPath);
    const unitFile = path.join(repoDir, unitRel);
    preload.require(fs.existsSync(unitFile)
      ? preloadFileBlock(unitRel, readTextNormalized(unitFile))
      : `Unit Prose Reference:\n${input.unitText}`);
    const debtsPreloaded = addFile('debts.yaml');

    const linkedEntities = new Set(
      (['desk_stage.md', 'desk_showrunner.md'] as const).flatMap((desk) =>
        this.expandDeskFile(repoDir, desk).items.flatMap((item) => {
          const match = item.resolvedPointer.match(/\[\[(entities\/[^#\]|]+)/);
          if (!match) return [];
          return [match[1]!.endsWith('.md') ? match[1]! : `${match[1]!}.md`];
        })
      )
    );
    for (const rel of linkedEntities) addFile(rel);

    return { text: ['### Preloaded Files (current on-disk contents)', preload.text()].join('\n\n'), debtsPreloaded };
  }

  /**
   * Reconciles unit frontmatter, material-delta entity/debt updates, and desk pointers via Slot 2,
   * then deterministically runs commitUnit(repoDir, unitId) with a 1-step lint repair retry.
   */
  async reconcileAndCurate(
    repoDir: string,
    input: ReconcileAndCurateInput
  ): Promise<ReconcileAndCurateResult> {
    this.savePendingReconcile(repoDir, { unitId: input.unitId, unitPath: toPosixPath(input.unitPath) });
    await this.options.budgets?.refresh(input.signal);
    const beforeDesk = this.expandDeskFile(repoDir, 'desk_showrunner.md');

    const runner = new Slot2AgentRunner({
      client: this.options.client,
      scheduler: this.options.scheduler,
      repoDir,
      systemPrompt: this.systemPrompt,
      maxSteps: this.options.maxSteps,
      maxDurationMs: this.options.maxDurationMs,
      priority: 'NORMAL',
      toolTimeoutMs: this.options.toolTimeoutMs,
      reasoningBudget: this.options.reasoningBudget ?? Number(process.env.SLOT2_REASONING_BUDGET_TOKENS ?? process.env.SLOT2_REASONING_BUDGET ?? 128),
      reasoningBudgetMessage: this.options.reasoningBudgetMessage,
      repeatPenalty: this.options.repeatPenalty,
      revertOnFailure: true,
      ...(await this.runnerLimits(repoDir, input.signal)),
    });

    const hookSection =
      input.hookNotes && input.hookNotes.length > 0
        ? `Story Hooks harvested by Slot 1:\n${input.hookNotes.map((h) => `- ${h}`).join('\n')}`
        : 'Story Hooks: none.';

    const materialGuidance =
      input.isMaterialHint === false
        ? 'Material-Delta Hint: quiet scene (use fast path—finalize unit frontmatter and skip entity edits unless a hidden material state changed).'
        : 'Material-Delta Hint: update entities/*.md / debts.yaml only for persistent material deltas, and curate desk_showrunner.md & desk_stage.md pointers.';
    const externalSignals = input.externalSignals
      ? `Qualitative external signals for turn_events.json:\n${JSON.stringify(input.externalSignals, null, 2)}`
      : 'No external engine signals were supplied; do not create or update turn_events.json for this unit.';

    const taskLines = [
      `Reconcile committed-ready unit "${input.unitId}" at "${toPosixPath(input.unitPath)}".`,
      'The harness has already written the complete Slot 0 prose body to this unit file. Preserve the body exactly; replace only the YAML frontmatter meaning: PENDING with a concise causal meaning.',
      materialGuidance,
      externalSignals,
      hookSection,
      'Ensure the unit file has valid YAML frontmatter (strand, optional relation/time_label, causal meaning) and NO manual tags/entities arrays.',
      'Do NOT run git commit or git tag; leave clean edited files in the working tree.',
    ];

    // Entities and debts are preloaded verbatim for str_replace, so the snapshot does not repeat them.
    // Sized with full debt lines, which stay if debts.yaml turns out not to fit.
    const compact = { includeExpandedDesks: false };
    const preload = await this.buildReconcilePreload(
      repoDir, input, [this.systemPrompt, this.buildFreshSnapshot(repoDir, compact), ...taskLines].join('\n')
    );
    const task = [...taskLines, '', preload.text].join('\n');

    const res = await runner.run({
      freshSnapshot: this.buildFreshSnapshot(repoDir, { ...compact, debtsPreloaded: preload.debtsPreloaded }),
      task,
      signal: input.signal,
      traceMeta: {
        storyId: path.basename(repoDir),
        phase: 'slot2_reconcile',
        unitId: input.unitId,
      },
    });

    let totalSteps = res.stepsUsed;
    let totalCacheHits = res.cacheHits;
    let lastTimings = res.timings;

    if (input.strictEngineAuthority) {
      const eventsPath = path.join(repoDir, 'turn_events.json');
      if (fs.existsSync(eventsPath)) {
        try {
          const value = JSON.parse(readTextNormalized(eventsPath)) as Record<string, unknown> | unknown[];
          const eventKey = !Array.isArray(value) && Array.isArray(value.story_events) ? 'story_events' : 'events';
          const events = Array.isArray(value) ? value : ((value.story_events ?? value.events ?? []) as unknown[]);
          const allowed = new Set((input.authorizedEvents ?? []).map((item) => JSON.stringify(item)));
          const authorized = events.filter((item) => {
            if (!item || typeof item !== 'object') return false;
            const rec = item as Record<string, unknown>;
            const details = rec.details && typeof rec.details === 'object' ? rec.details as Record<string, unknown> : {};
            return details.engine_authorized === true || allowed.has(JSON.stringify(item));
          });
          writeTextNormalized(eventsPath, JSON.stringify(Array.isArray(value) ? authorized : { ...value, [eventKey]: authorized }, null, 2) + '\n');
        } catch { writeTextNormalized(eventsPath, JSON.stringify({ plot_significance: 'minor', events: [] }, null, 2) + '\n'); }
      }
    }

    let commitRes = this.commit(repoDir, input.unitId);
    if (!commitRes.ok) {
      const lintErrText = commitRes.errors
        .map((e) => `- [${e.code}] ${e.file ?? ''} ${e.message}`.trim())
        .join('\n');

      const repairRes = await runner.run({
        freshSnapshot: this.buildFreshSnapshot(repoDir, compact),
        task: [
          `commitUnit("${input.unitId}") failed lintRepo() with these errors:`,
          lintErrText,
          'Fix ONLY these lint issues in the working tree without running git commit.',
        ].join('\n'),
        signal: input.signal,
        traceMeta: {
          storyId: path.basename(repoDir),
          phase: 'slot2_reconcile_repair',
          unitId: input.unitId,
        },
      });

      totalSteps += repairRes.stepsUsed;
      totalCacheHits += repairRes.cacheHits;
      lastTimings = repairRes.timings ?? lastTimings;

      commitRes = this.commit(repoDir, input.unitId);
      if (!commitRes.ok) {
        const remaining = commitRes.errors
          .map((e) => `[${e.code}] ${e.message}`)
          .join('; ');
        throw new Error(`commitUnit("${input.unitId}") failed after repair pass: ${remaining}`);
      }
    }

    const afterDesk = this.expandDeskFile(repoDir, 'desk_showrunner.md');
    const deskDelta = computeDeskDelta(beforeDesk, afterDesk);
    this.savePendingReconcile(repoDir, null);

    return {
      unitId: input.unitId,
      commitHash: commitRes.commitHash,
      tag: commitRes.tag,
      deskDelta,
      stepsUsed: totalSteps,
      cacheHits: totalCacheHits,
      timings: lastTimings,
    };
  }

  /**
   * Copies a local file/directory or external source into archives/<sourceName>/ and builds its
   * INDEX.md deterministically. No model is called; entities are seeded after author intent.
   */
  async ingestArchive(
    repoDir: string,
    input: IngestArchiveInput
  ): Promise<IngestArchiveResult> {
    const safeName = input.sourceName
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!safeName) {
      throw new Error(`Invalid archive sourceName: "${input.sourceName}"`);
    }

    const archiveRelDir = `archives/${safeName}`;
    const archiveDir = path.join(repoDir, 'archives', safeName);
    fs.mkdirSync(archiveDir, { recursive: true });

    if (input.type === 'md') {
      const uploaded = input.bibleText;
      if (uploaded !== undefined) {
        const requestedName = path.basename(input.sourceName).replace(/[^a-zA-Z0-9._-]/g, '_');
        const filename = /\.md$/i.test(requestedName) ? requestedName : `${requestedName || 'bible'}.md`;
        writeTextNormalized(path.join(archiveDir, filename), uploaded);
      } else {
        if (!input.sourcePathOrUrl?.trim()) throw new Error('A Story Bible Markdown path or uploaded bibleText is required.');
        const src = path.resolve(input.sourcePathOrUrl);
        if (!fs.existsSync(src)) throw new Error(`Story Bible source not found: ${src}`);
        const stat = fs.statSync(src);
        if (stat.isDirectory()) {
          const files = fs.readdirSync(src, { withFileTypes: true }).filter((entry) => entry.isFile() && /\.md$/i.test(entry.name));
          for (const entry of files) writeTextNormalized(path.join(archiveDir, path.basename(entry.name)), readTextNormalized(path.join(src, entry.name)));
          if (files.length === 0) throw new Error(`Story Bible directory contains no Markdown files: ${src}`);
        } else if (/\.md$/i.test(src)) {
          writeTextNormalized(path.join(archiveDir, path.basename(src)), readTextNormalized(src));
        } else {
          throw new Error(`Story Bible source must be a .md file or directory of Markdown files: ${src}`);
        }
      }
    } else if (input.type === 'local') {
      if (!input.sourcePathOrUrl?.trim()) throw new Error('A local archive source path is required.');
      const src = path.resolve(input.sourcePathOrUrl);
      if (!fs.existsSync(src)) {
        throw new Error(`Local archive source not found: ${src}`);
      }
      const stat = fs.statSync(src);
      if (stat.isDirectory()) {
        for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
          if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
            const content = readTextNormalized(path.join(src, entry.name));
            writeTextNormalized(path.join(archiveDir, entry.name), content);
          }
        }
      } else if (/\.(md|txt)$/i.test(src)) {
        const content = readTextNormalized(src);
        writeTextNormalized(path.join(archiveDir, path.basename(src)), content);
      } else {
        const markitdown = Bun.which('markitdown');
        if (!markitdown) {
          throw new Error(
            `Cannot convert non-markdown file "${src}" without "markitdown" CLI on PATH.`
          );
        }
        const proc = Bun.spawnSync({
          cmd: [markitdown, src],
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        if (proc.exitCode !== 0) {
          throw new Error(`markitdown failed: ${new TextDecoder().decode(proc.stderr)}`);
        }
        const md = normalizeNewlines(new TextDecoder().decode(proc.stdout));
        const outName = `${path.basename(src, path.extname(src))}.md`;
        writeTextNormalized(path.join(archiveDir, outName), md);
      }
    } else {
      const cliName =
        input.type === 'fanfic' ? 'fanficfare' : input.type === 'crawl' ? 'crawl4ai' : 'markitdown';
      const cliPath = Bun.which(cliName);
      if (!cliPath) {
        throw new Error(
          `External archive ingestion type "${input.type}" requires "${cliName}" on PATH.`
        );
      }
      if (!input.sourcePathOrUrl?.trim()) throw new Error(`Archive type "${input.type}" requires a source path or URL.`);
      const proc = Bun.spawnSync({
        cmd: [cliPath, input.sourcePathOrUrl],
        cwd: archiveDir,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (proc.exitCode !== 0) {
        throw new Error(`${cliName} failed: ${new TextDecoder().decode(proc.stderr)}`);
      }
      const outText = normalizeNewlines(new TextDecoder().decode(proc.stdout));
      if (outText.trim().length > 0 && fs.readdirSync(archiveDir).length === 0) {
        writeTextNormalized(path.join(archiveDir, 'source.md'), outText);
      }
    }

    input.signal?.throwIfAborted();
    input.onPhase?.('splitting_bible');
    const indexFile = path.join(archiveDir, 'INDEX.md');
    if (!input.resumePartial) {
      // Sections from an earlier upload must not be seeded as if they were current.
      fs.rmSync(path.join(archiveDir, 'sections'), { recursive: true, force: true });
      if (fs.existsSync(indexFile) && readTextNormalized(indexFile).includes('Deterministic section map')) fs.rmSync(indexFile);
    }
    splitLongMarkdownArchive(archiveDir);
    if (!fs.existsSync(indexFile)) {
      const files = listArchiveSections(repoDir, archiveRelDir);
      writeTextNormalized(indexFile, [
        '# Archive INDEX', '', 'Deterministic section map. Source files remain archived unchanged.', '', '## Sections',
        ...files.map((f) => `- [${f.heading}](./${f.path.slice(archiveRelDir.length + 1)})`), '',
      ].join('\n'));
    }

    return {
      archiveDir: archiveRelDir,
      indexPath: `${archiveRelDir}/INDEX.md`,
    };
  }

  /**
   * Compiles archive sections into entities:
   * - Layer 1 (per-archive cached, T0-free): ArchiveBrief + parallel mapSection
   * - Layer 2 (T0 projection): ProjectionSpec + batched parallel projectClaimBatch
   * - Layer 3: deterministic routing, per-entity Split-Reduce, semantic INDEX.md.
   */
  async seedArchiveEntities(repoDir: string, input: SeedArchiveEntitiesInput = {}): Promise<SeedArchiveEntitiesResult> {
    const envDuration = Number(process.env.SLOT2_INGEST_MAX_DURATION_MS ?? 600_000);
    const maxDurationMs = input.ingestMaxDurationMs ?? (Number.isFinite(envDuration) && envDuration >= 0 ? envDuration : 600_000);
    const maxSteps = input.ingestMaxSteps ?? this.options.maxSteps ?? 25;
    const premise = input.premise ?? '';
    const archiveDirs = listArchiveDirs(repoDir);
    const sections = listAllArchiveSections(repoDir);
    const mapped = new Map(Object.entries(input.mapped ?? {}));
    const startedAt = performance.now();
    const deadline = AbortSignal.timeout(Math.min(maxDurationMs, 2 ** 31 - 1));
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    let step = 0;
    const limit = (reason: 'max_steps' | 'max_duration') => new Slot2LimitError({
      reason, stepsUsed: step, maxSteps, elapsedMs: performance.now() - startedAt, maxDurationMs,
    });

    const { scheduler, client, promptsDir, genesisConcurrency: cap } = this.options;
    const cacheDir = resolveArchiveCacheDir(input.archiveCacheDir ?? this.options.archiveCacheDir ?? (this.options.stateDir ? path.join(this.options.stateDir, 'archive-ir') : undefined));
    const totalSlots = await scheduler.knownTotalSlots();
    const slotLimit = Math.max(1, totalSlots === undefined ? cap ?? 3 : Math.min(cap ?? totalSlots, totalSlots));
    const used = new Set<number>();
    let failure = undefined as { error: unknown } | undefined;
    // A real failure outranks a pause.
    const fail = (error: unknown) => {
      if (!failure || (failure.error instanceof Slot2LimitError && !(error instanceof Slot2LimitError))) failure = { error };
    };
    /** Workers pull jobs as they finish; each keeps its own physical slot. */
    const pool = async <T>(jobs: T[], run: (ctx: GenesisCallContext, job: T) => Promise<void>, admit: () => void) => {
      const workers = Math.min(slotLimit, jobs.length);
      if (workers === 0 || failure) return;
      let cursor = 0;
      const worker = async (slot: number | null) => {
        if (slot !== null) used.add(slot);
        while (!failure && cursor < jobs.length) {
          try {
            input.signal?.throwIfAborted();
            if (performance.now() - startedAt >= maxDurationMs) throw limit('max_duration');
            admit();
            await run({ client, scheduler, promptsDir, signal, storyId: path.basename(repoDir), slot }, jobs[cursor++]!);
          } catch (error) {
            fail(deadline.aborted && !input.signal?.aborted ? limit('max_duration') : error);
          }
        }
      };
      await scheduler.withConcurrency(workers, () => Promise.all(
        Array.from({ length: workers }, (_, i) => worker(totalSlots === undefined ? null : i))
      ));
    };

    // Layer 1: Per-archive cache check, then T0-free brief + parallel map for uncached archives.
    const archiveBriefs: ArchiveBrief[] = input.brief ? [input.brief] : [];
    const uncachedDirs: string[] = [];
    const cacheKeys = new Map<string, string>();
    const perArchiveBriefs = new Map<string, ArchiveBrief>();
    for (const dir of archiveDirs) {
      const dirSections = listArchiveSections(repoDir, dir);
      if (dirSections.length === 0) continue;
      const key = computeArchiveCacheKey(repoDir, dir, promptsDir, input.taxonomy);
      cacheKeys.set(dir, key);
      if (!input.reduceOnly) {
        const cached = readArchiveLayer1Cache(cacheDir, key, dir, dirSections.map((s) => s.path));
        if (cached) {
          if (!input.brief) archiveBriefs.push(cached.brief);
          perArchiveBriefs.set(dir, cached.brief);
          for (const [secPath, ir] of Object.entries(cached.map_ir)) {
            if (!mapped.has(secPath)) {
              mapped.set(secPath, ir);
              input.onSectionSeeded?.(secPath, ir);
            }
          }
          continue;
        }
      }
      uncachedDirs.push(dir);
    }

    if (!input.reduceOnly && !input.brief && uncachedDirs.length > 0) {
      const slotCtx = await fetchSlotCtx(client, this.options.fallbackNCtx, signal, this.options.budgetSlots);
      const briefPrompt = loadPrompt('genesis_brief', promptsDir);
      const taxBlock = taxonomyBlock(input.taxonomy, false);
      for (const dir of uncachedDirs) {
        const indexPath = path.join(repoDir, dir, 'INDEX.md');
        const indexBlock = fs.existsSync(indexPath)
          ? preloadFileBlock(`${dir}/INDEX.md`, readTextNormalized(indexPath))
          : '';
        const head = [taxBlock, indexBlock].filter(Boolean).join('\n\n');
        const budget = derivePreloadBudget(slotCtx, [briefPrompt, head].filter(Boolean).join('\n'));
        const preload = createPreload(budget);
        for (const sec of listArchiveSections(repoDir, dir)) {
          preload.add(preloadFileBlock(sec.path, readTextNormalized(path.join(repoDir, sec.path))), `Omitted (does not fit): ${sec.path}`);
        }
        const user = [head, preload.text()].filter(Boolean).join('\n\n');
        const dirBrief = await seedWorkBrief(
          { client, scheduler, promptsDir, signal, storyId: path.basename(repoDir) },
          user,
          input.taxonomy
        );
        archiveBriefs.push(dirBrief);
        perArchiveBriefs.set(dir, dirBrief);
      }
    }

    const brief = input.brief ?? mergeBriefs(archiveBriefs);
    if (!input.brief && archiveBriefs.length > 0) input.onBriefSeeded?.(brief);

    const pending = input.reduceOnly ? [] : sections.filter((section) => !mapped.has(section.path));
    await pool(pending, async (ctx, section) => {
      const ir = await mapSection(ctx, repoDir, section, brief);
      mapped.set(section.path, ir);
      input.onSectionSeeded?.(section.path, ir);
    }, () => {
      if (step >= maxSteps) throw limit('max_steps');
      step += 1;
      input.onProgress?.({ type: 'step_start', step, maxSteps: pending.length });
    });

    if (!failure && !input.reduceOnly) {
      for (const dir of uncachedDirs) {
        const dirSections = listArchiveSections(repoDir, dir);
        if (dirSections.length > 0 && dirSections.every((s) => mapped.has(s.path))) {
          const dirMap: Record<string, MapChunkOutput> = {};
          for (const s of dirSections) dirMap[s.path] = mapped.get(s.path)!;
          writeArchiveLayer1Cache(cacheDir, cacheKeys.get(dir)!, dir, perArchiveBriefs.get(dir) ?? brief, dirMap);
        }
      }
    }

    const compiled: string[] = [];
    let routed: RoutedClaims | undefined;
    const paused = failure?.error instanceof Slot2LimitError;
    if (!failure || paused) {
      // Document order decides spellings and sources, whatever order replies arrived in.
      const ordered = sections.flatMap((s) => mapped.has(s.path) ? [[s.path, mapped.get(s.path)!] as [string, MapChunkOutput]] : []);

      let projection = input.projection;
      if (!paused && !projection && ordered.length > 0) {
        const projectable = collectProjectableClaims(ordered);
        if (projectable.length > 0) {
          const intentPath = path.join(repoDir, 'author_intent.md');
          const authorIntent = input.authorIntent ?? (fs.existsSync(intentPath) ? readTextNormalized(intentPath) : '');
          const spec = await projectWork(
            { client, scheduler, promptsDir, signal, storyId: path.basename(repoDir) },
            repoDir,
            premise,
            authorIntent,
            ordered,
            input.taxonomy
          );
          const batches: typeof projectable[] = [];
          for (let i = 0; i < projectable.length; i += PROJECT_CLAIMS_BATCH_SIZE) {
            batches.push(projectable.slice(i, i + PROJECT_CLAIMS_BATCH_SIZE));
          }
          const activeIds = new Set<number>();
          const deferredIds = new Set<number>();
          const excludedIds = new Set<number>();
          let unresolvedFailClosedCount = 0;
          await pool(batches, async (ctx, batch) => {
            const res = await projectClaimBatch(ctx, spec, batch);
            for (const id of res.active) activeIds.add(id);
            for (const id of res.deferred) deferredIds.add(id);
            for (const id of res.excluded) excludedIds.add(id);
            unresolvedFailClosedCount += res.unresolvedFailClosedCount;
          }, () => {});
          if (!failure) {
            const stats = {
              activeCount: activeIds.size,
              deferredCount: deferredIds.size,
              excludedCount: excludedIds.size,
              unresolvedFailClosedCount,
            };
            console.info('[genesis_project_claims]', stats);
            projection = { spec, activeIds, deferredIds, excludedIds, stats };
            input.onProjection?.(projection);
          }
        }
      }

      if (!failure || paused) {
        routed = routeClaims(ordered, brief, entitySlugs(repoDir), projection);
        const written = { ...input.written };
        const buckets = [...routed.buckets.values()].sort((a, b) => a.slug.localeCompare(b.slug));
        compiled.push(...buckets.map((b) => b.slug));
        const due = buckets.filter((b) => needsCompile(repoDir, b, written));
        const save = (slug: string, entry: WrittenEntity) => {
          written[slug] = entry;
          input.onEntityWritten?.(slug, entry);
        };
        if (paused) {
          // No more model calls once a fuse has blown. The empty claims hash marks these for reducing.
          for (const bucket of due) save(bucket.slug, writeCompiledEntity(repoDir, provisionalEntity(bucket, routed.futureMarkers), ''));
        } else {
          await pool(due, async (ctx, bucket) => {
            const entity = await reduceEntity(ctx, bucket, premise, brief, routed!.futureMarkers, projection?.spec.t0_state ?? '');
            save(bucket.slug, writeCompiledEntity(repoDir, entity, claimsHash(bucket)));
          }, () => {});
          if (!failure) enrichArchiveIndexes(repoDir, ordered, routed.sectionSlugs);
        }
      }
    }

    // Resolved here: knownTotalSlots() above is what may learn the server's slot count.
    const assistantSlot = scheduler.resolveSlot('assistant');
    let erasedSlot: number | null = null;
    try {
      for (const slot of new Set([assistantSlot, ...used])) {
        try {
          await client.eraseSlot(slot);
          if (slot === assistantSlot) erasedSlot = slot;
        } catch (error) {
          if (!isUnsupportedSlotErase(error)) throw error;
        }
      }
    } catch (error) {
      if (!failure) throw error;
    }
    if (failure) throw failure.error;
    return { stepsUsed: step, erasedSlot, compiled, brief, routed };
  }
}
