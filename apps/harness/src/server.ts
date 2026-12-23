import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { ZodError } from 'zod';
import { LlamaClient, LlamaError, SlotScheduler, type LlamaTelemetryEvent } from '@story-harness/llm';
import { expandDesk, loadDebts, loadEntities, loadUnits, readTextNormalized, runGit, writeTextNormalized } from '@story-harness/repo';
import { NarrativeProfileSchema, TurnRequestSchema } from '@story-harness/shared';
import { CycleAEngine } from './cycleAEngine.ts';
import { CycleBEngine } from './cycleBEngine.ts';
import { FreehandEngine } from './freehandEngine.ts';
import { loadModelProfile } from './profile.ts';
import { SessionZeroService } from './sessionZero.ts';
import { Slot0Writer } from './slot0Writer.ts';
import { Slot1Session } from './slot1Session.ts';
import { Slot2Service } from './slot2Service.ts';
import { SteeringService } from './steeringService.ts';
import { StoryManager } from './storyManager.ts';
import type { ModelProfile } from '@story-harness/shared';

const SSE_KEEPALIVE_MS = 5_000;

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
}
interface StoryRuntime { id: string; repoDir: string; slot0: Slot0Writer; slot1: Slot1Session; slot2: Slot2Service; cycleA: CycleAEngine; cycleB: CycleBEngine; freehand?: FreehandEngine; steering: SteeringService; busy: Promise<unknown> | null; controllers: Set<AbortController>; activeRuns: Set<Promise<unknown>>; brainstorm: import('@story-harness/llm').ChatMessage[]; }

interface StructuredErrorInfo {
  status: number;
  code: string;
  message: string;
  phase?: string;
  slot?: number;
  details?: unknown;
}

class HarnessHttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HarnessHttpError';
    this.status = status;
    this.code = code;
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
  if (error instanceof HarnessHttpError) {
    return { status: error.status, code: error.code, message: error.message, phase };
  }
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
  fs.mkdirSync(storiesRoot, { recursive: true });
  const resolvedBaseUrl = opts.baseUrl ?? process.env.LLAMA_SERVER_URL ?? process.env.LLAMA_BASE_URL ?? 'http://127.0.0.1:8080';
  const keepaliveMs = opts.sseKeepaliveMs ?? SSE_KEEPALIVE_MS;
  const client = opts.client ?? new LlamaClient({
    baseUrl: resolvedBaseUrl,
    apiKey: process.env.LLAMA_API_KEY,
    skipZrokInterstitial: opts.skipZrokInterstitial ?? (process.env.LLAMA_SKIP_ZROK_INTERSTITIAL === '1'),
    onTelemetry: opts.onTelemetry,
  });
  const modelProfile = opts.modelProfile ?? loadModelProfile();
  const scheduler = opts.scheduler ?? new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2 = new Slot2Service({ client, scheduler, stateDir });
  const sessionZero = new SessionZeroService({
    client,
    scheduler,
    slot2Service: slot2,
    includeLayoutExamples: modelProfile.include_layout_examples,
    stateDir,
  });
  const stories = new Map<string, StoryRuntime>();
  const brainstorms = new Map<string, import('@story-harness/llm').ChatMessage[]>();
  const safeId = (s: string) => /^[a-zA-Z0-9_-]+$/.test(s) ? s : null;
  const loadStory = (id: string): StoryRuntime => {
    const existing = stories.get(id); if (existing) return existing;
    const repoDir = manager.storyDir(id);
    if (!manager.exists(id)) throw new HarnessHttpError(404, 'NOT_FOUND', `Story ${id} was not found.`);
    const slot0 = new Slot0Writer({ client, scheduler });
    const slot1 = new Slot1Session({ client, scheduler, slot2Service: slot2, repoDir, stateDir });
    const cycleA = new CycleAEngine({ repoDir, slot0, slot1, slot2, stateDir });
    const cycleB = new CycleBEngine({ repoDir, slot0, slot1, slot2, stateDir, waitForSlot2: () => cycleA.waitForCommit() });
    const freehand =
      modelProfile.execution_mode === 'freehand_single'
        ? new FreehandEngine({ client, scheduler, repoDir, stateDir, storyId: id, profile: modelProfile })
        : undefined;
    cycleA.setExternalBarrier(() => cycleB.waitForCommit());
    const runtime: StoryRuntime = { id, repoDir, slot0, slot1, slot2, cycleA, cycleB, freehand, steering: undefined as never, busy: null, controllers: new Set(), activeRuns: new Set(), brainstorm: [] };
    runtime.steering = new SteeringService({ repoDir, slot0, slot1, slot2, cycleA, cycleB, abortStory: () => { for (const c of runtime.controllers) c.abort(); }, waitForActive: async () => { await Promise.allSettled([...runtime.activeRuns]); } });
    stories.set(id, runtime); return runtime;
  };
  const response = (body: unknown, status = 200) => Response.json(body, { status, headers: corsHeaders });
  return Bun.serve({ port: opts.port ?? 0, hostname: opts.hostname ?? '127.0.0.1', idleTimeout: 255, fetch: async (req) => {
    const url = new URL(req.url); const parts = url.pathname.split('/').filter(Boolean);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
    try {
      if (url.pathname === '/api/health') return response({ ok: true });
      if (url.pathname === '/api/stories' && req.method === 'GET') return response({ stories: manager.list() });
      if (url.pathname === '/api/stories' && req.method === 'POST') {
        const body = await req.json() as { id?: string; premise?: string; pitch?: string; narrative_profile?: unknown; bibleText?: string; seedArchive?: Parameters<SessionZeroService['igniteStory']>[1]['seedArchive'] };
        const id = safeId(body.id ?? `story_${Date.now()}`); if (!id) return response(errorBody({ status: 400, code: 'INVALID_ID', message: 'Invalid story id.' }), 400);
        const repoDir = manager.storyDir(id);
        if (fs.existsSync(repoDir)) {
          const runtimePath = path.join(stateDir, `${id}.json`);
          let resumableIgnition = false;
          try {
            const runtimeState = JSON.parse(readTextNormalized(runtimePath)) as { ignition?: Record<string, unknown> };
            resumableIgnition = !!runtimeState.ignition && runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim().length === 0;
          } catch { /* no recoverable ignition checkpoint */ }
          if (!resumableIgnition) return response(errorBody({ status: 409, code: 'CONFLICT', message: 'Story already exists.' }), 409);
        }
        const profile = body.narrative_profile ? NarrativeProfileSchema.partial().parse(body.narrative_profile) : undefined;
        const seedArchive = body.seedArchive ? { ...body.seedArchive, bibleText: body.seedArchive.bibleText ?? body.bibleText } : undefined;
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
          const signal = AbortSignal.any([req.signal, controller.signal]);
          const labels: Record<string, string> = { splitting_bible: 'Prepare & split Story Bible', ingesting_canon: 'Extracting canon', refreshing_indexes: 'Refreshing archive indexes', synthesizing_intent: 'Authoring story intent', committing_genesis: 'Committing genesis' };
          const stream = new ReadableStream<Uint8Array>({ start(sink) {
            const safeEnqueue = (chunk: string) => {
              if (closed || signal.aborted) return;
              try { sink.enqueue(encoder.encode(chunk)); } catch { closed = true; stopKeepalive(); }
            };
            const emit = (event: string, data: unknown) => safeEnqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            keepaliveTimer = setInterval(() => safeEnqueue(': keepalive\n\n'), keepaliveMs);
            const task = (async () => {
              try {
                const result =
                  modelProfile.execution_mode === 'freehand_single'
                    ? await new FreehandEngine({ client, scheduler, repoDir, stateDir, storyId: id, profile: modelProfile }).igniteStory({
                        premise: body.premise ?? body.pitch ?? '',
                        narrativeProfile: profile,
                        signal,
                        onPhase: (phase) => emit('phase', { phase, label: labels[phase] ?? phase }),
                        onProgress: (progress) => emit('progress', progress),
                        onToken: (token) => emit('token', { token }),
                      })
                    : await sessionZero.igniteStory(repoDir, {
                        premise: body.premise ?? body.pitch ?? '', narrativeProfile: profile, seedArchive, signal,
                        onPhase: (phase) => emit('phase', { phase, label: labels[phase] ?? phase }),
                        onProgress: (progress) => emit('progress', progress),
                        onToken: (token) => emit('token', { token }),
                      });
                loadStory(id);
                emit('ready', { storyId: id, state: stateSnapshot(repoDir), commitHash: result.commitHash });
              } catch (error) {
                const info = classifyError(error);
                logHarnessError(req.method, url.pathname, info, error);
                if (!signal.aborted) emit('error', errorBody(info).error);
              } finally {
                stopKeepalive();
                closed = true;
                if (clientCancelled && fs.existsSync(repoDir) && runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim() === '') fs.rmSync(repoDir, { recursive: true, force: true });
                try { sink.close(); } catch { /* the client may have cancelled the stream */ }
              }
            })();
            void task.catch(() => undefined);
          }, cancel() { closed = true; stopKeepalive(); clientCancelled = true; controller.abort(new DOMException('Client cancelled ignition', 'AbortError')); if (fs.existsSync(repoDir) && runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim() === '') fs.rmSync(repoDir, { recursive: true, force: true }); } });
          return new Response(stream, { headers: { ...corsHeaders, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' } });
        }
        await sessionZero.igniteStory(repoDir, { premise: body.premise ?? body.pitch ?? '', narrativeProfile: profile, seedArchive });
        loadStory(id);
        return response({ id, repoDir }, 201);
      }
      if (parts[0] !== 'api' || parts[1] !== 'stories' || !parts[2]) return response(errorBody({ status: 404, code: 'NOT_FOUND', message: 'Not found.' }), 404);
      const id = safeId(parts[2]); if (!id) return response(errorBody({ status: 400, code: 'INVALID_ID', message: 'Invalid story id.' }), 400);
      const rest = parts.slice(3);
      if (rest[0] === 'brainstorm' && req.method === 'POST') {
        const { message } = await req.json() as { message: string };
        const result = await sessionZero.brainstormTurn(manager.storyDir(id), message, brainstorms.get(id) ?? []);
        brainstorms.set(id, result.messages); return response({ reply: result.reply });
      }
      const story = loadStory(id);
      if (rest[0] === 'state' && req.method === 'GET') return response(stateSnapshot(story.repoDir));
      if (rest[0] === 'profile' && req.method === 'PATCH') {
        const incoming = await req.json() as Record<string, unknown>; const profilePath = path.join(story.repoDir, 'narrative_profile.yaml');
        const current = YAML.parse(readTextNormalized(profilePath)) ?? {}; const updated = NarrativeProfileSchema.parse({ ...current, ...incoming });
        writeTextNormalized(profilePath, YAML.stringify(updated)); return response({ narrative_profile: updated });
      }
      if (rest[0] === 'units' && rest[1] && req.method === 'GET') return fileResponse(path.join(story.repoDir, 'units', `${path.basename(rest[1])}.md`));
      if (rest[0] === 'entities' && rest[1] && req.method === 'GET') return fileResponse(path.join(story.repoDir, 'entities', `${path.basename(rest[1])}.md`));
      if (rest[0] === 'turn' && req.method === 'POST') return await turnSse(req, story, url.pathname, keepaliveMs);
      if (rest[0] === 'steering' && rest[1] === 'taste' && req.method === 'POST') { const b = await req.json() as { instruction?: string; veto?: string }; await story.steering.applyTasteVeto(story.repoDir, b.instruction ?? b.veto ?? ''); return response({ ok: true }); }
      if (rest[0] === 'steering' && rest[1] === 'defer' && req.method === 'POST') { const b = await req.json() as { debtId?: string; summary: string; earliestUnit: number; rule?: string }; await story.steering.applySoftDeferral(story.repoDir, b); return response({ ok: true }); }
      if (rest[0] === 'debts' && rest[1] && rest[2] === 'pin' && req.method === 'POST') { await story.steering.pinDebt(story.repoDir, rest[1]); return response({ ok: true }); }
      if (rest[0] === 'steering' && rest[1] === 'pivot' && req.method === 'POST') { const b = await req.json() as { targetUnitTag: string; pivotInstruction: string }; const result = await story.steering.applyHardPivot(story.repoDir, b); return response({ ok: true, result }); }
      return response(errorBody({ status: 404, code: 'NOT_FOUND', message: 'Not found.' }), 404);
    } catch (error) {
      const info = classifyError(error);
      logHarnessError(req.method, url.pathname, info, error);
      return response(errorBody(info), info.status);
    }
  } });
}

const corsHeaders = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
function fileResponse(file: string): Response { return fs.existsSync(file) ? new Response(readTextNormalized(file), { headers: { ...corsHeaders, 'Content-Type': 'text/markdown; charset=utf-8' } }) : Response.json(errorBody({ status: 404, code: 'NOT_FOUND', message: 'Not found.' }), { status: 404, headers: corsHeaders }); }
function stateSnapshot(repoDir: string): unknown {
  const profileFile = path.join(repoDir, 'narrative_profile.yaml'); const taste = path.join(repoDir, 'reader_taste.md'); const compass = path.join(repoDir, 'macro_compass.md'); const showrunner = path.join(repoDir, 'desk_showrunner.md'); const stage = path.join(repoDir, 'desk_stage.md'); const events = path.join(repoDir, 'turn_events.json');
  const showrunnerExpanded = expandDesk(repoDir, 'desk_showrunner.md', 3500);
  const stageExpanded = expandDesk(repoDir, 'desk_stage.md', 800);
  return { narrative_profile: fs.existsSync(profileFile) ? YAML.parse(readTextNormalized(profileFile)) : {}, reader_taste: fs.existsSync(taste) ? readTextNormalized(taste) : '', debts: loadDebts(repoDir).debts, entitiesIndex: fs.existsSync(path.join(repoDir, 'entities/INDEX.md')) ? readTextNormalized(path.join(repoDir, 'entities/INDEX.md')) : '', timeline: fs.existsSync(path.join(repoDir, 'units/TIMELINE.md')) ? readTextNormalized(path.join(repoDir, 'units/TIMELINE.md')) : '', deskShowrunner: fs.existsSync(showrunner) ? readTextNormalized(showrunner) : '', deskStage: fs.existsSync(stage) ? readTextNormalized(stage) : '', macroCompass: fs.existsSync(compass) ? readTextNormalized(compass) : '', deskStats: { showrunnerTokens: showrunnerExpanded.totalTokens, showrunnerMax: showrunnerExpanded.maxTokens, stageTokens: stageExpanded.totalTokens, stageMax: stageExpanded.maxTokens }, units: loadUnits(repoDir).units, staged: loadUnits(repoDir, 'staged').units, latestEvents: fs.existsSync(events) ? JSON.parse(readTextNormalized(events)) : null, entities: [...loadEntities(repoDir).entities.keys()] };
}
async function turnSse(req: Request, story: StoryRuntime, pathname: string, keepaliveMs: number): Promise<Response> {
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
    const emit = (event: string, data: unknown) => safeEnqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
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
        } else if (cycleAMode) {
          const common = { externalInput: String(raw.external_input ?? ''), worldConstraints: raw.world_constraints as string | string[] | Record<string, unknown> | undefined, profileOverride: raw.narrative_profile as import('@story-harness/shared').NarrativeProfile | undefined, onToken: (token: string) => emit('token', { token }), onStatus: reportStatus, signal: controller.signal };
          const result = raw.mode === 'coldStart' ? await story.cycleA.runLiveEdgeTurn(common) : await story.cycleA.advanceUnit(common);
          emit('unit_ready', { unit_id: result.unitId, text: result.text }); emit('signals', result.commitResult ?? null);
        } else {
          let ready = false; let earlySignals: unknown;
          const result = await story.cycleB.executeTurn(story.repoDir, { ...body as ReturnType<typeof TurnRequestSchema.parse>, signal: controller.signal, onStatus: reportStatus, onToken: (token) => emit('token', { token }), onSignals: (signals) => { if (ready) emit('signals', signals); else earlySignals = signals; } });
          emit('unit_ready', { unit_id: result.unitId, text: result.text });
          ready = true; if (earlySignals !== undefined) emit('signals', earlySignals);
          await result.signalsPromise;
        }
        emit('status', { status: 'complete' });
      } catch (error) {
        const info = classifyError(error);
        logHarnessError(req.method, pathname, info, error);
        emit('error', errorBody(info).error);
      } finally {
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
