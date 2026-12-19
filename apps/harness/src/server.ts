import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { expandDesk, loadDebts, loadEntities, loadUnits, readTextNormalized, runGit, writeTextNormalized } from '@story-harness/repo';
import { NarrativeProfileSchema, TurnRequestSchema } from '@story-harness/shared';
import { CycleAEngine } from './cycleAEngine.ts';
import { CycleBEngine } from './cycleBEngine.ts';
import { SessionZeroService } from './sessionZero.ts';
import { Slot0Writer } from './slot0Writer.ts';
import { Slot1Session } from './slot1Session.ts';
import { Slot2Service } from './slot2Service.ts';
import { SteeringService } from './steeringService.ts';
import { StoryManager } from './storyManager.ts';

export interface HarnessServerOptions { port?: number; hostname?: string; storiesRoot?: string; stateDir?: string; client?: LlamaClient; scheduler?: SlotScheduler; baseUrl?: string; }
interface StoryRuntime { id: string; repoDir: string; slot0: Slot0Writer; slot1: Slot1Session; slot2: Slot2Service; cycleA: CycleAEngine; cycleB: CycleBEngine; steering: SteeringService; busy: Promise<unknown> | null; controllers: Set<AbortController>; activeRuns: Set<Promise<unknown>>; brainstorm: import('@story-harness/llm').ChatMessage[]; }

export function createHarnessServer(opts: HarnessServerOptions = {}): ReturnType<typeof Bun.serve> {
  const manager = new StoryManager(opts.storiesRoot ?? process.env.STORIES_ROOT ?? './stories');
  const storiesRoot = manager.storiesRoot;
  const stateDir = path.resolve(opts.stateDir ?? path.join(import.meta.dir, '..', '.state'));
  fs.mkdirSync(storiesRoot, { recursive: true });
  const client = opts.client ?? new LlamaClient({ baseUrl: opts.baseUrl ?? process.env.LLAMA_SERVER_URL ?? 'http://127.0.0.1:8080', apiKey: process.env.LLAMA_API_KEY, skipZrokInterstitial: process.env.LLAMA_SKIP_ZROK_INTERSTITIAL === '1' });
  const scheduler = opts.scheduler ?? new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2 = new Slot2Service({ client, scheduler });
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service: slot2 });
  const stories = new Map<string, StoryRuntime>();
  const brainstorms = new Map<string, import('@story-harness/llm').ChatMessage[]>();
  const safeId = (s: string) => /^[a-zA-Z0-9_-]+$/.test(s) ? s : null;
  const loadStory = (id: string): StoryRuntime => {
    const existing = stories.get(id); if (existing) return existing;
    const repoDir = manager.storyDir(id);
    if (!manager.exists(id)) throw new Error(`Story ${id} was not found.`);
    const slot0 = new Slot0Writer({ client, scheduler });
    const slot1 = new Slot1Session({ client, scheduler, slot2Service: slot2, repoDir, stateDir });
    const cycleA = new CycleAEngine({ repoDir, slot0, slot1, slot2 });
    const cycleB = new CycleBEngine({ repoDir, slot0, slot1, slot2, stateDir, waitForSlot2: () => cycleA.waitForCommit() });
    cycleA.setExternalBarrier(() => cycleB.waitForCommit());
    const runtime: StoryRuntime = { id, repoDir, slot0, slot1, slot2, cycleA, cycleB, steering: undefined as never, busy: null, controllers: new Set(), activeRuns: new Set(), brainstorm: [] };
    runtime.steering = new SteeringService({ repoDir, slot0, slot1, slot2, cycleA, cycleB, abortStory: () => { for (const c of runtime.controllers) c.abort(); }, waitForActive: async () => { await Promise.allSettled([...runtime.activeRuns]); } });
    stories.set(id, runtime); return runtime;
  };
  const response = (body: unknown, status = 200) => Response.json(body, { status, headers: corsHeaders });
  return Bun.serve({ port: opts.port ?? 0, hostname: opts.hostname ?? '127.0.0.1', fetch: async (req) => {
    const url = new URL(req.url); const parts = url.pathname.split('/').filter(Boolean);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
    try {
      if (url.pathname === '/api/health') return response({ ok: true });
      if (url.pathname === '/api/stories' && req.method === 'GET') return response({ stories: manager.list() });
      if (url.pathname === '/api/stories' && req.method === 'POST') {
        const body = await req.json() as { id?: string; premise?: string; pitch?: string; narrative_profile?: unknown; bibleText?: string; seedArchive?: Parameters<SessionZeroService['igniteStory']>[1]['seedArchive'] };
        const id = safeId(body.id ?? `story_${Date.now()}`); if (!id) return response({ error: 'Invalid story id.' }, 400);
        const repoDir = manager.storyDir(id); if (fs.existsSync(repoDir)) return response({ error: 'Story already exists.' }, 409);
        const profile = body.narrative_profile ? NarrativeProfileSchema.partial().parse(body.narrative_profile) : undefined;
        const seedArchive = body.seedArchive ? { ...body.seedArchive, bibleText: body.seedArchive.bibleText ?? body.bibleText } : undefined;
        const streaming = req.headers.get('accept')?.includes('text/event-stream') || url.searchParams.get('stream') === '1';
        if (streaming) {
          const encoder = new TextEncoder();
          const controller = new AbortController();
          let clientCancelled = false;
          const signal = AbortSignal.any([req.signal, controller.signal]);
          const labels: Record<string, string> = { splitting_bible: 'Prepare & split Story Bible', ingesting_canon: 'Extracting canon', refreshing_indexes: 'Refreshing archive indexes', synthesizing_intent: 'Authoring story intent', committing_genesis: 'Committing genesis' };
          const stream = new ReadableStream<Uint8Array>({ start(sink) {
            const emit = (event: string, data: unknown) => { if (!signal.aborted) sink.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); };
            const task = (async () => {
              try {
                const result = await sessionZero.igniteStory(repoDir, {
                  premise: body.premise ?? body.pitch ?? '', narrativeProfile: profile, seedArchive, signal,
                  onPhase: (phase) => emit('phase', { phase, label: labels[phase] ?? phase }),
                  onProgress: (progress) => emit('progress', progress),
                  onToken: (token) => emit('token', { token }),
                });
                loadStory(id);
                emit('ready', { storyId: id, state: stateSnapshot(repoDir), commitHash: result.commitHash });
              } catch (error) {
                if (!signal.aborted) emit('error', { message: (error as Error).message });
              } finally {
                if (clientCancelled && fs.existsSync(repoDir) && runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim() === '') fs.rmSync(repoDir, { recursive: true, force: true });
                try { sink.close(); } catch { /* the client may have cancelled the stream */ }
              }
            })();
            void task.catch(() => undefined);
          }, cancel() { clientCancelled = true; controller.abort(new DOMException('Client cancelled ignition', 'AbortError')); if (fs.existsSync(repoDir) && runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim() === '') fs.rmSync(repoDir, { recursive: true, force: true }); } });
          return new Response(stream, { headers: { ...corsHeaders, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' } });
        }
        await sessionZero.igniteStory(repoDir, { premise: body.premise ?? body.pitch ?? '', narrativeProfile: profile, seedArchive });
        loadStory(id);
        return response({ id, repoDir }, 201);
      }
      if (parts[0] !== 'api' || parts[1] !== 'stories' || !parts[2]) return response({ error: 'Not found.' }, 404);
      const id = safeId(parts[2]); if (!id) return response({ error: 'Invalid story id.' }, 400);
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
      if (rest[0] === 'turn' && req.method === 'POST') return turnSse(req, story);
      if (rest[0] === 'steering' && rest[1] === 'taste' && req.method === 'POST') { const b = await req.json() as { instruction?: string; veto?: string }; await story.steering.applyTasteVeto(story.repoDir, b.instruction ?? b.veto ?? ''); return response({ ok: true }); }
      if (rest[0] === 'steering' && rest[1] === 'defer' && req.method === 'POST') { const b = await req.json() as { debtId?: string; summary: string; earliestUnit: number; rule?: string }; await story.steering.applySoftDeferral(story.repoDir, b); return response({ ok: true }); }
      if (rest[0] === 'debts' && rest[1] && rest[2] === 'pin' && req.method === 'POST') { await story.steering.pinDebt(story.repoDir, rest[1]); return response({ ok: true }); }
      if (rest[0] === 'steering' && rest[1] === 'pivot' && req.method === 'POST') { const b = await req.json() as { targetUnitTag: string; pivotInstruction: string }; const result = await story.steering.applyHardPivot(story.repoDir, b); return response({ ok: true, result }); }
      return response({ error: 'Not found.' }, 404);
    } catch (error) { return response({ error: (error as Error).message }, 400); }
  } });
}

const corsHeaders = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
function fileResponse(file: string): Response { return fs.existsSync(file) ? new Response(readTextNormalized(file), { headers: { ...corsHeaders, 'Content-Type': 'text/markdown; charset=utf-8' } }) : Response.json({ error: 'Not found.' }, { status: 404, headers: corsHeaders }); }
function stateSnapshot(repoDir: string): unknown {
  const profileFile = path.join(repoDir, 'narrative_profile.yaml'); const taste = path.join(repoDir, 'reader_taste.md'); const compass = path.join(repoDir, 'macro_compass.md'); const showrunner = path.join(repoDir, 'desk_showrunner.md'); const stage = path.join(repoDir, 'desk_stage.md'); const events = path.join(repoDir, 'turn_events.json');
  const showrunnerExpanded = expandDesk(repoDir, 'desk_showrunner.md', 3500);
  const stageExpanded = expandDesk(repoDir, 'desk_stage.md', 800);
  return { narrative_profile: fs.existsSync(profileFile) ? YAML.parse(readTextNormalized(profileFile)) : {}, reader_taste: fs.existsSync(taste) ? readTextNormalized(taste) : '', debts: loadDebts(repoDir).debts, entitiesIndex: fs.existsSync(path.join(repoDir, 'entities/INDEX.md')) ? readTextNormalized(path.join(repoDir, 'entities/INDEX.md')) : '', timeline: fs.existsSync(path.join(repoDir, 'units/TIMELINE.md')) ? readTextNormalized(path.join(repoDir, 'units/TIMELINE.md')) : '', deskShowrunner: fs.existsSync(showrunner) ? readTextNormalized(showrunner) : '', deskStage: fs.existsSync(stage) ? readTextNormalized(stage) : '', macroCompass: fs.existsSync(compass) ? readTextNormalized(compass) : '', deskStats: { showrunnerTokens: showrunnerExpanded.totalTokens, showrunnerMax: showrunnerExpanded.maxTokens, stageTokens: stageExpanded.totalTokens, stageMax: stageExpanded.maxTokens }, units: loadUnits(repoDir).units, staged: loadUnits(repoDir, 'staged').units, latestEvents: fs.existsSync(events) ? JSON.parse(readTextNormalized(events)) : null, entities: [...loadEntities(repoDir).entities.keys()] };
}
async function turnSse(req: Request, story: StoryRuntime): Promise<Response> {
  const raw = await req.json() as Record<string, unknown>;
  const storedProfile = YAML.parse(readTextNormalized(path.join(story.repoDir, 'narrative_profile.yaml'))) as { preferred_cycle?: string };
  const explicitCycle = raw.cycle ?? (raw.narrative_profile as { preferred_cycle?: string } | undefined)?.preferred_cycle;
  const cycleAMode = raw.mode === 'advance' || raw.mode === 'coldStart' || (explicitCycle ?? storedProfile.preferred_cycle) === 'A';
  const body = cycleAMode ? raw : TurnRequestSchema.parse(raw);
  const controller = new AbortController(); story.controllers.add(controller);
  const stream = new ReadableStream<Uint8Array>({ start(sink) {
    const enc = new TextEncoder(); const emit = (event: string, data: unknown) => sink.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    const reportStatus = (message: string) => emit('status', { status: 'running', message });
    reportStatus(cycleAMode ? 'Author scripting beats…' : 'Preparing the next scene…');
    const run = async () => {
      try {
        if (cycleAMode) {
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
      } catch (error) { emit('error', { message: (error as Error).message }); }
      finally { story.controllers.delete(controller); sink.close(); }
    };
    const task = withTurnLock(story, run); story.activeRuns.add(task); void task.finally(() => story.activeRuns.delete(task));
  }, cancel() { controller.abort(); } });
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
