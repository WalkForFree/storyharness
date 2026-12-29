import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z, ZodError } from 'zod';
import { LlamaClient, LlamaError, runtimeContextLimit, Slot2LimitError, SlotScheduler, type LlamaTelemetryEvent } from '@story-harness/llm';
import { expandDesk, listMarkdownFiles, loadDebts, loadEntities, loadUnits, readRepoId, readTextNormalized, runGit, writeTextNormalized } from '@story-harness/repo';
import { deriveBudgetsFromProps, GenesisTaxonomyConfigSchema, NarrativeProfileSchema, resolveThinkingBudget, TurnRequestSchema, type ContextProps, type DerivedContextBudgets, type GenesisStep, type StoryRecoveryState, type StorySummary } from '@story-harness/shared';
import { createBudgetSource } from './budgets.ts';
import { CycleAEngine } from './cycleAEngine.ts';
import { CycleBEngine } from './cycleBEngine.ts';
import { StoryEventHub } from './eventHub.ts';
import { FreehandEngine } from './freehandEngine.ts';
import { proxyChatCompletions, proxyModels } from './llmProxy.ts';
import {
  deleteNarrativePreset,
  listModelProfiles,
  listNarrativePresets,
  loadModelProfile,
  ModelProfileFileError,
  readModelProfile,
  saveModelProfile,
  saveNarrativePreset,
} from './profile.ts';
import { SessionZeroService } from './sessionZero.ts';
import { Slot0Writer } from './slot0Writer.ts';
import { Slot1Session } from './slot1Session.ts';
import { Slot2Service } from './slot2Service.ts';
import { SteeringService } from './steeringService.ts';
import { readArchiveIndex, readStoryFile, searchStory, StoryFileError } from './storyFiles.ts';
import { reconcileStoryState, StoryManager, wipeStoryState } from './storyManager.ts';
import { createTraceLogger } from './traceLogger.ts';
import type { ModelProfile, NarrativeProfile } from '@story-harness/shared';

const SSE_KEEPALIVE_MS = 5_000;

/** camelCase profile overrides accepted by POST /api/stories. */
const ProfileOverridesSchema = z.object({
  title: NarrativeProfileSchema.shape.title,
  cycle: NarrativeProfileSchema.shape.preferred_cycle,
  deliveryScope: NarrativeProfileSchema.shape.delivery_scope,
  agencyLock: z.boolean(),
  strictEngine: z.boolean(),
  beatQueueMax: NarrativeProfileSchema.shape.beat_queue_max,
  chapterMarkers: z.boolean(),
  presetId: z.string().min(1),
}).partial().strict();

/** Precedence, lowest first: saved draft, preset, `narrative_profile`, `narrativeProfile`. */
function resolveGenesisProfile(profilesDir: string, saved: unknown, snakeCase: unknown, camelCase: unknown): Partial<NarrativeProfile> | undefined {
  const overrides = camelCase === undefined ? {} : ProfileOverridesSchema.parse(camelCase);
  const preset = overrides.presetId === undefined ? undefined : listNarrativePresets(profilesDir).find((p) => p.id === overrides.presetId);
  if (overrides.presetId !== undefined && !preset) throw new HarnessHttpError(400, 'VALIDATION_ERROR', `Unknown narrative preset: ${overrides.presetId}`);
  const explicit = Object.fromEntries(Object.entries({
    title: overrides.title,
    preferred_cycle: overrides.cycle,
    delivery_scope: overrides.deliveryScope,
    agency_lock: overrides.agencyLock,
    strict_engine_authority: overrides.strictEngine,
    beat_queue_max: overrides.beatQueueMax,
    chapter_markers: overrides.chapterMarkers,
  }).filter(([, value]) => value !== undefined));
  const merged = NarrativeProfileSchema.partial().parse({
    ...(saved as object | undefined),
    ...preset?.profile,
    ...(snakeCase ? NarrativeProfileSchema.partial().parse(snakeCase) : {}),
    ...explicit,
  });
  return Object.keys(merged).length ? merged : undefined;
}

/** Profile-derived sampler and budget settings for a story's Slot 0 and Slot 1 engines. */
export function deriveStoryEngineOptions(profile: ModelProfile, props?: ContextProps) {
  const budgets = deriveBudgetsFromProps(profile, props ?? {
    nCtx: runtimeContextLimit(profile.safety.fallback_n_ctx),
    totalSlots: 1,
    source: 'fallback',
  });
  return {
    slot0: {
      samplers: profile.samplers,
      compactionWarnTokens: budgets.compactionWarnTokens,
      enableThinking: profile.reasoning.slot0_enable_thinking,
      thinkingBudgetTokens: resolveThinkingBudget(profile.reasoning.slot0_enable_thinking, profile.reasoning.slot0_thinking_budget_tokens),
      budgetMessage: profile.reasoning.budget_message,
      ...(profile.reasoning.thinking_tags ? { thinkingTags: profile.reasoning.thinking_tags } : {}),
    },
    slot1: {
      ctxLimit: budgets.slotCtx,
      deskShowrunnerBudget: budgets.deskShowrunnerTokens,
      toolBudgetTokens: profile.reasoning.slot1_tool_budget_tokens,
      nonToolBudgetTokens: resolveThinkingBudget(profile.reasoning.slot1_non_tool_enable_thinking, profile.reasoning.slot1_non_tool_thinking_budget_tokens),
      budgetMessage: profile.reasoning.budget_message,
      compactionWarnTokens: budgets.compactionWarnTokens,
    },
    slot2: {
      reasoningBudget: profile.reasoning.slot2_tool_budget_tokens,
      reasoningBudgetMessage: profile.reasoning.budget_message,
      ...(profile.samplers.repeat_penalty !== undefined ? { repeatPenalty: profile.samplers.repeat_penalty } : {}),
    },
  };
}

export interface HarnessServerOptions {
  port?: number;
  hostname?: string;
  storiesRoot?: string;
  stateDir?: string;
  client?: LlamaClient;
  scheduler?: SlotScheduler;
  baseUrl?: string;
  skipZrokInterstitial?: boolean;
  onTelemetry?: (event: LlamaTelemetryEvent) => void;
  sseKeepaliveMs?: number;
  modelProfile?: ModelProfile;
  profilesDir?: string;
  activeProfileFile?: string;
}
interface StoryRuntime { id: string; repoDir: string; repoId: string | undefined; modelProfile: ModelProfile; slot0: Slot0Writer; slot1: Slot1Session; slot2: Slot2Service; cycleA: CycleAEngine; cycleB: CycleBEngine; freehand?: FreehandEngine; steering: SteeringService; busy: Promise<unknown> | null; controllers: Set<AbortController>; activeRuns: Set<Promise<unknown>>; brainstorm: import('@story-harness/llm').ChatMessage[]; consulting?: Promise<unknown>; }

interface StructuredErrorInfo {
  status: number;
  code: string;
  message: string;
  phase?: string;
  slot?: number;
  details?: unknown;
  recoverable?: boolean;
  reason?: 'max_steps' | 'max_duration';
  stepsUsed?: number;
  maxSteps?: number;
  elapsedMs?: number;
  maxDurationMs?: number;
}

class HarnessHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HarnessHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function formatZodError(error: ZodError): { message: string; details: Array<{ path: string; message: string }> } {
  const details = error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join('.') : '<root>',
    message: issue.message,
  }));
  const message = details.map((d) => `${d.path}: ${d.message}`).join('; ');
  return { message: message || 'Validation failed', details };
}

function classifyError(error: unknown): StructuredErrorInfo {
  const phase =
    error && typeof error === 'object' && 'phase' in error && typeof (error as { phase?: unknown }).phase === 'string'
      ? (error as { phase: string }).phase
      : undefined;

  if (error instanceof ZodError) {
    const formatted = formatZodError(error);
    return { status: 400, code: 'VALIDATION_ERROR', message: formatted.message, phase, details: formatted.details };
  }
  if (error instanceof StoryFileError) {
    return { status: error.status, code: error.status === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR', message: error.message, phase };
  }
  if (error instanceof HarnessHttpError) {
    return { status: error.status, code: error.code, message: error.message, phase, details: error.details };
  }
  if (error instanceof Slot2LimitError) {
    return {
      status: 409,
      code: error.code,
      message: error.message,
      phase,
      recoverable: true,
      reason: error.reason,
      stepsUsed: error.stepsUsed,
      maxSteps: error.maxSteps,
      elapsedMs: error.elapsedMs,
      maxDurationMs: error.maxDurationMs,
    };
  }
  if (error instanceof ModelProfileFileError) {
    const status = (error as ModelProfileFileError & { status?: number }).status ?? 400;
    return { status, code: status === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR', message: error.message, phase };
  }
  if (error instanceof Error && (error.name === 'YAMLParseError' || error.name === 'YAMLException')) return { status: 400, code: 'INVALID_YAML', message: error.message, phase };
  if (error instanceof LlamaError) {
    return {
      status: 502,
      code: error.code ?? 'UPSTREAM_LLM_ERROR',
      message: error.message,
      phase,
      slot: error.slotId,
      details: {
        endpoint: error.endpoint,
        url: error.url,
        ...(error.status !== undefined ? { upstreamStatus: error.status } : {}),
      },
    };
  }
  if (error instanceof SyntaxError) {
    return { status: 400, code: 'INVALID_JSON', message: error.message, phase };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { status: 500, code: 'INTERNAL_ERROR', message: message || 'Unexpected server error', phase };
}

function errorBody(info: StructuredErrorInfo) {
  return {
    error: {
      code: info.code,
      message: info.message,
      ...(info.phase !== undefined ? { phase: info.phase } : {}),
      ...(info.slot !== undefined ? { slot: info.slot } : {}),
      ...(info.details !== undefined ? { details: info.details } : {}),
      ...(info.recoverable !== undefined ? { recoverable: info.recoverable } : {}),
      ...(info.reason !== undefined ? { reason: info.reason } : {}),
      ...(info.stepsUsed !== undefined ? { stepsUsed: info.stepsUsed } : {}),
      ...(info.maxSteps !== undefined ? { maxSteps: info.maxSteps } : {}),
      ...(info.elapsedMs !== undefined ? { elapsedMs: info.elapsedMs } : {}),
      ...(info.maxDurationMs !== undefined ? { maxDurationMs: info.maxDurationMs } : {}),
    },
  };
}

function logHarnessError(method: string, pathname: string, info: StructuredErrorInfo, error: unknown): void {
  const record: Record<string, unknown> = {
    method,
    path: pathname,
    status: info.status,
    code: info.code,
    phase: info.phase,
    message: info.message,
  };
  if (info.status >= 500 && error instanceof Error && error.stack) {
    record.stack = error.stack;
  }
  console.error('[harness error]', record);
}

export function createHarnessServer(opts: HarnessServerOptions = {}): ReturnType<typeof Bun.serve> {
  const manager = new StoryManager(opts.storiesRoot ?? process.env.STORIES_ROOT ?? './stories');
  const storiesRoot = manager.storiesRoot;
  const stateDir = path.resolve(opts.stateDir ?? path.join(import.meta.dir, '..', '.state'));
  const traceLogger = createTraceLogger(stateDir);
  fs.mkdirSync(storiesRoot, { recursive: true });
  const resolvedBaseUrl = opts.baseUrl ?? process.env.LLAMA_SERVER_URL ?? process.env.LLAMA_BASE_URL ?? 'http://127.0.0.1:8080';
  const keepaliveMs = opts.sseKeepaliveMs ?? SSE_KEEPALIVE_MS;
  const client = opts.client ?? new LlamaClient({
    baseUrl: resolvedBaseUrl,
    apiKey: process.env.LLAMA_API_KEY,
    skipZrokInterstitial: opts.skipZrokInterstitial ?? (process.env.LLAMA_SKIP_ZROK_INTERSTITIAL === '1'),
    onTelemetry: opts.onTelemetry,
    onTrace: traceLogger.record,
    // Without this, writeTrace() (Slot 2 run/tool events, rendered prompt tails, errors) goes nowhere.
    traceLogger: traceLogger.recordEntry,
  });
  const activeProfile = opts.modelProfile ?? loadModelProfile();
  let modelProfile = activeProfile;
  const defaultProfilePath = process.env.MODEL_PROFILE ? path.resolve(process.cwd(), process.env.MODEL_PROFILE) : path.resolve(import.meta.dir, '../../../profiles/gemma4_26b.yaml');
  const profilesDir = path.resolve(opts.profilesDir ?? path.dirname(defaultProfilePath));
  let activeProfileFile = opts.activeProfileFile ?? (opts.profilesDir ? `${modelProfile.name ?? 'gemma4_26b'}.yaml` : path.basename(defaultProfilePath));
  const scheduler = opts.scheduler ?? new SlotScheduler({ maxConcurrentActive: activeProfile.runtime_concurrency ?? 2 });
  scheduler.setTotalSlotsProbe(async () => {
    const props = await client.fetchProps(modelProfile.safety.fallback_n_ctx, AbortSignal.timeout(5_000));
    // The fallback result reports 1 slot; keep the default until the server answers.
    return props.source === 'props' ? props.totalSlots : undefined;
  });
  /** Context size and desk limits come from the shared budget source, not from these static values. */
  const slot1Options = (profile: ModelProfile) => {
    const { ctxLimit: _ctx, deskShowrunnerBudget: _desk, compactionWarnTokens: _warn, ...rest } = deriveStoryEngineOptions(profile).slot1;
    return rest;
  };
  const createSessionZero = (profile: ModelProfile, budgets = createBudgetSource(client, profile)) => new SessionZeroService({
    client,
    scheduler,
    budgets,
    slot2Service: new Slot2Service({ client, scheduler, stateDir, budgets, maxSteps: profile.safety.safety_max_steps, compactionWarnRatio: profile.ratios.compaction_warn_ratio, fallbackNCtx: profile.safety.fallback_n_ctx, budgetSlots: profile.budget_slots, genesisConcurrency: profile.genesis_concurrency, ...deriveStoryEngineOptions(profile).slot2 }),
    includeLayoutExamples: profile.include_layout_examples,
    stateDir,
    onTrace: traceLogger.record,
    fallbackNCtx: profile.safety.fallback_n_ctx,
    budgetSlots: profile.budget_slots,
    compactionWarnRatio: profile.ratios.compaction_warn_ratio,
    maxSteps: profile.safety.safety_max_steps,
    ...deriveStoryEngineOptions(profile).slot2,
    slot1: { ...slot1Options(profile), budgets },
  });
  let sessionZero = createSessionZero(modelProfile);
  const stories = new Map<string, StoryRuntime>();
  const brainstorms = new Map<string, import('@story-harness/llm').ChatMessage[]>();
  const activeIgnitions = new Map<string, { controller: AbortController; done: Promise<unknown> }>();
  const hub = new StoryEventHub(keepaliveMs);
  const safeId = (s: string) => /^[a-zA-Z0-9_-]+$/.test(s) ? s : null;
  /** Ids being wiped or ignited outside activeIgnitions, so requests cannot overlap them. */
  const claimed = new Set<string>();
  /** Ids whose story is being deleted: its engines must not take on new work. */
  const removing = new Set<string>();
  /** Unloads a story and waits for its work to stop, so nothing writes to it afterwards. */
  const retireStory = async (id: string) => {
    const runtime = stories.get(id);
    if (!runtime) return;
    for (const controller of runtime.controllers) controller.abort();
    await Promise.allSettled([...runtime.activeRuns]);
    await Promise.allSettled([runtime.slot1.preemptBackgroundAndWait(), runtime.cycleA.waitForCommit(), runtime.cycleB.waitForCommit()]);
    stories.delete(id);
  };
  const removeStory = async (id: string) => {
    removing.add(id);
    try {
      await retireStory(id);
      fs.rmSync(manager.storyDir(id), { recursive: true, force: true });
      wipeStoryState(stateDir, id);
    } finally {
      removing.delete(id);
    }
  };
  const tagged = (repoDir: string) => fs.existsSync(repoDir) && runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim().length > 0;
  /** Removes a cancelled ignition that never reached its genesis commit. */
  const discardUncommitted = (id: string) => {
    const repoDir = manager.storyDir(id);
    if (!fs.existsSync(repoDir) || tagged(repoDir)) return;
    fs.rmSync(repoDir, { recursive: true, force: true });
    wipeStoryState(stateDir, id);
  };
  const loadStory = (id: string): StoryRuntime => {
    const repoDir = manager.storyDir(id);
    if (removing.has(id)) throw new HarnessHttpError(409, 'CONFLICT', `Story ${id} is being deleted.`);
    const existing = stories.get(id);
    if (existing) {
      if (manager.exists(id) && readRepoId(repoDir) === existing.repoId) return existing;
      // The repo was deleted or replaced on disk underneath the loaded engines.
      for (const controller of existing.controllers) controller.abort();
      stories.delete(id);
    }
    if (!manager.exists(id)) {
      wipeStoryState(stateDir, id);
      throw new HarnessHttpError(404, 'NOT_FOUND', `Story ${id} was not found.`);
    }
    reconcileStoryState(stateDir, id, repoDir);
    const engineOptions = deriveStoryEngineOptions(modelProfile, client.peekProps());
    const budgets = createBudgetSource(client, modelProfile);
    const slot2 = new Slot2Service({ client, scheduler, stateDir, budgets, compactionWarnRatio: modelProfile.ratios.compaction_warn_ratio, fallbackNCtx: modelProfile.safety.fallback_n_ctx, budgetSlots: modelProfile.budget_slots, ...engineOptions.slot2 });
    const slot0 = new Slot0Writer({ client, scheduler, stateDir, storyId: id, repoDir, ...engineOptions.slot0 });
    const slot1 = new Slot1Session({
      client,
      scheduler,
      slot2Service: slot2,
      repoDir,
      stateDir,
      budgetSlots: modelProfile.budget_slots,
      budgets,
      ...slot1Options(modelProfile),
    });
    const cycleA = new CycleAEngine({ repoDir, slot0, slot1, slot2, stateDir });
    const cycleB = new CycleBEngine({ repoDir, slot0, slot1, slot2, stateDir, waitForSlot2: () => cycleA.waitForCommit() });
    const freehand =
      modelProfile.execution_mode === 'freehand_single'
        ? new FreehandEngine({ client, scheduler, repoDir, stateDir, storyId: id, profile: modelProfile })
        : undefined;
    cycleA.setExternalBarrier(() => cycleB.waitForCommit());
    const runtime: StoryRuntime = { id, repoDir, repoId: readRepoId(repoDir), modelProfile, slot0, slot1, slot2, cycleA, cycleB, freehand, steering: undefined as never, busy: null, controllers: new Set(), activeRuns: new Set(), brainstorm: [] };
    runtime.steering = new SteeringService({ repoDir, slot0, slot1, slot2, cycleA, cycleB, abortStory: () => { for (const c of runtime.controllers) c.abort(); }, waitForActive: async () => { await Promise.allSettled([...runtime.activeRuns]); } });
    stories.set(id, runtime); return runtime;
  };
  const response = (body: unknown, status = 200) => Response.json(body, { status, headers: corsHeaders });
  const deskBudgets = (profile: ModelProfile) => createBudgetSource(client, profile).refresh(AbortSignal.timeout(5_000));
  return Bun.serve({ port: opts.port ?? 0, hostname: opts.hostname ?? '127.0.0.1', idleTimeout: 255, fetch: async (req, server) => {
    const url = new URL(req.url); const parts = url.pathname.split('/').filter(Boolean);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
    try {
      if (url.pathname === '/api/health') return response({ ok: true });
      if (url.pathname === '/v1/models' && req.method === 'GET') return await proxyModels(req.signal, client, corsHeaders);
      if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
        // Queueing and long generations can stay silent past Bun's idle timeout.
        server.timeout(req, 0);
        const body = await req.json() as Record<string, unknown> | null;
        if (!Array.isArray(body?.messages) || body.messages.length === 0) throw new HarnessHttpError(400, 'VALIDATION_ERROR', 'messages must be a non-empty array.');
        try { return await proxyChatCompletions(body, req.signal, client, scheduler, corsHeaders); }
        catch (error) {
          if (req.signal.aborted) return new Response(null, { status: 499 });
          throw error;
        }
      }
      if (url.pathname === '/api/narrative-presets' && req.method === 'GET') {
        return response({ presets: listNarrativePresets(profilesDir) });
      }
      if (url.pathname === '/api/narrative-presets' && req.method === 'POST') {
        const body = await req.json() as { id?: string; label?: string; description?: string; profile?: unknown };
        const saved = saveNarrativePreset(profilesDir, {
          id: body.id,
          label: body.label ?? '',
          description: body.description,
          profile: body.profile,
        });
        return response(saved, 201);
      }
      if (url.pathname.startsWith('/api/narrative-presets/') && req.method === 'DELETE') {
        let presetId: string;
        try { presetId = decodeURIComponent(url.pathname.slice('/api/narrative-presets/'.length)); }
        catch { throw new ModelProfileFileError('Invalid narrative preset id.'); }
        return response(deleteNarrativePreset(profilesDir, presetId));
      }
      if (url.pathname === '/api/profiles' && req.method === 'GET') return response({ active: activeProfileFile, profiles: listModelProfiles(profilesDir) });
      if (url.pathname.startsWith('/api/profiles/') && req.method === 'PUT' && url.pathname !== '/api/profiles/active') {
        let file: string;
        try { file = decodeURIComponent(url.pathname.slice('/api/profiles/'.length)); }
        catch { throw new ModelProfileFileError('Invalid model profile filename.'); }
        const body = await req.json() as { profile?: unknown; rawYaml?: string };
        const previous = file === activeProfileFile ? modelProfile : undefined;
        const saved = saveModelProfile(profilesDir, file, body);
        const isActive = file === activeProfileFile;
        const requiresReload = !!previous && (previous.execution_mode !== saved.profile.execution_mode || JSON.stringify(previous.tools) !== JSON.stringify(saved.profile.tools) || previous.include_layout_examples !== saved.profile.include_layout_examples);
        if (isActive) { modelProfile = saved.profile; sessionZero = createSessionZero(modelProfile); }
        return response({ ...saved, isActive, requiresReload });
      }
      if (url.pathname === '/api/profiles/active' && req.method === 'POST') {
        const body = await req.json() as { file?: string };
        if (typeof body.file !== 'string') return response(errorBody({ status: 400, code: 'VALIDATION_ERROR', message: 'file is required.' }), 400);
        const selected = readModelProfile(profilesDir, body.file);
        activeProfileFile = selected.file;
        modelProfile = selected.profile;
        sessionZero = createSessionZero(modelProfile);
        const loadedStoriesCount = stories.size;
        return response({ active: activeProfileFile, profile: modelProfile, loadedStoriesCount, notice: loadedStoriesCount ? `${loadedStoriesCount} loaded ${loadedStoriesCount === 1 ? 'story keeps' : 'stories keep'} its previous engine until restarted.` : 'Applies to new stories and unloaded sessions.' });
      }
      if (url.pathname === '/api/stories' && req.method === 'GET') {
        const ids = manager.list().map((story) => story.id);
        const summaries: StorySummary[] = ids.map((id) => {
          const dir = manager.storyDir(id);
          if (!activeIgnitions.has(id) && !claimed.has(id)) reconcileStoryState(stateDir, id, dir);
          const metadataFile = path.join(stateDir, id, 'genesis_state.json');
          let metadata: Record<string, unknown> = {};
          try { metadata = JSON.parse(readTextNormalized(metadataFile)) as Record<string, unknown>; } catch { /* first run or committed story */ }
          const mdFiles = (folder: string) => fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => name.toLowerCase().endsWith('.md')) : [];
          const tagged = runGit(dir, ['tag', '--list', 'unit_00']).stdout.trim().length > 0;
          const premise = typeof metadata.premise === 'string' ? metadata.premise : '';
          return { id, status: tagged ? 'ready' : 'incomplete', unitCount: mdFiles(path.join(dir, 'units')).filter((name) => name.toUpperCase() !== 'TIMELINE.MD').length,
            checkpoints: { repo: fs.existsSync(dir), archives: fs.existsSync(path.join(dir, 'archives')) && fs.readdirSync(path.join(dir, 'archives')).length > 0, entities: mdFiles(path.join(dir, 'entities')).some((name) => name.toUpperCase() !== 'INDEX.MD'), authorIntent: fs.existsSync(path.join(dir, 'author_intent.md')), unit00: tagged },
          ...(typeof metadata.lastPhase === 'string' ? { lastPhase: metadata.lastPhase } : {}), ...(typeof metadata.lastError === 'string' ? { lastError: metadata.lastError } : {}), ...(typeof metadata.lastCode === 'string' ? { lastCode: metadata.lastCode } : {}), ...(typeof metadata.ingestCompleted === 'boolean' ? { ingestCompleted: metadata.ingestCompleted } : {}), ...(typeof metadata.updatedAt === 'string' ? { updatedAt: metadata.updatedAt } : {}), ...(premise ? { premisePreview: premise.slice(0, 140) } : {}) };
        });
        summaries.sort((a, b) => a.status !== b.status ? (a.status === 'incomplete' ? -1 : 1) : a.status === 'incomplete' ? (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') : ids.indexOf(a.id) - ids.indexOf(b.id));
        return response({ stories: ids, summaries });
      }
      if (url.pathname === '/api/stories' && req.method === 'POST') {
        const body = await req.json() as { id?: string; premise?: string; pitch?: string; narrative_profile?: unknown; bibleText?: string; resume?: boolean; archivePaths?: string[]; biblePath?: string; seedArchive?: Parameters<SessionZeroService['igniteStory']>[1]['seedArchive']; ingestAction?: unknown; extraSteps?: unknown; readerTaste?: unknown; narrativeProfile?: unknown; onConflict?: unknown; genesisTaxonomy?: unknown };
        if (body.readerTaste !== undefined && typeof body.readerTaste !== 'string') return response(errorBody({ status: 400, code: 'VALIDATION_ERROR', message: 'readerTaste must be a string.' }), 400);
        if (body.ingestAction !== undefined && body.ingestAction !== 'continue' && body.ingestAction !== 'skip') return response(errorBody({ status: 400, code: 'VALIDATION_ERROR', message: 'ingestAction must be continue or skip.' }), 400);
        if (body.extraSteps !== undefined && (typeof body.extraSteps !== 'number' || !Number.isFinite(body.extraSteps) || !Number.isInteger(body.extraSteps) || body.extraSteps <= 0)) return response(errorBody({ status: 400, code: 'VALIDATION_ERROR', message: 'extraSteps must be a finite positive integer.' }), 400);
        if (body.onConflict !== undefined && body.onConflict !== 'replace') return response(errorBody({ status: 400, code: 'VALIDATION_ERROR', message: 'onConflict must be replace.' }), 400);
        if (body.onConflict === 'replace' && body.resume === true) return response(errorBody({ status: 400, code: 'VALIDATION_ERROR', message: 'onConflict cannot be combined with resume.' }), 400);
        const taxonomyInput = body.genesisTaxonomy === undefined ? undefined : GenesisTaxonomyConfigSchema.safeParse(body.genesisTaxonomy);
        if (taxonomyInput && !taxonomyInput.success) return response(errorBody({ status: 400, code: 'VALIDATION_ERROR', message: 'genesisTaxonomy accepts entity_kinds (strings), t0_override, epistemic_notes and time_notes.' }), 400);
        const ingestAction = body.ingestAction as 'continue' | 'skip' | undefined;
        const extraSteps = ingestAction === 'continue' ? Math.max(5, Math.min(100, typeof body.extraSteps === 'number' ? body.extraSteps : 25)) : undefined;
        const ingestMaxSteps = extraSteps === undefined ? undefined : modelProfile.safety.safety_max_steps + extraSteps;
        const id = safeId(body.id ?? `story_${Date.now()}`); if (!id) return response(errorBody({ status: 400, code: 'INVALID_ID', message: 'Invalid story id.' }), 400);
        const repoDir = manager.storyDir(id);
        if (activeIgnitions.has(id) || claimed.has(id)) return response(errorBody({ status: 409, code: 'CONFLICT', message: 'Story setup is already running.' }), 409);
        const draftDir = path.resolve(stateDir, id);
        if (!draftDir.startsWith(`${stateDir}${path.sep}`)) return response(errorBody({ status: 400, code: 'INVALID_ID', message: 'Invalid story id.' }), 400);
        const genesisFile = path.join(draftDir, 'genesis_state.json');
        const resume = body.resume === true;
        const replace = body.onConflict === 'replace';
        if (!resume && !replace && fs.existsSync(repoDir)) {
          const committed = tagged(repoDir);
          throw new HarnessHttpError(409, 'STORY_EXISTS', `A story with id "${id}" already exists. Choose a different id, or send onConflict: 'replace' to permanently delete it first.`, {
            storyId: id,
            status: committed ? 'ready' : 'incomplete',
            unitCount: listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md'])).length,
            options: ['rename', 'replace'],
          });
        }
        if (replace) {
          // Reject a request that cannot ignite before anything is deleted.
          resolveGenesisProfile(profilesDir, undefined, body.narrative_profile, body.narrativeProfile);
          const source = body.seedArchive?.sourcePathOrUrl ?? body.biblePath;
          const inlineBible = body.seedArchive?.bibleText ?? body.bibleText;
          if (!(body.premise ?? body.pitch)?.trim() && !body.seedArchive && !body.archivePaths?.length) throw new HarnessHttpError(400, 'VALIDATION_ERROR', 'Replacing a story requires a premise or a seed archive.');
          if (body.seedArchive && !inlineBible && source && !/^https?:\/\//i.test(source) && !fs.existsSync(source)) throw new HarnessHttpError(400, 'VALIDATION_ERROR', `Seed path not found: ${source}`);
          claimed.add(id);
          try {
            await removeStory(id);
          } finally {
            claimed.delete(id);
          }
        }
        // Before reading any saved draft: it must belong to the repo on disk, if there is one.
        reconcileStoryState(stateDir, id, repoDir);
        if (resume && !fs.existsSync(repoDir) && !body.premise && !body.pitch && !body.seedArchive) throw new HarnessHttpError(404, 'NOT_FOUND', `Story ${id} has no setup to resume.`);
        let saved: Record<string, unknown> = {};
        try { saved = JSON.parse(readTextNormalized(genesisFile)) as Record<string, unknown>; } catch { /* no metadata yet */ }
        const premise = body.premise ?? body.pitch ?? (resume && typeof saved.premise === 'string' ? saved.premise : '');
        let seedArchive = body.seedArchive ? { ...body.seedArchive, bibleText: body.seedArchive.bibleText ?? body.bibleText } : undefined;
        if (resume && !seedArchive && typeof saved.bibleTempPath === 'string' && fs.existsSync(saved.bibleTempPath)) seedArchive = { sourcePathOrUrl: typeof saved.biblePath === 'string' ? saved.biblePath : undefined, sourceName: 'story_bible', type: 'md', bibleText: readTextNormalized(saved.bibleTempPath) };
        if (resume && !seedArchive && typeof saved.biblePath === 'string') seedArchive = { sourcePathOrUrl: saved.biblePath, sourceName: 'story_bible', type: 'md', bibleText: undefined };
        if (resume && !seedArchive && Array.isArray(saved.archivePaths) && typeof saved.archivePaths[0] === 'string') seedArchive = { sourcePathOrUrl: saved.archivePaths[0], sourceName: 'story_archive', type: 'local', bibleText: undefined };
        const profile = resolveGenesisProfile(profilesDir, resume ? saved.narrative_profile : undefined, body.narrative_profile, body.narrativeProfile);
        const readerTaste = typeof body.readerTaste === 'string' ? body.readerTaste : resume && typeof saved.readerTaste === 'string' ? saved.readerTaste : undefined;
        // initStoryRepo never overwrites an existing profile, so a resumed draft is updated here.
        const profileFile = path.join(repoDir, 'narrative_profile.yaml');
        if (profile && (body.narrative_profile !== undefined || body.narrativeProfile !== undefined) && fs.existsSync(profileFile)) {
          writeTextNormalized(profileFile, YAML.stringify(NarrativeProfileSchema.parse({ ...YAML.parse(readTextNormalized(profileFile)), ...profile })));
        }
        const bibleTempPath = path.join(draftDir, 'genesis_bible.md');
        fs.mkdirSync(draftDir, { recursive: true });
        const submittedBibleText = body.bibleText ?? (seedArchive?.type === 'md' ? seedArchive.bibleText : undefined);
        const submittedBiblePath = body.biblePath ?? (seedArchive?.type === 'md' ? seedArchive.sourcePathOrUrl : undefined);
        if (submittedBibleText && !resume) writeTextNormalized(bibleTempPath, submittedBibleText);
        saved = { ...saved, premise, narrative_profile: profile ?? saved.narrative_profile, ...(taxonomyInput?.data ? { genesisTaxonomy: taxonomyInput.data } : {}), ...(readerTaste !== undefined ? { readerTaste } : {}), ...(body.archivePaths ? { archivePaths: body.archivePaths } : {}), ...(submittedBiblePath ? { biblePath: submittedBiblePath } : {}), ...(submittedBibleText ? { bibleTempPath } : {}), ...(ingestAction === 'skip' || (seedArchive && saved.ingestCompleted !== true) ? { ingestCompleted: false } : {}), updatedAt: new Date().toISOString() };
        writeTextNormalized(genesisFile, JSON.stringify(saved, null, 2) + '\n');
        const persistLimitFailure = (error: unknown) => {
          if (!(error instanceof Slot2LimitError)) return;
          const errorPhase = 'phase' in error && typeof error.phase === 'string' ? error.phase : 'ingesting_canon';
          saved = { ...saved, lastPhase: errorPhase, lastCode: error.code, lastError: error.message, stepsUsed: error.stepsUsed, ingestCompleted: false, failedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
          writeTextNormalized(genesisFile, JSON.stringify(saved, null, 2) + '\n');
        };
        let activeStep: GenesisStep = 'repo';
        const labels: Record<string, string> = { splitting_bible: 'Prepare & split Story Bible', ingesting_canon: 'Extracting canon', refreshing_indexes: 'Refreshing archive indexes', synthesizing_intent: 'Authoring story intent', committing_genesis: 'Committing genesis' };
        const igniteStory = (emit: (event: string, data: unknown) => void, signal?: AbortSignal, keepOnAbort?: boolean) => {
          const callbacks = {
            onPhase: (phase: 'splitting_bible' | 'ingesting_canon' | 'refreshing_indexes' | 'synthesizing_intent' | 'committing_genesis') => {
              const freehandStep: GenesisStep = phase === 'committing_genesis' ? 'unit_00' : 'intent';
              const step: GenesisStep = modelProfile.execution_mode === 'freehand_single' ? freehandStep
                : phase === 'splitting_bible' ? 'archives'
                : phase === 'ingesting_canon' || phase === 'refreshing_indexes' ? 'entities'
                : freehandStep;
              saved = { ...saved, lastPhase: phase, lastError: undefined, lastCode: undefined, updatedAt: new Date().toISOString() };
              writeTextNormalized(genesisFile, JSON.stringify(saved, null, 2) + '\n');
              emit('phase', { phase, label: labels[phase] ?? phase, step, status: 'running' });
            },
            onProgress: (progress: unknown) => emit('progress', progress),
            onToken: (token: string) => emit('token', { token }),
          };
          const input = { premise, narrativeProfile: profile, readerTaste, signal, ...callbacks };
          const taxonomy = taxonomyInput?.data ?? GenesisTaxonomyConfigSchema.safeParse(saved.genesisTaxonomy).data;
          return modelProfile.execution_mode === 'freehand_single'
            ? new FreehandEngine({ client, scheduler, repoDir, stateDir, storyId: id, profile: modelProfile }).igniteStory({
                ...input,
                onCheckpoint: (step, status, message) => { if (status === 'running') activeStep = step; emit('phase', { phase: saved.lastPhase ?? 'genesis_checkpoint', message, step, status }); },
              })
            : sessionZero.igniteStory(repoDir, {
                ...input, taxonomy, seedArchive, keepOnAbort, ingestAction, ingestMaxSteps,
                ingestCompleted: typeof saved.ingestCompleted === 'boolean' ? saved.ingestCompleted : undefined,
                onIngestionComplete: (completed) => {
                  saved = { ...saved, ingestCompleted: completed, updatedAt: new Date().toISOString() };
                  writeTextNormalized(genesisFile, JSON.stringify(saved, null, 2) + '\n');
                },
                onCheckpoint: (step, status, message) => { if (status === 'running') activeStep = step; emit('phase', { phase: saved.lastPhase ?? 'genesis_checkpoint', message: message ?? `${step}: ${status}`, step, status }); if (step === 'entities' && status === 'skipped' && message) emit('progress', { step, status, message }); },
              });
        };
        const publish = (event: string, data: unknown) => hub.publish(id, event, data);
        const publishReady = async (commitHash: string) => {
          if (hub.subscriberCount(id) === 0) return;
          publish('ready', { storyId: id, state: stateSnapshot(repoDir, await deskBudgets(modelProfile)), commitHash, step: 'unit_00', status: 'done' });
          hub.stateChanged(id, 'created');
        };
        const streaming = req.headers.get('accept')?.includes('text/event-stream') || url.searchParams.get('stream') === '1';
        if (streaming) {
          const encoder = new TextEncoder();
          const controller = new AbortController();
          let clientCancelled = false;
          let closed = false;
          let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
          const stopKeepalive = () => {
            if (keepaliveTimer !== undefined) {
              clearInterval(keepaliveTimer);
              keepaliveTimer = undefined;
            }
          };
          const keepDraft = url.searchParams.get('keep') === '1';
          const signal = AbortSignal.any([req.signal, controller.signal]);
          const stream = new ReadableStream<Uint8Array>({ start(sink) {
            const safeEnqueue = (chunk: string) => {
              if (closed || signal.aborted) return;
              try { sink.enqueue(encoder.encode(chunk)); } catch { closed = true; stopKeepalive(); }
            };
            const emit = (event: string, data: unknown) => { publish(event, data); safeEnqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
            keepaliveTimer = setInterval(() => safeEnqueue(': keepalive\n\n'), keepaliveMs);
            const task = (async () => {
              const endRun = hub.beginRun(id);
              try {
                const result = await igniteStory(emit, signal, keepDraft);
                stories.delete(id);
                loadStory(id);
                fs.rmSync(genesisFile, { force: true }); fs.rmSync(bibleTempPath, { force: true });
                emit('ready', { storyId: id, state: stateSnapshot(repoDir, await deskBudgets(modelProfile)), commitHash: result.commitHash, step: 'unit_00', status: 'done' });
                hub.stateChanged(id, 'created');
              } catch (error) {
                const info = classifyError(error);
                logHarnessError(req.method, url.pathname, info, error);
                const paused = keepDraft && signal.aborted;
                saved = { ...saved, lastPhase: info.phase ?? saved.lastPhase, lastError: paused ? 'Paused by user' : info.message, ...(error instanceof Slot2LimitError ? { lastCode: error.code, stepsUsed: error.stepsUsed, ingestCompleted: false } : {}), failedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
                writeTextNormalized(genesisFile, JSON.stringify(saved, null, 2) + '\n');
                // Passive subscribers hear about the failure even when the requester has gone.
                emit('error', { ...errorBody(info).error, step: activeStep, status: 'failed' });
              } finally {
                endRun();
                stopKeepalive();
                closed = true;
                if (activeIgnitions.get(id)?.controller === controller) activeIgnitions.delete(id);
                if (clientCancelled && !keepDraft) discardUncommitted(id);
                try { sink.close(); } catch { /* the client may have cancelled the stream */ }
              }
            })();
            activeIgnitions.set(id, { controller, done: task });
            void task.catch(() => undefined);
          }, cancel() { closed = true; stopKeepalive(); clientCancelled = true; controller.abort(new DOMException('Client cancelled ignition', 'AbortError')); if (!keepDraft) discardUncommitted(id); } });
          return new Response(stream, { headers: { ...corsHeaders, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' } });
        }
        const endRun = hub.beginRun(id);
        claimed.add(id);
        try {
          const result = await igniteStory(publish);
          fs.rmSync(genesisFile, { force: true }); fs.rmSync(bibleTempPath, { force: true });
          stories.delete(id);
          loadStory(id);
          await publishReady(result.commitHash);
        } catch (error) {
          persistLimitFailure(error);
          publish('error', { ...errorBody(classifyError(error)).error, step: activeStep, status: 'failed' });
          throw error;
        } finally {
          claimed.delete(id);
          endRun();
        }
        return response({ id, repoDir }, 201);
      }
      if (parts[0] !== 'api' || parts[1] !== 'stories' || !parts[2]) return response(errorBody({ status: 404, code: 'NOT_FOUND', message: 'Not found.' }), 404);
      const id = safeId(parts[2]); if (!id) return response(errorBody({ status: 400, code: 'INVALID_ID', message: 'Invalid story id.' }), 400);
      const rest = parts.slice(3);
      if (rest.length === 0 && req.method === 'DELETE') {
        const repoDir = manager.storyDir(id);
        const resolved = path.resolve(repoDir);
        if (!resolved.startsWith(`${path.resolve(storiesRoot)}${path.sep}`)) return response(errorBody({ status: 400, code: 'INVALID_ID', message: 'Invalid story id.' }), 400);
        const active = activeIgnitions.get(id);
        if (active) { active.controller.abort(new DOMException('Draft discarded', 'AbortError')); await active.done.catch(() => undefined); }
        if (runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim() && url.searchParams.get('force') !== '1') return response(errorBody({ status: 409, code: 'CONFLICT', message: 'Committed stories require force=1 to delete.' }), 409);
        await removeStory(id);
        hub.closeStory(id); return response({ ok: true, id });
      }
      // Deliberately before loadStory: a client may subscribe first, then create the story.
      if (rest.length === 1 && rest[0] === 'events' && req.method === 'GET') return hub.subscribe(id, req.signal, corsHeaders);
      if (rest[0] === 'brainstorm' && req.method === 'POST') {
        const { message } = await req.json() as { message: string };
        const result = await sessionZero.brainstormTurn(manager.storyDir(id), message, brainstorms.get(id) ?? []);
        brainstorms.set(id, result.messages); return response({ reply: result.reply });
      }
      // Plain repo reads: no engine is loaded and no model is called.
      if (rest.length === 1 && (rest[0] === 'files' || rest[0] === 'search') && req.method === 'GET') {
        if (!manager.exists(id)) throw new HarnessHttpError(404, 'NOT_FOUND', `Story ${id} was not found.`);
        const repoDir = manager.storyDir(id);
        return response(rest[0] === 'files' ? readStoryFile(repoDir, url.searchParams) : await searchStory(repoDir, url.searchParams));
      }
      // So the story's engines are built from the server's real slot layout, not the fallback.
      await client.fetchProps(modelProfile.safety.fallback_n_ctx, AbortSignal.timeout(5_000));
      const story = loadStory(id);
      if (rest[0] === 'state' && req.method === 'GET') return response({ ...stateSnapshot(story.repoDir, await deskBudgets(story.modelProfile)), execution_mode: story.modelProfile.execution_mode, model_profile_name: story.modelProfile.name, recovery: readStoryRecoveryState(id, story.repoDir, stateDir, story.modelProfile.execution_mode) });
      if (rest[0] === 'profile' && req.method === 'PATCH') {
        const incoming = await req.json() as Record<string, unknown>; const profilePath = path.join(story.repoDir, 'narrative_profile.yaml');
        const current = YAML.parse(readTextNormalized(profilePath)) ?? {}; const updated = NarrativeProfileSchema.parse({ ...current, ...incoming });
        writeTextNormalized(profilePath, YAML.stringify(updated)); hub.stateChanged(id, 'profile'); return response({ narrative_profile: updated });
      }
      if (rest[0] === 'units' && rest[1] && req.method === 'GET') return fileResponse(path.join(story.repoDir, 'units', `${path.basename(rest[1])}.md`));
      if (rest[0] === 'entities' && rest[1] && req.method === 'GET') return fileResponse(path.join(story.repoDir, 'entities', `${path.basename(rest[1])}.md`));
      if (rest[0] === 'turn' && req.method === 'POST') return await turnSse(req, story, url.pathname, keepaliveMs, hub);
      if (rest.length === 1 && rest[0] === 'consult' && req.method === 'POST') {
        const b = await req.json() as { question?: unknown; verbatim?: unknown };
        if (typeof b.question !== 'string' || !b.question.trim()) throw new HarnessHttpError(400, 'VALIDATION_ERROR', 'question is required.');
        if (b.verbatim !== undefined && typeof b.verbatim !== 'boolean') throw new HarnessHttpError(400, 'VALIDATION_ERROR', 'verbatim must be a boolean.');
        if (activeIgnitions.has(id)) throw new HarnessHttpError(409, 'CONFLICT', 'Story setup is still running.');
        server.timeout(req, 0);
        return response({ brief: await consultStory(story, b.question.trim(), b.verbatim, req.signal) });
      }
      if (rest[0] === 'steering' && rest[1] === 'taste' && req.method === 'POST') { const b = await req.json() as { instruction?: string; veto?: string }; await story.steering.applyTasteVeto(story.repoDir, b.instruction ?? b.veto ?? ''); hub.stateChanged(id, 'taste'); return response({ ok: true }); }
      // Deferral and pin edit files a failing consult would roll back, so they wait for it.
      if (rest[0] === 'steering' && rest[1] === 'defer' && req.method === 'POST') { const b = await req.json() as { debtId?: string; summary: string; earliestUnit: number; rule?: string }; await story.consulting; await story.steering.applySoftDeferral(story.repoDir, b); hub.stateChanged(id, 'defer'); return response({ ok: true }); }
      if (rest[0] === 'debts' && rest[1] && rest[2] === 'pin' && req.method === 'POST') { await story.consulting; await story.steering.pinDebt(story.repoDir, rest[1]); hub.stateChanged(id, 'defer'); return response({ ok: true }); }
      if (rest[0] === 'steering' && rest[1] === 'pivot' && req.method === 'POST') {
        const b = await req.json() as { targetUnitTag: string; pivotInstruction: string };
        const endRun = hub.beginRun(id);
        try {
          const result = await story.steering.applyHardPivot(story.repoDir, b);
          hub.stateChanged(id, 'pivot');
          return response({ ok: true, result });
        } catch (error) {
          hub.publish(id, 'error', errorBody(classifyError(error)).error);
          throw error;
        } finally {
          endRun();
        }
      }
      return response(errorBody({ status: 404, code: 'NOT_FOUND', message: 'Not found.' }), 404);
    } catch (error) {
      const info = classifyError(error);
      logHarnessError(req.method, url.pathname, info, error);
      return response(errorBody(info), info.status);
    }
  } });
}

export function readStoryRecoveryState(storyId: string, repoDir: string, stateDir: string, executionMode: ModelProfile['execution_mode']): StoryRecoveryState {
  const recovery: StoryRecoveryState = { hasPendingReconcile: false };
  try {
    const staged = listMarkdownFiles(path.join(repoDir, 'staged'));
    if (staged.length) recovery.stagedUnit = staged[0]!.replace(/\.md$/i, '');
  } catch { /* a missing or unreadable staged directory is empty for status purposes */ }
  try {
    const runtimeFile = path.join(stateDir, `${storyId}.json`);
    if (fs.existsSync(runtimeFile)) {
      const runtime = JSON.parse(readTextNormalized(runtimeFile)) as Record<string, unknown>;
      const pending = runtime.pending_reconcile;
      if (pending && typeof pending === 'object' && typeof (pending as Record<string, unknown>).unitId === 'string' && typeof (pending as Record<string, unknown>).unitPath === 'string') {
        recovery.hasPendingReconcile = true;
        recovery.pendingReason = String((pending as Record<string, unknown>).unitId);
      } else {
        const cycleA = runtime.cycleA;
        if (cycleA && typeof cycleA === 'object' && typeof (cycleA as Record<string, unknown>).pendingReconcileUnit === 'string') {
          const unit = String((cycleA as Record<string, unknown>).pendingReconcileUnit).trim();
          if (unit) {
            recovery.hasPendingReconcile = true;
            recovery.pendingReason = unit;
          }
        }
      }
    }
  } catch { /* missing or malformed runtime state does not imply pending work */ }
  if (executionMode === 'freehand_single') {
    recovery.hasFreehandTranscript = false;
    recovery.freehandTranscriptMessages = 0;
    try {
      const transcriptFile = path.join(stateDir, storyId, 'transcript.json');
      if (fs.existsSync(transcriptFile)) {
        const transcript = JSON.parse(readTextNormalized(transcriptFile)) as unknown;
        if (Array.isArray(transcript)) {
          recovery.hasFreehandTranscript = true;
          recovery.freehandTranscriptMessages = transcript.length;
        }
      }
    } catch { /* corrupt transcript is reported as unavailable */ }
  }
  return recovery;
}

const corsHeaders = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
function fileResponse(file: string): Response { return fs.existsSync(file) ? new Response(readTextNormalized(file), { headers: { ...corsHeaders, 'Content-Type': 'text/markdown; charset=utf-8' } }) : Response.json(errorBody({ status: 404, code: 'NOT_FOUND', message: 'Not found.' }), { status: 404, headers: corsHeaders }); }
function stateSnapshot(repoDir: string, budgets: DerivedContextBudgets): Record<string, unknown> {
  const profileFile = path.join(repoDir, 'narrative_profile.yaml'); const taste = path.join(repoDir, 'reader_taste.md'); const compass = path.join(repoDir, 'macro_compass.md'); const showrunner = path.join(repoDir, 'desk_showrunner.md'); const stage = path.join(repoDir, 'desk_stage.md'); const events = path.join(repoDir, 'turn_events.json');
  const showrunnerExpanded = expandDesk(repoDir, 'desk_showrunner.md', budgets.deskShowrunnerTokens);
  const stageExpanded = expandDesk(repoDir, 'desk_stage.md', budgets.deskStageTokens);
  const units = loadUnits(repoDir).units;
  const staged = loadUnits(repoDir, 'staged').units;
  const unitMeta: Record<string, { chapter_title?: string }> = {};
  for (const unit of [...units, ...staged]) {
    if (unit.frontmatter.chapter_title) {
      unitMeta[unit.unitId] = { chapter_title: unit.frontmatter.chapter_title };
    }
  }
  const intent = path.join(repoDir, 'author_intent.md');
  const archiveIndex = readArchiveIndex(repoDir);
  return { ...(fs.existsSync(intent) ? { authorIntent: readTextNormalized(intent) } : {}), ...(archiveIndex !== undefined ? { archiveIndex } : {}), narrative_profile: fs.existsSync(profileFile) ? YAML.parse(readTextNormalized(profileFile)) : {}, reader_taste: fs.existsSync(taste) ? readTextNormalized(taste) : '', debts: loadDebts(repoDir).debts, entitiesIndex: fs.existsSync(path.join(repoDir, 'entities/INDEX.md')) ? readTextNormalized(path.join(repoDir, 'entities/INDEX.md')) : '', timeline: fs.existsSync(path.join(repoDir, 'units/TIMELINE.md')) ? readTextNormalized(path.join(repoDir, 'units/TIMELINE.md')) : '', deskShowrunner: fs.existsSync(showrunner) ? readTextNormalized(showrunner) : '', deskStage: fs.existsSync(stage) ? readTextNormalized(stage) : '', macroCompass: fs.existsSync(compass) ? readTextNormalized(compass) : '', deskStats: { showrunnerTokens: showrunnerExpanded.totalTokens, showrunnerMax: showrunnerExpanded.maxTokens, stageTokens: stageExpanded.totalTokens, stageMax: stageExpanded.maxTokens }, units, staged, unitMeta, latestEvents: fs.existsSync(events) ? JSON.parse(readTextNormalized(events)) : null, entities: [...loadEntities(repoDir).entities.keys()] };
}
/**
 * Read-only canon question. Holds the turn lock because a failed Slot 2 run restores the
 * archive to its starting state, which must not overlap a turn's own archive writes.
 */
async function consultStory(story: StoryRuntime, question: string, verbatim: boolean | undefined, requestSignal: AbortSignal): Promise<string> {
  const controller = new AbortController(); story.controllers.add(controller);
  const signal = AbortSignal.any([requestSignal, controller.signal]);
  const task = withTurnLock(story, async () => {
    signal.throwIfAborted();
    const consult = story.slot2.consultAssistant(story.repoDir, { request: question, need: 'Answer the question from established canon.', verbatim, priority: 'HIGH', signal });
    story.consulting = consult.catch(() => undefined);
    return (await consult).brief;
  });
  // Registered like a turn so a hard pivot aborts and waits for it before rolling back.
  story.activeRuns.add(task);
  try { return await task; }
  finally { story.activeRuns.delete(task); story.controllers.delete(controller); }
}

async function turnSse(req: Request, story: StoryRuntime, pathname: string, keepaliveMs: number, hub: StoryEventHub): Promise<Response> {
  const raw = await req.json() as Record<string, unknown>;
  const storedProfile = YAML.parse(readTextNormalized(path.join(story.repoDir, 'narrative_profile.yaml'))) as { preferred_cycle?: string };
  const explicitCycle = raw.cycle ?? (raw.narrative_profile as { preferred_cycle?: string } | undefined)?.preferred_cycle;
  const cycleAMode = raw.mode === 'advance' || raw.mode === 'coldStart' || (explicitCycle ?? storedProfile.preferred_cycle) === 'A';
  const body = cycleAMode ? raw : TurnRequestSchema.parse(raw);
  const controller = new AbortController(); story.controllers.add(controller);
  let closed = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  const stopKeepalive = () => {
    if (keepaliveTimer !== undefined) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
    }
  };
  const stream = new ReadableStream<Uint8Array>({ start(sink) {
    const enc = new TextEncoder();
    const safeEnqueue = (chunk: string) => {
      if (closed || controller.signal.aborted) return;
      try { sink.enqueue(enc.encode(chunk)); } catch { closed = true; stopKeepalive(); }
    };
    const emit = (event: string, data: unknown) => { hub.publish(story.id, event, data); safeEnqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    const endRun = hub.beginRun(story.id);
    const reportStatus = (message: string) => emit('status', { status: 'running', message });
    keepaliveTimer = setInterval(() => safeEnqueue(': keepalive\n\n'), keepaliveMs);
    reportStatus(cycleAMode ? 'Author scripting beats…' : 'Preparing the next scene…');
    const run = async () => {
      try {
        if (story.freehand) {
          const result = await story.freehand.executeTurn({
            externalInput: typeof raw.external_input === 'string' ? raw.external_input : undefined,
            worldConstraints: raw.world_constraints as string | string[] | Record<string, unknown> | undefined,
            signal: controller.signal,
            onStatus: reportStatus,
            onToken: (token) => emit('token', { token }),
          });
          emit('unit_ready', { unit_id: result.unitId, text: result.text });
          emit('signals', result.commitResult ?? null);
          if (result.commitResult?.ok) hub.stateChanged(story.id, 'unit_committed');
        } else if (cycleAMode) {
          let ready = false; let earlySignals: unknown;
          const common = {
            externalInput: String(raw.external_input ?? ''),
            worldConstraints: raw.world_constraints as string | string[] | Record<string, unknown> | undefined,
            profileOverride: raw.narrative_profile as import('@story-harness/shared').NarrativeProfile | undefined,
            waitForSignals: false,
            onToken: (token: string) => emit('token', { token }),
            onStatus: reportStatus,
            onSignals: (signals: unknown) => { if (ready) emit('signals', signals); else earlySignals = signals; },
            signal: controller.signal,
          };
          const result = raw.mode === 'coldStart'
            ? await story.cycleA.runLiveEdgeTurn(common)
            : await story.cycleA.advanceUnit({ ...common, awaitCommit: false });
          emit('unit_ready', {
            unit_id: result.unitId,
            text: result.text,
            ...(result.chapterTitle ? { chapter_title: result.chapterTitle } : {}),
          });
          ready = true;
          if (earlySignals !== undefined) emit('signals', earlySignals);
          await (result.signalsPromise ?? result.commitPromise);
          hub.stateChanged(story.id, 'unit_committed');
        } else {
          let ready = false; let earlySignals: unknown;
          const result = await story.cycleB.executeTurn(story.repoDir, { ...body as ReturnType<typeof TurnRequestSchema.parse>, signal: controller.signal, onStatus: reportStatus, onToken: (token) => emit('token', { token }), onSignals: (signals) => { if (ready) emit('signals', signals); else earlySignals = signals; } });
          emit('unit_ready', { unit_id: result.unitId, text: result.text });
          ready = true; if (earlySignals !== undefined) emit('signals', earlySignals);
          await result.signalsPromise;
          hub.stateChanged(story.id, 'unit_committed');
        }
        emit('status', { status: 'complete' });
      } catch (error) {
        const info = classifyError(error);
        logHarnessError(req.method, pathname, info, error);
        emit('error', errorBody(info).error);
      } finally {
        endRun();
        stopKeepalive();
        closed = true;
        story.controllers.delete(controller);
        try { sink.close(); } catch { /* stream may already be closed or cancelled */ }
      }
    };
    const task = withTurnLock(story, run); story.activeRuns.add(task); void task.finally(() => story.activeRuns.delete(task));
  }, cancel() { closed = true; stopKeepalive(); controller.abort(); } });
  return new Response(stream, { headers: { ...corsHeaders, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' } });
}

async function withTurnLock<T>(story: StoryRuntime, work: () => Promise<T>): Promise<T> {
  const previous = story.busy ?? Promise.resolve();
  let release!: () => void;
  const lock = new Promise<void>((resolve) => { release = resolve; });
  story.busy = lock;
  await previous;
  try { return await work(); }
  finally { release(); if (story.busy === lock) story.busy = null; }
}
