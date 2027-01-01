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
  ensureRepoId,
  initStoryRepo,
  rebuildEntityIndex,
  rebuildTimeline,
  readTextNormalized,
  writeTextNormalized,
  runGit,
  parseEntityMarkdown,
  countTokens,
} from '@story-harness/repo';
import {
  ArchiveBriefSchema,
  GenesisTaxonomyConfigSchema,
  SectionRouteSchema,
  ProjectionSpecSchema,
  type ArchiveBrief,
  type ProjectionSpec,
  type GenesisTaxonomyConfig,
  type SectionRoute,
  type NarrativeProfile,
} from '@story-harness/shared';
import type { GenesisStep, GenesisStepStatus } from '@story-harness/shared';
import {
  createPreload,
  derivePreloadBudget,
  fetchSlotCtx,
  preloadFileBlock,
} from './preloadBudget.ts';
import { deskBudgetsOf, type BudgetSource } from './budgets.ts';
import {
  GENESIS_UNIT_ID,
  extractT0Anchor,
  isSettingKind,
  listAllArchiveSections,
  listArchiveDirs,
  renderDesks,
  reportStage,
  renderGenesisUnit,
  seedDesks,
  seedEntitiesFromFile,
  seedThreadsAndTaste,
  selectIntentSections,
  writeReaderTaste,
  type ArchiveSection,
  type GenesisCallContext,
  type WrittenEntity,
} from './genesisSeeding.ts';
import { Slot0Writer } from './slot0Writer.ts';
import { Slot1Session, type Slot1SessionOptions } from './slot1Session.ts';
import { cleanAuthorIntent, isValidAuthorIntent } from './authorIntent.ts';
import { loadPrompt } from './prompts.ts';
export { cleanAuthorIntent, isValidAuthorIntent };
import {
  compileStructuredCanon,
  planStage1Batches,
  runStage01PhaseT0,
  runStage01Triage,
  type Stage01Runner,
  type Stage01Section,
} from './genesisStage01.ts';
import { writeCraftConstraints } from './genesisPasses.ts';
import type { IngestArchiveInput, Slot2Service } from './slot2Service.ts';
import { reconcileStoryState } from './storyManager.ts';

export interface SessionZeroOptions {
  client: LlamaClient;
  scheduler: SlotScheduler;
  slot2Service: Slot2Service;
  promptsDir?: string;
  includeLayoutExamples?: boolean;
  stateDir?: string;
  fallbackNCtx?: number;
  /** Profile budget slot count; overrides llama-server's reported total slots. */
  budgetSlots?: number;
  /** Profile-derived slot context and desk limits. */
  budgets?: BudgetSource;
  compactionWarnRatio?: number;
  /** Limits for the bootstrap/repair Slot 2 runner; runner defaults apply when omitted. */
  maxSteps?: number;
  maxDurationMs?: number;
  reasoningBudget?: number;
  reasoningBudgetMessage?: string;
  onTrace?: (event: LlmTraceEvent) => void;
  /** Profile-derived settings for the Slot 1 session anchored once genesis is committed. */
  slot1?: Partial<Pick<Slot1SessionOptions, 'ctxLimit' | 'deskShowrunnerBudget' | 'toolBudgetTokens' | 'nonToolBudgetTokens' | 'budgetMessage' | 'compactionWarnTokens' | 'budgets'>>;
}

export interface IgniteStoryInput {
  premise: string;
  narrativeProfile?: Partial<NarrativeProfile>;
  /** User-written prose preferences; kept as is in reader_taste.md. */
  readerTaste?: string;
  seedArchive?: IngestArchiveInput;
  /** Optional hints for how to read the work (entity kinds, T0, time and knowledge cues). */
  taxonomy?: GenesisTaxonomyConfig;
  ingestAction?: 'continue' | 'skip';
  ingestMaxSteps?: number;
  ingestCompleted?: boolean;
  /** Forces legacy Mode 3 chunked route/distill/sort instead of Stage 0+1 structured compilation. */
  forceChunked?: boolean;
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
 * - igniteStory(): repo init and archive chunking, author_intent.md synthesis fixing T0, then
 *   entities, open threads and desks conditioned on it (see genesisSeeding.ts), the genesis
 *   commit tagged unit_00, and only then fresh Slot 1 and Slot 0 sessions.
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
      slot: this.options.scheduler.resolveSlot('assistant'),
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
      { role: 'showrunner', priority: 'HIGH', signal },
      (slotSignal, physicalSlotId) =>
        this.options.client.chatCompletions({
          id_slot: physicalSlotId,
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
   * Premise, archive indexes, then sections in document order (model-selected if too large).
   * `core` is what was preloaded, so the reading brief can reuse the selection.
   */
  private async buildIntentRequest(
    genesis: GenesisCallContext, repoDir: string, premise: string, intentPrompt: string, extra = '', excludePaths?: Set<string>
  ): Promise<{ request: string; core: ArchiveSection[] }> {
    const indexText = listArchiveDirs(repoDir)
      .map((dir) => `${dir}/INDEX.md`)
      .filter((file) => fs.existsSync(path.join(repoDir, file)))
      .map((file) => preloadFileBlock(file, readTextNormalized(path.join(repoDir, file))))
      .join('\n\n');
    const head = [`Premise:\n${premise}`, ...(extra ? ['', extra] : []), ...(indexText ? ['', indexText] : [])].join('\n');
    let sections = listAllArchiveSections(repoDir).filter((s) => !excludePaths?.has(s.path));
    if (sections.length === 0) return { request: head, core: [] };

    const slotCtx = await this.slotCtx(genesis.signal);
    const budget = derivePreloadBudget(slotCtx, [intentPrompt, head].join('\n'));
    if (countTokens(this.sectionBlocks(repoDir, sections).join('\n\n')) > budget) {
      sections = await selectIntentSections(genesis, repoDir, premise, indexText);
    }
    return { request: this.withSections(repoDir, head, sections, budget), core: sections };
  }

  private sectionBlocks(repoDir: string, sections: ArchiveSection[]): string[] {
    return sections.map((s) => preloadFileBlock(s.path, readTextNormalized(path.join(repoDir, s.path))));
  }

  private withSections(repoDir: string, head: string, sections: ArchiveSection[], budget: number): string {
    const preload = createPreload(budget);
    const blocks = this.sectionBlocks(repoDir, sections);
    sections.forEach((section, i) => preload.add(blocks[i]!, `Omitted (does not fit): ${section.path}`));
    return sections.length > 0 ? `${head}\n\n${preload.text()}` : head;
  }

  private async deskBudgets(signal?: AbortSignal): Promise<GenesisCallContext['deskBudgets']> {
    const budgets = await this.options.budgets?.refresh(signal);
    return budgets && { showrunner: budgets.deskShowrunnerTokens, stage: budgets.deskStageTokens };
  }

  private async slotCtx(signal?: AbortSignal): Promise<number> {
    if (this.options.budgets) return (await this.options.budgets.refresh(signal)).slotCtx;
    return fetchSlotCtx(this.options.client, this.options.fallbackNCtx, signal, this.options.budgetSlots);
  }

  /** Discards any earlier session state and anchors Slot 1 and Slot 0 to the committed repo. */
  private async anchorSlotSessions(repoDir: string, storyId: string, repoId: string, signal?: AbortSignal): Promise<void> {
    const { client, scheduler, slot2Service, promptsDir, stateDir } = this.options;
    if (!stateDir) return;
    const stateFile = path.join(stateDir, `${storyId}.json`);
    let state: Record<string, unknown> = {};
    try { state = JSON.parse(readTextNormalized(stateFile)) as Record<string, unknown>; } catch { /* nothing to keep */ }
    const { slot1Messages: _messages, slot1PendingNotes: _notes, checkpoints: _checkpoints, ...rest } = state;
    writeTextNormalized(stateFile, JSON.stringify({ ...rest, repoId }, null, 2) + '\n');
    const ctxLimit = this.options.slot1?.ctxLimit ?? await this.slotCtx(signal);
    // The constructor builds the initial messages, checkpoints unit_00 and persists both.
    new Slot1Session({
      ...this.options.slot1,
      client,
      scheduler,
      slot2Service,
      repoDir,
      promptsDir,
      stateDir,
      ctxLimit,
      budgetSlots: this.options.budgetSlots,
      budgets: this.options.budgets,
    });
    new Slot0Writer({ client, scheduler, promptsDir, stateDir, storyId }).anchorFreshSet(storyId, repoId);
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
    const stateFile = this.options.stateDir ? path.join(this.options.stateDir, `${storyId}.json`) : undefined;
    let runtime: Record<string, unknown> = {};
    let ignition: Record<string, unknown> = {};
    const saveIgnition = () => {
      if (!stateFile) return;
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      runtime = { ...runtime, ignition };
      writeTextNormalized(stateFile, JSON.stringify(runtime, null, 2) + '\n');
    };

    try {
      initStoryRepo(repoDir, { profile: input.narrativeProfile });
      // Only state stamped for this repo may be resumed.
      if (this.options.stateDir) reconcileStoryState(this.options.stateDir, storyId, repoDir);
      try { if (stateFile && fs.existsSync(stateFile)) runtime = JSON.parse(readTextNormalized(stateFile)) as Record<string, unknown>; } catch { /* replace corrupt runtime state */ }
      if (runtime.ignition && typeof runtime.ignition === 'object') ignition = runtime.ignition as Record<string, unknown>;
      const repoId = ensureRepoId(repoDir)!;
      input.onCheckpoint?.('repo', 'done');
      if (input.readerTaste?.trim()) writeReaderTaste(repoDir, input.readerTaste);
      if (input.gitAuthor) {
        fs.appendFileSync(
          path.join(repoDir, '.git', 'config'),
          `\n[user]\n\tname = ${input.gitAuthor.name}\n\temail = ${input.gitAuthor.email}\n`,
          'utf8'
        );
      }

      // 1. Copy and chunk the archive. No model is called here.
      // A chunked archive is never copied again: a resume may name its source differently.
      const chunked = ignition.ingest_done === true && listArchiveDirs(repoDir).length > 0;
      const shouldIngest = !!input.seedArchive
        && input.ingestAction !== 'skip'
        && input.ingestCompleted !== true
        && !chunked;
      if (input.ingestAction === 'skip') {
        const message = 'Skipped remaining ingestion; kept existing entities.';
        ignition = { ...ignition, ingest_done: true, seeding_skipped: true, entities_done: false, threads_done: false, bootstrap_done: false };
        saveIgnition();
        input.onCheckpoint?.('archives', 'skipped', message);
        input.onCheckpoint?.('entities', 'skipped', message);
      } else if (shouldIngest) {
        // An unfinished canon pass invalidates everything built from it.
        ignition = {
          ...ignition, ingestCompleted: false, entities_done: false, threads_done: false, bootstrap_done: false,
          // A fresh upload invalidates everything compiled from the old one.
          ...(input.ingestAction === 'continue' || input.ingestCompleted === false ? {} : { routes: {}, seeded_sections: [], brief: undefined, compiled: [], thread_notes: undefined }),
        };
        saveIgnition();
        input.onCheckpoint?.('archives', 'running');
        setPhase('splitting_bible');
        await this.options.slot2Service.ingestArchive(repoDir, {
          ...input.seedArchive!,
          resumePartial: input.ingestAction === 'continue' || input.ingestCompleted === false,
          ingestMaxSteps: input.ingestMaxSteps,
          signal: input.signal,
          onProgress: input.onProgress,
          onPhase: setPhase,
        });
        ignition = { ...ignition, ingest_done: true };
        saveIgnition();
        input.onCheckpoint?.('archives', 'done');
      } else {
        input.onCheckpoint?.('archives', 'skipped');
      }

      const genesis: GenesisCallContext = {
        client: this.options.client,
        scheduler: this.options.scheduler,
        promptsDir: this.options.promptsDir,
        signal: input.signal,
        storyId,
        deskBudgets: await this.deskBudgets(input.signal),
      };
      if (input.taxonomy) {
        ignition = { ...ignition, taxonomy: GenesisTaxonomyConfigSchema.parse(input.taxonomy) };
        saveIgnition();
      }
      const taxonomy = GenesisTaxonomyConfigSchema.safeParse(ignition.taxonomy).data;
      // Sections chosen for intent synthesis; the reading brief reuses them.
      let core: ArchiveSection[] | undefined;
      // 2. Slot 2 fixes T0 in author_intent.md; everything seeded afterwards is conditioned on it.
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
      const needsIntent = ignition.intent_done !== true;
      if (needsIntent) {
        ignition = { ...ignition, intent_done: false, entities_done: false, threads_done: false, bootstrap_done: false, seeded_sections: [], routes: {}, brief: undefined, compiled: [], thread_notes: undefined };
        saveIgnition();
      } else if (!fs.existsSync(path.join(repoDir, 'author_intent.md'))) {
        writeTextNormalized(path.join(repoDir, 'author_intent.md'), authorIntent + '\n');
      }
      const archiveSections = listAllArchiveSections(repoDir);
      const willCompile = ignition.entities_done !== true && ignition.bootstrap_done !== true
        && ignition.seeding_skipped !== true && archiveSections.length > 0;
      const useStructuredStage01 = willCompile && !input.forceChunked;
      let stage01Runner: Stage01Runner | undefined;
      let stage01Sections: Stage01Section[] = [];
      let triageResult: Awaited<ReturnType<typeof runStage01Triage>>['triage'] | undefined;
      let quarantinedPaths: Set<string> | undefined;

      if (useStructuredStage01) {
        const promptsDir = this.options.promptsDir ?? path.resolve(import.meta.dir, '../prompts');
        const stage01StateDir = this.options.stateDir ?? path.resolve(import.meta.dir, '../.state');
        stage01Runner = {
          stateDir: stage01StateDir,
          promptsDir,
          onProgress: (ev) => input.onProgress?.(ev as Slot2ProgressEvent),
          slotCtx: () => this.slotCtx(input.signal),
          concurrency: async () => Math.min(2, Math.max(1, this.options.scheduler.maxConcurrentActive)),
          complete: async (prompt, opts) => {
            const res = await this.options.scheduler.run(
              { role: opts.role, priority: 'NORMAL', signal: input.signal },
              (slotSignal, physicalSlotId) =>
                this.options.client.chatCompletions({
                  ...(physicalSlotId >= 0 ? { id_slot: physicalSlotId } : {}),
                  cache_prompt: true,
                  temperature: opts.temperature ?? 0.1,
                  ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
                  chat_template_kwargs: { enable_thinking: opts.enableThinking ?? false },
                  ...(opts.enableThinking && opts.reasoningBudgetTokens !== undefined
                    ? { reasoning_budget_tokens: opts.reasoningBudgetTokens }
                    : {}),
                  ...(opts.jsonSchema
                    ? { response_format: { type: 'json_schema', json_schema: { name: opts.phase, strict: true, schema: opts.jsonSchema } } }
                    : {}),
                  messages: [
                    { role: 'system', content: prompt.system },
                    { role: 'user', content: prompt.user },
                  ],
                  signal: slotSignal,
                  traceMeta: { storyId, phase: opts.phase },
                })
            );
            return res.content;
          },
        };
        stage01Sections = archiveSections.map((s) => ({
          ...s,
          text: readTextNormalized(path.join(repoDir, s.path)),
        }));
        const triaged = await runStage01Triage(stage01Runner, stage01Sections, repoId);
        triageResult = triaged.triage;
        quarantinedPaths = new Set(
          triageResult.sections
            .filter((s) => s.role === 'brainstorm' || s.role === 'meta')
            .map((s) => s.path)
        );
      }

      // The projection needs only the intent and the archive's headings: it starts as soon as the
      // intent exists and runs beside routing and distilling.
      let projection: Promise<ProjectionSpec> | undefined;
      const projectionAbort = new AbortController();
      const synthesizeIntent = async () => {
        if (!needsIntent) return;
        const intentPrompt = loadPrompt('slot1_author_intent', this.options.promptsDir);
        const override = taxonomy?.t0_override ? `T0 override (binding): ${taxonomy.t0_override}` : '';
        const intentRequest = await this.buildIntentRequest(genesis, repoDir, input.premise, intentPrompt, override, quarantinedPaths);
        const baseIntentRequest = intentRequest.request;
        core = intentRequest.core;
        const requestIntent = async (content: string, phase: 'genesis_intent' | 'genesis_intent_retry') => this.options.scheduler.run(
          { role: 'assistant', priority: 'HIGH', signal: input.signal },
          (slotSignal, physicalSlotId) => this.options.client.chatCompletions({
            id_slot: physicalSlotId,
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
            'Correction: return a non-empty, concrete author_intent.md with no [PENDING: placeholders and no Runtime Meter footer. Use the premise and supplied archive text. Output only the Markdown document.',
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
        if (willCompile && !useStructuredStage01) {
          const projected = reportStage(input.onProgress, 'project', 'Projecting the opening (T0)');
          projection = this.options.slot2Service.projectOpening(repoDir, {
            premise: input.premise,
            authorIntent,
            taxonomy,
            signal: input.signal ? AbortSignal.any([input.signal, projectionAbort.signal]) : projectionAbort.signal,
          }).then((spec) => { projected(); return spec; });
          // A failure surfaces where the sort awaits it; this only keeps it from going unhandled.
          projection.catch(() => {});
        }
      };
      // The reading brief is T0-free, so it need not wait for the intent.
      const readBrief = async () => {
        if (!willCompile || useStructuredStage01 || ArchiveBriefSchema.safeParse(ignition.brief).success) return;
        const found = await this.options.slot2Service.readArchiveBrief(repoDir, { taxonomy, signal: input.signal, onProgress: input.onProgress });
        if (!found) return;
        ignition = { ...ignition, brief: found };
        saveIgnition();
      };
      // Settled, not raced: nothing may still be writing when a failure is handled.
      await this.options.scheduler.withConcurrency(2, async () => {
        const [briefed, intended] = await Promise.allSettled([readBrief(), synthesizeIntent()]);
        for (const outcome of [intended, briefed]) {
          if (outcome.status !== 'rejected') continue;
          projectionAbort.abort();
          await projection?.catch(() => {});
          throw outcome.reason;
        }
      });

      // 3. Entities. With archives: Stage 0+1 structured compiler when single/clustered, else Mode 3 fallback.
      const t0Anchor = extractT0Anchor(authorIntent);
      let seedNotes = readSeedNotes(ignition.thread_notes);
      let lockedEntities: string[] = Array.isArray(ignition.locked_entities) ? ignition.locked_entities.map(String) : [];
      if (ignition.bootstrap_done !== true) input.onCheckpoint?.('entities', 'running');
      if (ignition.entities_done !== true && ignition.bootstrap_done !== true) {
        const fromIntent = async () => {
          const seeded = reportStage(input.onProgress, 'entities', 'Seeding entities from the intent');
          await seedEntitiesFromFile(genesis, repoDir, 'author_intent.md', new Set(), { citeSource: false, t0Anchor });
          seeded();
        };
        const routes = readRoutes(ignition.routes);
        const skipped = ignition.seeding_skipped === true;
        // A skip still compiles what was already mapped.
        const compile = listAllArchiveSections(repoDir).length > 0 && (!skipped || Object.keys(routes).length > 0);
        if (compile) {
          setPhase('ingesting_canon');
          let ranStructured = false;
          if (useStructuredStage01 && stage01Runner && triageResult) {
            const phaseT0 = await runStage01PhaseT0(stage01Runner, triageResult, input.premise, authorIntent);
            const overrideTokens = triageResult.sections
              .filter((s) => s.role === 'override')
              .reduce((sum, s) => sum + countTokens(stage01Sections.find((x) => x.path === s.path)?.text ?? ''), 0);
            const plan = planStage1Batches(stage01Sections, triageResult, overrideTokens, await this.slotCtx(input.signal));
            if (plan.mode === 'single' || plan.mode === 'clustered') {
              const structured = await compileStructuredCanon(
                stage01Runner,
                repoDir,
                stage01Sections,
                triageResult,
                phaseT0,
                plan
              );
              if (structured.craftBullets.length > 0) {
                writeCraftConstraints(repoDir, structured.craftBullets);
              }
              lockedEntities = structured.lockedEntities;
              ignition = { ...ignition, locked_entities: lockedEntities };
              ranStructured = true;
            }
          }
          if (!ranStructured) {
            const brief: ArchiveBrief | undefined = ArchiveBriefSchema.safeParse(ignition.brief).data;
            // Kept across re-uploads and new intent: it only records which files the compiler wrote.
            const written = { ...(ignition.written as Record<string, WrittenEntity> | undefined) };
            const result = await this.options.slot2Service.seedArchiveEntities(repoDir, {
              projection,
              written,
              onEntityWritten: (slug, entry) => {
                written[slug] = entry;
                ignition = { ...ignition, written };
                saveIgnition();
              },
              brief,
              onBriefSeeded: (seededBrief) => {
                ignition = { ...ignition, brief: seededBrief };
                saveIgnition();
              },
              onProjection: (spec) => {
                ignition = { ...ignition, projection: spec };
                saveIgnition();
              },
              premise: input.premise,
              authorIntent,
              taxonomy,
              routes,
              routedOnly: skipped,
              onSectionRouted: (section, route) => {
                routes[section] = route;
                ignition = { ...ignition, seeded_sections: Object.keys(routes), routes };
                saveIgnition();
              },
              ingestMaxSteps: input.ingestMaxSteps,
              signal: input.signal,
              onProgress: input.onProgress,
            }).finally(async () => {
              // Nothing sorted, or the pass stopped early: the projection is no longer wanted.
              projectionAbort.abort();
              await projection?.catch(() => {});
            });
            // A resume that sorts nothing again keeps the earlier notes.
            if (result.notes?.future.length || !seedNotes) seedNotes = result.notes;
            ignition = { ...ignition, compiled: result.compiled, thread_notes: seedNotes };
          }
        }
        if (!hasEntities(repoDir)) await fromIntent();
        else if (!compile && !skipped) await fromIntent();
        ignition = { ...ignition, entities_done: true };
        saveIgnition();
      }
      if (input.seedArchive || input.ingestAction === 'skip') {
        ignition = { ...ignition, ingestCompleted: true };
        saveIgnition();
        if (input.ingestCompleted !== true) input.onIngestionComplete?.(true);
      }

      // 4. Deterministic indexes, which the thread and desk calls read.
      setPhase('refreshing_indexes');
      rebuildEntityIndex(repoDir);
      rebuildTimeline(repoDir);
      ignition = { ...ignition, indexes_done: true };
      saveIgnition();

      const resumed = ignition.bootstrap_done === true;
      if (ignition.bootstrap_done !== true) {
        // 5. Threads still open at T0, and 6. desks: two calls side by side. The desk files link
        // the debts, so they are written once the thread call has finished.
        const findThreads = async () => {
          if (ignition.threads_done === true) return;
          const threaded = reportStage(input.onProgress, 'threads', 'Finding open threads');
          await seedThreadsAndTaste(genesis, repoDir, buildThreadContext(repoDir, input.premise, seedNotes));
          threaded();
          ignition = { ...ignition, threads_done: true };
          saveIgnition();
        };
        const desks = await this.options.scheduler.withConcurrency(2, async () => {
          const threads = findThreads();
          const arranged = reportStage(input.onProgress, 'desks', 'Arranging the desks');
          const arranging = seedDesks({ ...genesis, role: 'showrunner' }, repoDir,
            Array.isArray(ignition.compiled) ? ignition.compiled.map(String) : [], threads, lockedEntities);
          const [found, placed] = await Promise.allSettled([threads, arranging]);
          if (found.status === 'rejected') throw found.reason;
          if (placed.status === 'rejected') throw placed.reason;
          arranged();
          return placed.value;
        });
        ignition = { ...ignition, bootstrap_done: true, lod0: desks.lod0, lod1: desks.lod1, off_stage: desks.offStage };
        saveIgnition();
        input.onCheckpoint?.('entities', 'done');
      } else {
        input.onCheckpoint?.('entities', 'skipped');
      }

      const unitPath = path.join(repoDir, 'units', `${GENESIS_UNIT_ID}.md`);
      if (!fs.existsSync(unitPath)) writeTextNormalized(unitPath, renderGenesisUnit(authorIntent));

      const deskLimits = () => this.options.budgets && deskBudgetsOf(this.options.budgets.current());

      // Only reached when the deterministic output still fails a check (e.g. hand-edited drafts).
      const repair = async (task: string, phase: string) => {
        const runner = new Slot2AgentRunner({
          client: this.options.client,
          scheduler: this.options.scheduler,
          repoDir,
          systemPrompt: `${this.slot2AssistantPrompt}\n\n${this.genesisPrompt}`,
          priority: 'NORMAL',
          revertOnFailure: true,
          maxSteps: this.options.maxSteps,
          maxDurationMs: this.options.maxDurationMs,
          reasoningBudget: this.options.reasoningBudget,
          reasoningBudgetMessage: this.options.reasoningBudgetMessage,
          ctxLimit: await this.slotCtx(input.signal),
          deskBudgets: deskLimits(),
        });
        await runner.run({
          freshSnapshot: this.options.slot2Service.buildFreshSnapshot(repoDir),
          task,
          signal: input.signal,
          onProgress: input.onProgress,
          traceMeta: { storyId, phase },
        });
      };

      const slugList = (value: unknown) => Array.isArray(value) ? value.map(String) : [];
      const offStage = slugList(ignition.off_stage);
      const lod0 = slugList(ignition.lod0);
      const lod1 = slugList(ignition.lod1);
      // The stage desk was rendered from the entities as they then were. After they change
      // (a repair, or a hand edit before Continue), render it again from the same tiers.
      const revalidate = () => {
        const issues = validateGenesisBootstrap(repoDir, offStage, lod0, slugList(ignition.compiled));
        if (issues.length === 0 || lod0.length + lod1.length === 0) return issues;
        writeTextNormalized(path.join(repoDir, 'desk_stage.md'), renderDesks(repoDir, { lod0, lod1 }).stage);
        return validateGenesisBootstrap(repoDir, offStage, lod0, slugList(ignition.compiled));
      };
      let bootstrapIssues = validateGenesisBootstrap(repoDir, offStage, lod0, slugList(ignition.compiled));
      // A first run goes to repair with the desk as rendered; a stuck one may only need re-rendering.
      if (bootstrapIssues.length > 0 && resumed) bootstrapIssues = revalidate();
      if (bootstrapIssues.length > 0) {
        await repair([
          'Repair these deterministic Session Zero bootstrap issues without running git commit:',
          ...bootstrapIssues.map((issue) => `- ${issue}`),
          'Preserve established canon and Epoch names. Entities in the opening scene need #Invariants and #<epoch>/Stage pointers on desk_stage.md with concrete ### Stage subsections.',
          ...(lod1.length > 0 ? [`Keep these on desk_stage.md as #Invariants only: ${lod1.join(', ')}.`] : []),
          ...(offStage.length > 0 ? [`Keep these off-stage entities OFF desk_stage.md: ${offStage.join(', ')}.`] : []),
        ].join('\n'), 'slot2_bootstrap_repair');
        bootstrapIssues = revalidate();
        if (bootstrapIssues.length > 0) {
          throw new Error(`Genesis bootstrap validation failed after repair: ${bootstrapIssues.join('; ')}`);
        }
      }

      setPhase('committing_genesis');
      input.onCheckpoint?.('unit_00', 'running');
      let commitRes = commitUnit(repoDir, 'unit_00', { message: 'genesis', deskBudgets: deskLimits() });
      if (!commitRes.ok) {
        const errs = commitRes.errors
          .map((e) => `- [${e.code}] ${e.file ?? ''} ${e.message}`.trim())
          .join('\n');
        await repair(`Genesis commitUnit("unit_00") failed lintRepo:\n${errs}\nFix these issues without running git commit.`, 'slot2_genesis_lint_repair');
        commitRes = commitUnit(repoDir, 'unit_00', { message: 'genesis', deskBudgets: deskLimits() });
        if (!commitRes.ok) {
          throw new Error(
            `Genesis commitUnit("unit_00") failed: ${commitRes.errors.map((e) => e.message).join('; ')}`
          );
        }
      }

      // 7. Only a committed genesis gets slot sessions.
      const anchored = reportStage(input.onProgress, 'sessions', 'Preparing writer sessions');
      await this.anchorSlotSessions(repoDir, storyId, repoId, input.signal);
      anchored();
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

/**
 * An entity linked from desk_stage.md by #Invariants alone is valid (LOD 1). Stage content is
 * required when the desk points at it, or when the entity is in `lod0`.
 */
export function validateGenesisBootstrap(repoDir: string, offStage: string[] = [], lod0: string[] = [], compiled: string[] = []): string[] {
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

  const isCore = (entity: { slug: string; kind: string; isRedirect: boolean }) =>
    !entity.isRedirect && !isSettingKind(entity.kind) && !offStage.includes(entity.slug);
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
    // A compiled entity may hold only changeable state, which belongs in ### Stage.
    const stageOnly = compiled.includes(entity.slug) && countTokens(entity.invariantsRaw) <= 0
      && deskLinks.some((link) => link.slug === entity.slug && /(?:^|\/)Stage$/.test(link.fragment));
    if (!stageOnly && countTokens(entity.invariantsRaw) <= 0) {
      issues.push(`Active core entity entities/${entity.slug}.md must have non-empty H2 ## Invariants; H1 # Invariants is ignored by the parser.`);
    }
    if (!stageOnly && !deskLinks.some((link) => link.slug === entity.slug && link.fragment === 'Invariants')) {
      issues.push(`desk_stage.md must include [[entities/${entity.slug}.md#Invariants]] for the active cast.`);
    }
    const hasStagePointer = deskLinks.some((link) => link.slug === entity.slug && /(?:^|\/)Stage$/.test(link.fragment));
    if (!hasStagePointer && !lod0.includes(entity.slug)) continue;
    const stageContent = entity.epochs
      .map((epoch) => epoch.sections.Stage?.trim() ?? '')
      .find((content) => content.length > 0);
    if (!stageContent) {
      issues.push(`Active core entity entities/${entity.slug}.md linked from desk_stage.md must contain non-empty ### Stage content.`);
    }
    if (!hasStagePointer) {
      issues.push(`desk_stage.md must point to entities/${entity.slug}.md#<epoch>/Stage.`);
    }
  }
  return issues;
}

function hasEntities(repoDir: string): boolean {
  const dir = path.join(repoDir, 'entities');
  return fs.existsSync(dir) && fs.readdirSync(dir).some((name) => /\.md$/i.test(name) && name.toLowerCase() !== 'index.md');
}

/** Routes saved by an earlier run; anything malformed is routed again. */
function readRoutes(value: unknown): Record<string, SectionRoute> {
  const out: Record<string, SectionRoute> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [section, route] of Object.entries(value)) {
    const parsed = SectionRouteSchema.safeParse(route);
    if (parsed.success) out[section] = parsed.data;
  }
  return out;
}

type SeedNotes = { future: string[] };

function readSeedNotes(value: unknown): SeedNotes | undefined {
  const obj = value as Partial<SeedNotes> | undefined;
  return Array.isArray(obj?.future) ? { future: obj.future.map(String) } : undefined;
}

const THREAD_CLAIM_TOKENS = 1200;

/** Whole claim lines up to the token cap. */
function claimBlock(title: string, claims: string[]): string[] {
  const kept: string[] = [];
  for (const claim of new Set(claims)) {
    if (countTokens([...kept, `- ${claim}`].join('\n')) > THREAD_CLAIM_TOKENS) break;
    kept.push(`- ${claim}`);
  }
  return kept.length > 0 ? [`#### ${title}\n${kept.join('\n')}`] : [];
}

/** The T0 document, the entity index, the premise and the compiler's later-arc notes. Craft constraints arrive inside author_intent.md. */
function buildThreadContext(repoDir: string, premise: string, notes?: SeedNotes): string {
  return [
    ...(premise.trim() ? [`#### Premise\n${premise.trim()}`] : []),
    ...['author_intent.md', 'entities/INDEX.md']
      .map((file) => preloadFileBlock(file, readTextNormalized(path.join(repoDir, file)))),
    ...claimBlock('After T0 (only to judge which threads are open at T0)', notes?.future ?? []),
  ].join('\n\n');
}
