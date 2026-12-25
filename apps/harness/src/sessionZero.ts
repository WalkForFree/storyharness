import path from 'node:path';
import fs from 'node:fs';
import {
  LlamaClient,
  Slot2AgentRunner,
  SlotScheduler,
  type ChatMessage,
  type LlmTraceEvent,
  type Slot2ProgressEvent,
} from '@story-harness/llm';
import {
  commitUnit,
  initStoryRepo,
  rebuildEntityIndex,
  rebuildTimeline,
  readTextNormalized,
  writeTextNormalized,
  runGit,
  parseEntityMarkdown,
  countTokens,
} from '@story-harness/repo';
import type { NarrativeProfile } from '@story-harness/shared';
import type { GenesisStep, GenesisStepStatus } from '@story-harness/shared';
import {
  createPreload,
  DEFAULT_COMPACTION_WARN_RATIO,
  derivePreloadBudget,
  fetchSlotCtx,
  preloadFileBlock,
  preloadOmission,
} from './preloadBudget.ts';
import { cleanAuthorIntent, isValidAuthorIntent } from './authorIntent.ts';
import { loadPrompt } from './prompts.ts';
export { cleanAuthorIntent, isValidAuthorIntent };
import type { IngestArchiveInput, Slot2Service } from './slot2Service.ts';

export interface SessionZeroOptions {
  client: LlamaClient;
  scheduler: SlotScheduler;
  slot2Service: Slot2Service;
  promptsDir?: string;
  includeLayoutExamples?: boolean;
  stateDir?: string;
  fallbackNCtx?: number;
  compactionWarnRatio?: number;
  /** Limits for the bootstrap/repair Slot 2 runner; runner defaults apply when omitted. */
  maxSteps?: number;
  maxDurationMs?: number;
  reasoningBudget?: number;
  reasoningBudgetMessage?: string;
  onTrace?: (event: LlmTraceEvent) => void;
}

export interface IgniteStoryInput {
  premise: string;
  narrativeProfile?: Partial<NarrativeProfile>;
  seedArchive?: IngestArchiveInput;
  ingestAction?: 'continue' | 'skip';
  ingestMaxSteps?: number;
  ingestCompleted?: boolean;
  gitAuthor?: { name: string; email: string };
  signal?: AbortSignal;
  keepOnAbort?: boolean;
  onPhase?: (phase: 'splitting_bible' | 'ingesting_canon' | 'refreshing_indexes' | 'synthesizing_intent' | 'committing_genesis') => void;
  onCheckpoint?: (step: GenesisStep, status: GenesisStepStatus, message?: string) => void;
  onIngestionComplete?: (completed: boolean) => void;
  onProgress?: (ev: Slot2ProgressEvent) => void;
  onToken?: (token: string) => void;
}

export interface IgniteStoryResult {
  repoDir: string;
  unitId: string;
  tag: string;
  commitHash: string;
  authorIntent: string;
}

/**
 * Handles Session Zero (Story Genesis):
 * - Interactive multi-turn brainstorm with Slot 1
 * - igniteStory(): repo init, optional archive ingestion, author_intent.md synthesis (Slot 2),
 *   starter entities & desks bootstrap (Slot 2), and genesis commit tagged unit_00.
 */
export class SessionZeroService {
  private readonly options: SessionZeroOptions;
  private readonly genesisPrompt: string;
  private readonly slot1AuthorPrompt: string;
  private readonly slot2AssistantPrompt: string;

  constructor(options: SessionZeroOptions) {
    this.options = options;
    const layoutBlock = (options.includeLayoutExamples ?? true)
      ? `\n\n${loadPrompt('layout_examples', options.promptsDir)}`
      : '';
    this.genesisPrompt = `${loadPrompt('genesis', options.promptsDir)}${layoutBlock}`;
    this.slot1AuthorPrompt = loadPrompt('slot1_author', options.promptsDir);
    this.slot2AssistantPrompt = loadPrompt('slot2_assistant', options.promptsDir);
  }

  private cleanAndTraceAuthorIntent(content: string, storyId: string): string {
    const cleaned = cleanAuthorIntent(content);
    if (cleaned === content) return cleaned;
    this.options.onTrace?.({
      ts: new Date().toISOString(),
      slot: 2,
      storyId,
      phase: 'postprocess',
      elapsedMs: 0,
      content,
      reasoningContent: cleaned,
      promptSummary: {
        messageCount: 0,
        systemChars: 0,
        totalChars: 0,
        toolCount: 0,
        lastUserPreview: '',
      },
    });
    return cleaned;
  }

  /**
   * Interactive multi-turn brainstorm chat with Slot 1 prior to locking world state.
   */
  async brainstormTurn(
    _repoDir: string,
    userMessage: string,
    history: ChatMessage[] = [],
    signal?: AbortSignal
  ): Promise<{ reply: string; messages: ChatMessage[] }> {
    const messages: ChatMessage[] =
      history.length > 0
        ? [...history, { role: 'user', content: userMessage }]
        : [
            { role: 'system', content: `${this.slot1AuthorPrompt}\n\n${this.genesisPrompt}` },
            { role: 'user', content: userMessage },
          ];

    const res = await this.options.scheduler.run(
      { slotId: 1, priority: 'HIGH', signal },
      (slotSignal) =>
        this.options.client.chatCompletions({
          id_slot: 1,
          cache_prompt: true,
          temperature: 0.7,
          messages,
          signal: slotSignal,
        })
    );

    messages.push({ role: 'assistant', content: res.content });
    return { reply: res.content.trim(), messages };
  }

  /**
   * Initializes the archive repository, bootstraps author_intent.md (Slot 2) and starter
   * entities/desks (Slot 2), and creates the initial genesis commit tagged unit_00.
   */
  async igniteStory(repoDir: string, input: IgniteStoryInput): Promise<IgniteStoryResult> {
    const repoAlreadyExisted = fs.existsSync(repoDir);
    try {
      return await this.igniteStoryInternal(repoDir, input);
    } catch (error) {
      const committed = fs.existsSync(repoDir) && runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim().length > 0;
      if (!input.keepOnAbort && !repoAlreadyExisted && input.signal?.aborted && !committed) fs.rmSync(repoDir, { recursive: true, force: true });
      throw error;
    }
  }

  private async igniteStoryInternal(repoDir: string, input: IgniteStoryInput): Promise<IgniteStoryResult> {
    type IgnitionPhase = 'splitting_bible' | 'ingesting_canon' | 'refreshing_indexes' | 'synthesizing_intent' | 'committing_genesis';
    let currentPhase: IgnitionPhase | undefined;
    const storyId = path.basename(repoDir);
    const setPhase = (phase: IgnitionPhase) => {
      currentPhase = phase;
      input.onPhase?.(phase);
    };
    const stateFile = this.options.stateDir ? path.join(this.options.stateDir, `${path.basename(repoDir)}.json`) : undefined;
    let runtime: Record<string, unknown> = {};
    try { if (stateFile && fs.existsSync(stateFile)) runtime = JSON.parse(readTextNormalized(stateFile)) as Record<string, unknown>; } catch { /* replace corrupt runtime state */ }
    let ignition = (runtime.ignition && typeof runtime.ignition === 'object' ? runtime.ignition : {}) as Record<string, unknown>;
    const saveIgnition = () => {
      if (!stateFile) return;
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      runtime = { ...runtime, ignition };
      writeTextNormalized(stateFile, JSON.stringify(runtime, null, 2) + '\n');
    };

    try {
      initStoryRepo(repoDir, { profile: input.narrativeProfile });
      input.onCheckpoint?.('repo', 'done');
      if (input.gitAuthor) {
        const fs = await import('node:fs');
        fs.appendFileSync(
          path.join(repoDir, '.git', 'config'),
          `\n[user]\n\tname = ${input.gitAuthor.name}\n\temail = ${input.gitAuthor.email}\n`,
          'utf8'
        );
      }

      let archiveSummary = typeof ignition.archiveSummary === 'string' ? ignition.archiveSummary : '';
      let starterArchiveIndex = typeof ignition.starterArchiveIndex === 'string' ? ignition.starterArchiveIndex : '';
      let starterArchiveDir = typeof ignition.archiveDir === 'string' ? ignition.archiveDir : '';
      let starterArchiveIndexPath = typeof ignition.archiveIndexPath === 'string' ? ignition.archiveIndexPath : '';
      const shouldIngest = !!input.seedArchive
        && input.ingestAction !== 'skip'
        && input.ingestCompleted !== true
        && (input.ingestAction === 'continue' || input.ingestCompleted === false || ignition.ingest_done !== true);
      if (input.ingestAction === 'skip') {
        const message = 'Skipped remaining ingestion; kept existing entities.';
        ignition = { ...ignition, ingest_done: true, ingestCompleted: true, indexes_done: false, bootstrap_done: true };
        saveIgnition();
        input.onIngestionComplete?.(true);
        input.onCheckpoint?.('archives', 'skipped', message);
        input.onCheckpoint?.('entities', 'skipped', message);
      } else if (shouldIngest) {
        ignition = { ...ignition, ingestCompleted: false };
        saveIgnition();
        input.onCheckpoint?.('archives', 'running');
        setPhase('splitting_bible');
        const ingested = await this.options.slot2Service.ingestArchive(repoDir, {
          ...input.seedArchive!,
          resumePartial: input.ingestAction === 'continue' || input.ingestCompleted === false,
          ingestMaxSteps: input.ingestMaxSteps,
          signal: input.signal,
          onProgress: input.onProgress,
          onPhase: setPhase,
        });
        starterArchiveDir = ingested.archiveDir;
        starterArchiveIndexPath = ingested.indexPath;
        const idxPath = path.join(repoDir, ingested.indexPath);
        try {
          starterArchiveIndex = readTextNormalized(idxPath).trim();
          archiveSummary = summarizeArchiveIndex(starterArchiveIndex);
        } catch {
          archiveSummary = `Ingested archive at ${ingested.archiveDir}`;
        }
        ignition = {
          ...ignition,
          ingest_done: true,
          ingestCompleted: true,
          archiveSummary,
          starterArchiveIndex,
          archiveDir: starterArchiveDir,
          archiveIndexPath: starterArchiveIndexPath,
        };
        saveIgnition();
        input.onIngestionComplete?.(true);
        input.onCheckpoint?.('archives', 'done');
      } else {
        if (input.seedArchive && input.ingestCompleted === undefined && ignition.ingest_done === true) {
          ignition = { ...ignition, ingestCompleted: true };
          saveIgnition();
          input.onIngestionComplete?.(true);
        }
        input.onCheckpoint?.('archives', 'skipped');
      }

      if (!starterArchiveDir && input.seedArchive) {
        const safeName = input.seedArchive.sourceName
          .toLowerCase()
          .replace(/[^a-z0-9_]+/g, '_')
          .replace(/^_+|_+$/g, '');
        const candidate = `archives/${safeName}`;
        if (safeName && fs.existsSync(path.join(repoDir, candidate))) {
          starterArchiveDir = candidate;
          starterArchiveIndexPath = `${candidate}/INDEX.md`;
        }
      }
      const archiveDirs = listArchiveDirs(repoDir, starterArchiveDir);
      starterArchiveDir = archiveDirs[0] ?? '';
      starterArchiveIndexPath = starterArchiveDir && fs.existsSync(path.join(repoDir, starterArchiveDir, 'INDEX.md'))
        ? `${starterArchiveDir}/INDEX.md`
        : '';

      if (ignition.indexes_done !== true) {
        // Refresh deterministic indexes before Author synthesis and genesis bootstrap.
        setPhase('refreshing_indexes');
        rebuildEntityIndex(repoDir);
        rebuildTimeline(repoDir);
        ignition = { ...ignition, indexes_done: true };
        saveIgnition();
      }

      // 1. Slot 2 drafts author_intent.md so Slot 1 stays a persistent Author session.
      setPhase('synthesizing_intent');
      input.onCheckpoint?.('intent', ignition.intent_done === true ? 'skipped' : 'running');
      let authorIntent = typeof ignition.authorIntent === 'string' ? ignition.authorIntent : '';
      if (ignition.intent_done === true) {
        const intentPath = path.join(repoDir, 'author_intent.md');
        const cachedIntent = fs.existsSync(intentPath) ? readTextNormalized(intentPath) : authorIntent;
        authorIntent = this.cleanAndTraceAuthorIntent(cachedIntent, storyId);
        if (cachedIntent !== authorIntent && fs.existsSync(intentPath)) {
          writeTextNormalized(intentPath, authorIntent + '\n');
        }
        if (!isValidAuthorIntent(authorIntent)) {
          ignition = { ...ignition, intent_done: false };
          saveIgnition();
        } else if (ignition.authorIntent !== authorIntent) {
          ignition = { ...ignition, authorIntent };
          saveIgnition();
        }
      }
      if (ignition.intent_done !== true) {
        const slotCtx = await fetchSlotCtx(this.options.client, this.options.fallbackNCtx, input.signal);
        const intentPrompt = loadPrompt('slot1_author_intent', this.options.promptsDir);
        const requestHead = [
          `Premise:\n${input.premise}`,
          ...(archiveSummary ? ['', `Concise Seed Archive Summary:\n${archiveSummary}`] : []),
        ];
        // System message plus the user message as sent, without the digest body.
        const fixedInputText = [intentPrompt, ...requestHead, '', 'On-Disk Canon Digest:'].join('\n');
        const canonDigestBudget = Math.max(256, derivePreloadBudget(slotCtx, fixedInputText));
        const canonDigest = buildCanonDigest(
          repoDir,
          starterArchiveDir,
          starterArchiveIndexPath,
          canonDigestBudget
        );
        const baseIntentRequest = [
          ...requestHead,
          ...(canonDigest ? [
            '',
            `On-Disk Canon Digest (token budget: ${canonDigestBudget}):`,
            canonDigest,
          ] : []),
        ].join('\n');
        const requestIntent = async (content: string, phase: 'genesis_intent' | 'genesis_intent_retry') => this.options.scheduler.run(
          { slotId: 2, priority: 'HIGH', signal: input.signal },
          (slotSignal) => this.options.client.chatCompletions({
            id_slot: 2,
            cache_prompt: true,
            temperature: 0.5,
            chat_template_kwargs: { enable_thinking: false },
            messages: [
              { role: 'system', content: intentPrompt },
              { role: 'user', content },
            ],
            signal: slotSignal,
            onToken: (token) => input.onToken?.(token),
            traceMeta: { storyId, phase },
          })
        );
        let generatedIntent = await requestIntent(baseIntentRequest, 'genesis_intent');
        authorIntent = this.cleanAndTraceAuthorIntent(generatedIntent.content, storyId);
        if (!isValidAuthorIntent(authorIntent)) {
          console.warn('[SessionZero] author intent retry', {
            rawLength: generatedIntent.content.length,
            cleanedLength: authorIntent.length,
            reason: authorIntent.length === 0 ? 'empty_after_cleaning' : /\[PENDING\b/i.test(authorIntent) ? 'pending_placeholder' : /Runtime Meter:/i.test(authorIntent) ? 'runtime_meter' : 'bare_markdown_heading',
          });
          generatedIntent = await requestIntent([
            baseIntentRequest,
            '',
            'Correction: return a non-empty, concrete author_intent.md with no [PENDING: placeholders and no Runtime Meter footer. Use the premise and supplied canon digest. Output only the Markdown document.',
          ].join('\n'), 'genesis_intent_retry');
          authorIntent = this.cleanAndTraceAuthorIntent(generatedIntent.content, storyId);
        }
        if (!isValidAuthorIntent(authorIntent)) {
          console.warn('[SessionZero] author intent rejected', {
            rawLength: generatedIntent.content.length,
            cleanedLength: authorIntent.length,
            reason: authorIntent.length === 0 ? 'empty_after_cleaning' : /\[PENDING\b/i.test(authorIntent) ? 'pending_placeholder' : /Runtime Meter:/i.test(authorIntent) ? 'runtime_meter' : 'bare_markdown_heading',
          });
          throw new Error('Author Intent synthesis returned empty content or [PENDING: placeholders after one retry.');
        }
        writeTextNormalized(path.join(repoDir, 'author_intent.md'), authorIntent + '\n');
        ignition = { ...ignition, intent_done: true, authorIntent };
        saveIgnition();
        input.onCheckpoint?.('intent', 'done');
      } else if (!fs.existsSync(path.join(repoDir, 'author_intent.md'))) {
        writeTextNormalized(path.join(repoDir, 'author_intent.md'), authorIntent + '\n');
      }

      // 2. Slot 2 creates starter entities/*.md and populates desk_showrunner.md & desk_stage.md
      const runnerSystemPrompt = `${this.slot2AssistantPrompt}\n\n${this.genesisPrompt}`;
      const runner = new Slot2AgentRunner({
        client: this.options.client,
        scheduler: this.options.scheduler,
        repoDir,
        systemPrompt: runnerSystemPrompt,
        priority: 'NORMAL',
        revertOnFailure: true,
        maxSteps: this.options.maxSteps,
        maxDurationMs: this.options.maxDurationMs,
        reasoningBudget: this.options.reasoningBudget,
        reasoningBudgetMessage: this.options.reasoningBudgetMessage,
      });

      if (ignition.bootstrap_done !== true) {
        input.onCheckpoint?.('entities', 'running');
        const snapshot = this.options.slot2Service.buildFreshSnapshot(repoDir);
        const taskLines = [
          'Bootstrap starter entities/*.md and initial desk_showrunner.md / desk_stage.md pointers based on author_intent.md below. Preserve any Story Bible canon already extracted; do not overwrite or contradict it.',
          'Respect each existing opening Epoch name from ingestion (for example ## Epoch: Opening or ## Epoch: main). Do not add a mismatched ## Epoch: main; use an existing opening epoch, and use main only for a new entity with no established epoch.',
          'Every active core entity must have a concrete ### Stage subsection in its opening epoch covering visible appearance, voice/speech habits, current phase stance, and immediate boundaries. Keep secrets and non-visible facts in ### Showrunner.',
          'Check that unmet or off-stage characters are not on desk_stage.md (or are labeled OFF-STAGE), and follow each entity\'s source: backlink when its summary lacks a detail you need.',
          'desk_stage.md must link the active opening cast, not only world/setting entities, with both [[entities/<slug>.md#Invariants]] and [[entities/<slug>.md#<epoch>/Stage]] pointers.',
          'Preserve existing valid canon and populate each standing debts.yaml debt/bargain already in force at the starting phase with entities: [...] using valid entity slugs.',
          'If reader_taste.md is missing or empty, extract explicit tone, POV, tense, or prose-style rules stated in the premise or Story Bible; do not invent preferences if none are stated.',
          ...(starterArchiveIndexPath ? [
            `Include a relevant Story Bible archive pointer in desk_showrunner.md, such as [[${starterArchiveIndexPath}]] and a timeline section pointer when one exists. Actual archive directory: ${starterArchiveDir}.`,
          ] : []),
          'When entities/*.md already exist on disk, inspect them and patch them in place with str_replace, preserving existing invariants, epochs, aliases, and traits. Do NOT overwrite an existing entity file with `cat >`.',
          'Only create files or sections that are actually missing (such as ### Stage, desk_showrunner.md or desk_stage.md pointers, or a missing core entity like the setting/world).',
          'Never `touch` or overwrite existing files under archives/; check the Archives listing in the snapshot first.',
          'Do NOT run git commit.',
          '',
          authorIntent,
        ];
        const slotCtx = await fetchSlotCtx(this.options.client, this.options.fallbackNCtx, input.signal);
        const preload = buildBootstrapPreload(
          repoDir,
          derivePreloadBudget(
            slotCtx,
            [runnerSystemPrompt, snapshot, ...taskLines].join('\n'),
            this.options.compactionWarnRatio ?? DEFAULT_COMPACTION_WARN_RATIO
          )
        );
        await runner.run({
          freshSnapshot: snapshot,
          task: [...taskLines, ...(preload ? ['', preload] : [])].join('\n'),
          signal: input.signal,
          onProgress: input.onProgress,
          traceMeta: {
            storyId,
            phase: 'slot2_bootstrap',
          },
        });
        ignition = { ...ignition, bootstrap_done: true };
        saveIgnition();
        input.onCheckpoint?.('entities', 'done');
      } else {
        input.onCheckpoint?.('entities', 'skipped');
      }

      let bootstrapIssues = validateGenesisBootstrap(repoDir);
      if (bootstrapIssues.length > 0) {
        await runner.run({
          freshSnapshot: this.options.slot2Service.buildFreshSnapshot(repoDir),
          task: [
            'Repair these deterministic Session Zero bootstrap issues without running git commit:',
            ...bootstrapIssues.map((issue) => `- ${issue}`),
            'Preserve established canon and Epoch names. Keep active core cast linked from desk_stage.md with valid #<epoch>/Stage pointers and concrete ### Stage subsections.',
          ].join('\n'),
          signal: input.signal,
          onProgress: input.onProgress,
          traceMeta: { storyId, phase: 'slot2_bootstrap_repair' },
        });
        bootstrapIssues = validateGenesisBootstrap(repoDir);
        if (bootstrapIssues.length > 0) {
          throw new Error(`Genesis bootstrap validation failed after repair: ${bootstrapIssues.join('; ')}`);
        }
      }

      setPhase('committing_genesis');
      input.onCheckpoint?.('unit_00', 'running');
      let commitRes = commitUnit(repoDir, 'unit_00', { message: 'genesis' });
      if (!commitRes.ok) {
        const errs = commitRes.errors
          .map((e) => `- [${e.code}] ${e.file ?? ''} ${e.message}`.trim())
          .join('\n');
        await runner.run({
          freshSnapshot: this.options.slot2Service.buildFreshSnapshot(repoDir),
          task: `Genesis commitUnit("unit_00") failed lintRepo:\n${errs}\nFix these issues without running git commit.`,
          signal: input.signal,
          onProgress: input.onProgress,
          traceMeta: { storyId, phase: 'slot2_genesis_lint_repair' },
        });
        commitRes = commitUnit(repoDir, 'unit_00', { message: 'genesis' });
        if (!commitRes.ok) {
          throw new Error(
            `Genesis commitUnit("unit_00") failed: ${commitRes.errors.map((e) => e.message).join('; ')}`
          );
        }
      }

      input.onCheckpoint?.('unit_00', 'done');

      return {
        repoDir,
        unitId: 'unit_00',
        tag: commitRes.tag,
        commitHash: commitRes.commitHash,
        authorIntent,
      };
    } catch (error) {
      if (error && typeof error === 'object' && currentPhase && !('phase' in error && (error as { phase?: string }).phase)) {
        (error as { phase?: IgnitionPhase }).phase = currentPhase;
      }
      throw error;
    }
  }
}

export function validateGenesisBootstrap(repoDir: string): string[] {
  const issues: string[] = [];
  const intentPath = path.join(repoDir, 'author_intent.md');
  if (!fs.existsSync(intentPath) || !isValidAuthorIntent(readTextNormalized(intentPath))) {
    issues.push('author_intent.md must exist and contain a non-empty concrete body without [PENDING: placeholders or only a heading/footer.');
  }

  const entityDir = path.join(repoDir, 'entities');
  const entities: Array<{ slug: string; kind: string; status: string; isRedirect: boolean; text: string; invariantsRaw: string; epochs: import('@story-harness/repo').ParsedEntity['epochs'] }> = [];
  if (fs.existsSync(entityDir)) {
    for (const name of fs.readdirSync(entityDir).filter((entry) => /\.md$/i.test(entry) && entry.toLowerCase() !== 'index.md')) {
      const slug = name.replace(/\.md$/i, '');
      const text = readTextNormalized(path.join(entityDir, name));
      try {
        const parsed = parseEntityMarkdown(slug, text);
        entities.push({
          slug,
          kind: parsed.frontmatter.kind?.toLowerCase() ?? '',
          status: parsed.frontmatter.status.toLowerCase(),
          isRedirect: parsed.isRedirect,
          text,
          invariantsRaw: parsed.invariantsRaw,
          epochs: parsed.epochs,
        });
      } catch (error) {
        issues.push(`entities/${name} could not be inspected: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const isCore = (entity: { kind: string; isRedirect: boolean }) =>
    !entity.isRedirect && !['setting', 'world', 'location', 'rule'].includes(entity.kind);
  const coreEntities = entities.filter(isCore);
  const deskPath = path.join(repoDir, 'desk_stage.md');
  const desk = fs.existsSync(deskPath) ? readTextNormalized(deskPath) : '';
  const deskLinks = [...desk.matchAll(/\[\[(entities\/[^#\]|]+\.md)(?:#([^\]|]+))?(?:\|[^\]]*)?\]\]/g)]
    .map((match) => ({ slug: path.basename(match[1]!).replace(/\.md$/i, ''), fragment: match[2] ?? '' }));
  const linkedSlugs = new Set(deskLinks.map((link) => link.slug));

  if (coreEntities.length > 0 && !coreEntities.some((entity) => linkedSlugs.has(entity.slug))) {
    issues.push('desk_stage.md must link at least one non-setting active opening entity from entities/.');
  }

  for (const entity of coreEntities.filter((candidate) => candidate.status === 'active' && linkedSlugs.has(candidate.slug))) {
    if (countTokens(entity.invariantsRaw) <= 0) {
      issues.push(`Active core entity entities/${entity.slug}.md must have non-empty H2 ## Invariants; H1 # Invariants is ignored by the parser.`);
    }
    const stageContent = entity.epochs
      .map((epoch) => epoch.sections.Stage?.trim() ?? '')
      .find((content) => content.length > 0);
    if (!stageContent) {
      issues.push(`Active core entity entities/${entity.slug}.md linked from desk_stage.md must contain non-empty ### Stage content.`);
    }
    if (!deskLinks.some((link) => link.slug === entity.slug && link.fragment === 'Invariants')) {
      issues.push(`desk_stage.md must include [[entities/${entity.slug}.md#Invariants]] for the active cast.`);
    }
    if (!deskLinks.some((link) => link.slug === entity.slug && /(?:^|\/)Stage$/.test(link.fragment))) {
      issues.push(`desk_stage.md must point to entities/${entity.slug}.md#<epoch>/Stage.`);
    }
  }
  return issues;
}

function buildCanonDigest(
  repoDir: string,
  archiveDir: string,
  archiveIndexPath: string,
  budgetTokens: number
): string {
  const entityDir = path.join(repoDir, 'entities');
  const entityFiles = fs.existsSync(entityDir)
    ? fs.readdirSync(entityDir)
      .filter((name) => /\.md$/i.test(name) && name.toLowerCase() !== 'index.md')
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ label: `entities/${name}`, content: readTextNormalized(path.join(entityDir, name)) }))
    : [];
  const debtsPath = path.join(repoDir, 'debts.yaml');
  const debts = fs.existsSync(debtsPath) ? readTextNormalized(debtsPath) : '';
  const archiveDirs = listArchiveDirs(repoDir, archiveDir);
  const archiveIndexes = archiveDirs
    .map((dir) => dir === archiveDir && archiveIndexPath ? archiveIndexPath : `${dir}/INDEX.md`)
    .filter((file) => fs.existsSync(path.join(repoDir, file)))
    .map((file) => ({ label: file, content: readTextNormalized(path.join(repoDir, file)) }));
  const archiveFiles = archiveDirs
    .flatMap((dir) => listMarkdownFiles(path.join(repoDir, dir)))
    .filter((file) => path.basename(file).toLowerCase() !== 'index.md');
  const openingSections = collectOpeningArchiveSections(repoDir, archiveFiles);

  if (entityFiles.length === 0 && !debts && archiveIndexes.length === 0 && openingSections.length === 0) return '';

  const blocks: string[] = ['# On-Disk Canon Digest'];
  const addFullBlock = (heading: string, fileBlocks: Array<{ label: string; content: string }>) => {
    const headingBlock = `## ${heading}`;
    if (countTokens([blocks.join('\n\n'), headingBlock].filter(Boolean).join('\n\n')) > budgetTokens) return;
    blocks.push(headingBlock);
    for (const file of fileBlocks) {
      const fileBlock = `#### ${file.label}\n${file.content.trim()}`;
      const candidate = [...blocks, fileBlock].join('\n\n');
      if (countTokens(candidate) <= budgetTokens) {
        blocks.push(fileBlock);
      } else {
        const omission = `Omitted: ${file.label} — full content does not fit the remaining canon-digest token budget.`;
        if (countTokens([...blocks, omission].join('\n\n')) <= budgetTokens) blocks.push(omission);
      }
    }
  };

  addFullBlock('Existing entities', entityFiles);

  blocks.push('## Opening hooks: debts.yaml');
  if (debts) {
    const candidate = [...blocks, debts.trim()].join('\n\n');
    if (countTokens(candidate) <= budgetTokens) blocks.push(debts.trim());
    else {
      const omission = 'Omitted: debts.yaml — full content does not fit the remaining canon-digest token budget.';
      if (countTokens([...blocks, omission].join('\n\n')) <= budgetTokens) blocks.push(omission);
    }
  } else {
    blocks.push('(none)');
  }

  blocks.push('## Story Bible archive');
  if (archiveDirs.length > 0) {
    blocks.push(`${archiveDirs.length === 1 ? 'Archive directory' : 'Archive directories'}: ${archiveDirs.join(', ')}`);
  } else {
    blocks.push('(no archive directory found)');
  }
  if (archiveIndexes.length > 0) {
    blocks.push(`Actual archive index path${archiveIndexes.length === 1 ? '' : 's'}: ${archiveIndexes.map((entry) => entry.label).join(', ')}`);
  } else {
    blocks.push('(no archive INDEX.md found)');
  }
  addFullBlock('Archive indexes', archiveIndexes);

  blocks.push('### Relevant opening source text');
  for (const section of openingSections) {
    const sectionBlock = `#### ${section.label}\n${section.content.trim()}`;
    const candidate = [...blocks, sectionBlock].join('\n\n');
    if (countTokens(candidate) <= budgetTokens) {
      blocks.push(sectionBlock);
    } else {
      const omission = `Omitted: ${section.label} — full section does not fit the remaining canon-digest token budget.`;
      if (countTokens([...blocks, omission].join('\n\n')) <= budgetTokens) blocks.push(omission);
    }
  }
  if (openingSections.length === 0) blocks.push('(no matching opening section found)');

  return blocks.join('\n\n').trim();
}

/** Existing entities (so bootstrap patches rather than overwrites) and archive indexes. */
function buildBootstrapPreload(repoDir: string, budgetTokens: number): string {
  const entityDir = path.join(repoDir, 'entities');
  const entityFiles = fs.existsSync(entityDir)
    ? fs.readdirSync(entityDir)
      .filter((name) => /\.md$/i.test(name) && name.toLowerCase() !== 'index.md')
      .sort((a, b) => a.localeCompare(b))
      .map((name) => `entities/${name}`)
    : [];
  const indexFiles = listArchiveDirs(repoDir, '')
    .map((dir) => `${dir}/INDEX.md`)
    .filter((file) => fs.existsSync(path.join(repoDir, file)));
  const files = [...entityFiles, ...indexFiles];
  if (files.length === 0) return '';

  const preload = createPreload(budgetTokens);
  for (const file of files) {
    preload.add(
      preloadFileBlock(file, readTextNormalized(path.join(repoDir, file))),
      entityFiles.includes(file) ? `${preloadOmission(file)} Do so before editing it.` : preloadOmission(file)
    );
  }
  return ['### Preloaded Files (current on-disk contents)', preload.text()].join('\n\n');
}

function listArchiveDirs(repoDir: string, preferredDir: string): string[] {
  const archiveRoot = path.join(repoDir, 'archives');
  if (!fs.existsSync(archiveRoot)) return [];
  const existing = fs.readdirSync(archiveRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `archives/${entry.name}`)
    .sort((a, b) => a.localeCompare(b));
  return preferredDir && existing.includes(preferredDir)
    ? [preferredDir, ...existing.filter((dir) => dir !== preferredDir)]
    : existing;
}

function listMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(fullPath);
    }
  };
  visit(dir);
  return files.sort((a, b) => a.localeCompare(b));
}

function collectOpeningArchiveSections(repoDir: string, files: string[]): Array<{ label: string; content: string }> {
  const matches: Array<{ label: string; content: string }> = [];
  for (const file of files) {
    const siblingSectionsDir = path.join(path.dirname(file), 'sections');
    if (fs.existsSync(siblingSectionsDir) && listMarkdownFiles(siblingSectionsDir).length > 0) continue;
    const text = readTextNormalized(file);
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index++) {
      const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[index]!);
      if (!heading || !/\b(intro(?:duction)?|premise|theme|timeline|opening|overview|summary)\b/i.test(heading[2]!)) continue;
      const level = heading[1]!.length;
      let end = index + 1;
      while (end < lines.length) {
        const nextHeading = /^(#{1,6})\s+/.exec(lines[end]!);
        if (nextHeading && nextHeading[1]!.length <= level) break;
        end++;
      }
      const sectionTitle = heading[2]!;
      const sectionText = lines.slice(index, end).join('\n');
      if (/^\s*(opening|overview)\s*$/i.test(sectionTitle)
        && /^#{2,6}\s+(?:intro(?:duction)?|premise|timeline|theme)\b/im.test(sectionText)) {
        continue;
      }
      matches.push({
        label: path.relative(repoDir, file).replace(/\\/g, '/'),
        content: lines.slice(index, end).join('\n'),
      });
    }
  }
  matches.sort((a, b) => openingSectionPriority(a.content) - openingSectionPriority(b.content));
  if (matches.length > 0) return matches;
  const firstSource = files[0];
  return firstSource
    ? [{ label: path.relative(repoDir, firstSource).replace(/\\/g, '/'), content: readTextNormalized(firstSource) }]
    : [];
}

function openingSectionPriority(section: string): number {
  const heading = section.match(/^#{1,6}\s+(.+)$/m)?.[1] ?? '';
  if (/\b(intro(?:duction)?|premise|overview)\b/i.test(heading)) return 0;
  if (/\btimeline\b/i.test(heading)) return 1;
  if (/\btheme\b/i.test(heading)) return 2;
  return 3;
}

function summarizeArchiveIndex(index: string): string {
  const lines = index.split('\n').map((line) => line.trim()).filter(Boolean);
  const summaryHeading = lines.findIndex((line) => /^#{1,3}\s+(summary|overview|canon summary)\b/i.test(line));
  let selected: string[];
  if (summaryHeading >= 0) {
    const afterHeading = lines.slice(summaryHeading + 1);
    const nextHeading = afterHeading.findIndex((line) => /^#{1,3}\s/.test(line));
    selected = afterHeading.slice(0, nextHeading >= 0 ? nextHeading : undefined);
  } else {
    selected = lines.filter((line) => !/^#{1,6}\s/.test(line) && !/^[-*]\s+\[[^\]]+\]\([^)]*\)/.test(line));
  }
  const summary = selected.join('\n').slice(0, 1800).trim();
  return summary || 'The archive INDEX.md is a navigation-only table of contents; consult its linked source sections for canon.';
}
