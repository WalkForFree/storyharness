import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, parseUnitMarkdown, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { CycleAEngine } from '../src/cycleAEngine.ts';
import { createHarnessServer, readStoryRecoveryState } from '../src/server.ts';
import { Slot0Writer } from '../src/slot0Writer.ts';
import { createBeatQueueSchema, Slot1Session } from '../src/slot1Session.ts';
import { startMockCycleServer } from './mockCycleServer.ts';

const tmpDirs: string[] = [];
const servers: Array<ReturnType<typeof createHarnessServer>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (servers.length) servers.pop()?.stop(true);
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('Cycle A async reconcile, dynamic beat queue, and chapter_title', () => {
  test('Cycle A runLiveEdgeTurn emits unit_ready before background reconcile finishes and awaits slot2Barrier on Turn N+1 / consolidateAct / steering', async () => {
    const root = makeTempDir('story-harness-cyclea-async-');
    const repoDir = path.join(root, 'story');
    const stateDir = path.join(root, 'state');
    initStoryRepo(repoDir, {
      profile: {
        delivery_scope: 'Long-form narrative',
        preferred_cycle: 'A',
        agency_lock: false,
        strict_engine_authority: false,
        beat_queue_max: 4,
        chapter_markers: true,
      },
    });

    const events: string[] = [];
    let releaseReconcile!: () => void;
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    let reconcileCount = 0;

    const slot0 = {
      generateUnit: async (input: { activeBeats: Array<{ chapter_title?: string }> }) => {
        events.push(`slot0_generate:${input.activeBeats[0]?.chapter_title ?? 'none'}`);
        return {
          text: 'The harbor bell tolled once.',
          prompt: '',
          turn: {
            storyId: 'story',
            setId: 'set1',
            signature: 'sig',
            systemMessage: 'sys',
            userMessage: 'user',
            deskSnapshot: [],
          },
        };
      },
      commitUnitToTape: () => {
        events.push('slot0_commit_tape');
        return true;
      },
      resetStandingSet: async () => {
        events.push('slot0_reset');
      },
    } as unknown as Slot0Writer;

    let actBreak = false;
    const slot1 = {
      draftArcBeats: async () => ({
        queue: {
          ordering: 'linear' as const,
          canon_locks: [],
          beats: [
            { beat_id: 'b1', chapter_title: 'One — Night Watch', summary: 'Hear the bell.' },
            { beat_id: 'b2', summary: 'Check the dock.' },
          ],
        },
        consultCount: 0,
      }),
      auditAndHarvest: async () => ({
        verdict: { verdict: 'CLEAN' as const, patches: [], completed_beats: ['b1'], hooks_kept: [] },
      }),
      shouldConsolidateAct: () => actBreak,
      consolidateAct: async () => {
        events.push('consolidate_act');
        return { consolidated: actBreak, tokensBefore: 0 };
      },
      checkpoint: (id: string) => {
        events.push(`checkpoint:${id}`);
      },
    } as unknown as Slot1Session;

    const slot2 = {
      getPendingReconcile: () => undefined,
      reconcileAndCurate: async (_repo: string, opts: { unitId: string }) => {
        reconcileCount++;
        events.push(`reconcile_start:${opts.unitId}`);
        if (reconcileCount === 1) await reconcileGate;
        events.push(`reconcile_done:${opts.unitId}`);
        return { tag: opts.unitId, deskDelta: `delta:${opts.unitId}`, changedFiles: [], warnings: [] };
      },
    };

    const engine = new CycleAEngine({
      repoDir,
      slot0,
      slot1,
      slot2: slot2 as never,
      stateDir,
    });

    const signalCallbacks: string[] = [];
    const turn1 = await engine.runLiveEdgeTurn({
      waitForSignals: false,
      onSignals: (res) => signalCallbacks.push(res.tag),
    });

    // unit_ready returns immediately before background reconcile resolves
    expect(turn1.unitId).toBe('unit_01');
    expect(turn1.committed).toBe(false);
    expect(turn1.chapterTitle).toBe('One — Night Watch');
    expect(events).toContain('slot0_generate:One — Night Watch');
    expect(events).toContain('slot0_commit_tape');
    expect(events).not.toContain('reconcile_done:unit_01');

    // Persisted chapter_title in YAML frontmatter
    const u1 = parseUnitMarkdown('unit_01.md', readTextNormalized(path.join(repoDir, 'units', 'unit_01.md')));
    expect(u1.frontmatter.chapter_title).toBe('One — Night Watch');

    // Recovery state reports pendingReconcileUnit while background reconcile is in flight
    expect(readStoryRecoveryState('story', repoDir, stateDir, 'split_slots')).toMatchObject({
      hasPendingReconcile: true,
      pendingReason: 'unit_01',
    });

    // Kick off Turn 2 while Turn 1 reconcile is still blocked
    const turn2Promise = engine.runLiveEdgeTurn({
      waitForSignals: false,
      onSignals: (res) => signalCallbacks.push(res.tag),
    });
    await Bun.sleep(20);
    expect(events.filter((e) => e.startsWith('slot0_generate:'))).toHaveLength(1);

    // Release Turn 1 reconcile -> Turn 1 finishes, then Turn 2 proceeds
    releaseReconcile();
    const turn2 = await turn2Promise;
    await turn2.signalsPromise;

    expect(turn2.unitId).toBe('unit_02');
    expect(events.indexOf('reconcile_done:unit_01')).toBeLessThan(
      events.indexOf('slot0_generate:none')
    );
    expect(signalCallbacks).toEqual(['unit_01', 'unit_02']);
    expect(engine.getPendingReconcileUnit()).toBeUndefined();
    expect(readStoryRecoveryState('story', repoDir, stateDir, 'split_slots').hasPendingReconcile).toBe(false);

    // Verify pendingDeskDelta alone does NOT set hasPendingReconcile: true
    const runtimeJson = JSON.parse(readTextNormalized(path.join(stateDir, 'story.json'))) as {
      cycleA?: { pendingDeskDelta?: string; pendingReconcileUnit?: string };
    };
    expect(runtimeJson.cycleA?.pendingDeskDelta).toBe('delta:unit_02');
    expect(runtimeJson.cycleA?.pendingReconcileUnit).toBeUndefined();

    // Act break awaits reconcile before consolidateAct()
    actBreak = true;
    const turn3 = await engine.runLiveEdgeTurn({ waitForSignals: false });
    expect(turn3.committed).toBe(true);
    expect(events.indexOf('reconcile_done:unit_03')).toBeLessThan(
      events.indexOf('consolidate_act')
    );
    expect(events).toContain('slot0_reset');
  });

  test('Slot1Session dynamically obeys updated beat_queue_max and chapter_markers without recreation', async () => {
    const root = makeTempDir('story-harness-slot1-dynamic-');
    const repoDir = path.join(root, 'story');
    initStoryRepo(repoDir, {
      profile: {
        delivery_scope: 'Interactive',
        preferred_cycle: 'A',
        agency_lock: false,
        strict_engine_authority: false,
        beat_queue_max: 2,
        chapter_markers: false,
      },
    });

    const mockServer = startMockCycleServer();
    try {
      const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
      const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
      const session = new Slot1Session({
        client,
        scheduler,
        slot2Service: { consultAssistant: async () => ({ brief: '', consultId: 'c1' }) } as never,
        repoDir,
        ctxLimit: 8192,
      });

      // Draft #1: beat_queue_max = 2, chapter_markers = false
      mockServer.enqueueChat(1, {
        content: JSON.stringify({
          ordering: 'linear',
          canon_locks: [],
          beats: [
            { beat_id: 'b1', summary: 'Beat 1' },
            { beat_id: 'b2', summary: 'Beat 2' },
          ],
        }),
        finish_reason: 'stop',
      });
      const first = await session.draftArcBeats();
      expect(first.queue.beats).toHaveLength(2);
      const firstPrompt = JSON.stringify(mockServer.requests.at(-1)?.body?.messages ?? []);
      expect(firstPrompt).toContain('1 to 2 unit Beat Queue');
      expect(firstPrompt).toContain('Omit `chapter_title`');

      // Update narrative_profile.yaml live without recreating Slot1Session
      writeTextNormalized(
        path.join(repoDir, 'narrative_profile.yaml'),
        YAML.stringify({
          delivery_scope: 'Long-form narrative',
          preferred_cycle: 'A',
          agency_lock: false,
          strict_engine_authority: false,
          beat_queue_max: 6,
          chapter_markers: true,
        })
      );

      // Draft #2: beat_queue_max = 6, chapter_markers = true
      mockServer.enqueueChat(1, {
        content: JSON.stringify({
          ordering: 'linear',
          canon_locks: [],
          beats: [
            { beat_id: 'b1', chapter_title: 'Chapter One', summary: 'Beat 1' },
            { beat_id: 'b2', summary: 'Beat 2' },
            { beat_id: 'b3', summary: 'Beat 3' },
            { beat_id: 'b4', summary: 'Beat 4' },
            { beat_id: 'b5', summary: 'Beat 5' },
          ],
        }),
        finish_reason: 'stop',
      });
      const second = await session.draftArcBeats();
      expect(second.queue.beats).toHaveLength(5);
      expect(second.queue.beats[0]?.chapter_title).toBe('Chapter One');
      const secondPrompt = JSON.stringify(mockServer.requests.at(-1)?.body?.messages ?? []);
      expect(secondPrompt).toContain('1 to 6 unit Beat Queue');
      expect(secondPrompt).toContain('Chapter markers are enabled');

      // createBeatQueueSchema enforces cap
      expect(() =>
        createBeatQueueSchema(2).parse({
          ordering: 'linear',
          beats: [
            { beat_id: 'b1', summary: '1' },
            { beat_id: 'b2', summary: '2' },
            { beat_id: 'b3', summary: '3' },
          ],
        })
      ).toThrow();
    } finally {
      mockServer.stop();
    }
  });

  test('GET /api/stories/:id/state exposes unitMeta with chapter_title cleanly', async () => {
    const root = makeTempDir('story-harness-unitmeta-');
    const storiesRoot = path.join(root, 'stories');
    const stateDir = path.join(root, 'state');
    const repoDir = path.join(storiesRoot, 'chapters');
    initStoryRepo(repoDir, {
      profile: {
        delivery_scope: 'Long-form narrative',
        preferred_cycle: 'A',
        agency_lock: false,
        strict_engine_authority: false,
        beat_queue_max: 6,
        chapter_markers: true,
      },
    });
    writeTextNormalized(
      path.join(repoDir, 'units', 'unit_01.md'),
      '---\nstrand: main\nchapter_title: One — The Departure\nmeaning: Opening.\n---\nRain on glass.\n'
    );
    writeTextNormalized(
      path.join(repoDir, 'units', 'unit_02.md'),
      '---\nstrand: main\nrelation: after unit_01\nmeaning: Continuing.\n---\nFootsteps below.\n'
    );

    const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot, stateDir });
    servers.push(server);
    const state = (await fetch(new URL('/api/stories/chapters/state', server.url)).then((r) =>
      r.json()
    )) as { unitMeta?: Record<string, { chapter_title?: string }>; units: unknown[] };

    expect(Array.isArray(state.units)).toBe(true);
    expect(state.unitMeta).toEqual({
      unit_01: { chapter_title: 'One — The Departure' },
    });
  });

  test('Slot1Session.recordTimings excludes predicted_n so discarded <thought> tokens do not trigger consolidation', async () => {
    const root = makeTempDir('story-harness-slot1-timings-');
    const repoDir = path.join(root, 'story');
    initStoryRepo(repoDir, {
      profile: {
        delivery_scope: 'Long-form narrative',
        preferred_cycle: 'A',
        agency_lock: false,
        strict_engine_authority: false,
      },
    });
    const mockServer = startMockCycleServer();
    try {
      const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
      const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
      const session = new Slot1Session({
        client,
        scheduler,
        slot2Service: { consultAssistant: async () => ({ brief: '', consultId: 'c1' }) } as never,
        repoDir,
        ctxLimit: 4000,
        actConsolidateThreshold: 3000,
      });

      mockServer.enqueueChat(1, {
        content: JSON.stringify({
          ordering: 'linear',
          canon_locks: [],
          beats: [{ beat_id: 'b1', summary: 'Short beat.' }],
        }),
        finish_reason: 'stop',
        prompt_n: 400,
        cache_n: 100,
        predicted_n: 5000,
      });

      await session.draftArcBeats();
      expect(session.estimateMessageTokens()).toBeLessThan(3000);
      expect(session.shouldConsolidateAct()).toBe(false);
    } finally {
      mockServer.stop();
    }
  });

  test('CRUD /api/narrative-presets persists custom presets, protects built-ins, and hides file from /api/profiles', async () => {
    const root = makeTempDir('story-harness-custom-presets-');
    const storiesRoot = path.join(root, 'stories');
    const stateDir = path.join(root, 'state');
    const profilesDir = path.join(root, 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot, stateDir, profilesDir });
    servers.push(server);

    const initial = (await fetch(new URL('/api/narrative-presets', server.url)).then((r) => r.json())) as {
      presets: Array<{ id: string; builtIn: boolean }>;
    };
    expect(initial.presets).toHaveLength(4);
    expect(initial.presets.every((p) => p.builtIn)).toBe(true);

    const createRes = await fetch(new URL('/api/narrative-presets', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Noir Mystery',
        description: 'Slow burn clues with chapter headings.',
        profile: {
          delivery_scope: 'Slow-burn noir scenes',
          preferred_cycle: 'A',
          beat_queue_max: 4,
          chapter_markers: true,
          agency_lock: false,
          strict_engine_authority: false,
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      preset: { id: string; label: string; builtIn: boolean };
      presets: Array<{ id: string; builtIn: boolean }>;
    };
    expect(created.preset.id).toBe('noir_mystery');
    expect(created.preset.builtIn).toBe(false);
    expect(created.presets).toHaveLength(5);
    expect(fs.existsSync(path.join(profilesDir, 'narrative_presets.yaml'))).toBe(true);

    // Must not appear as a model profile in /api/profiles
    const modelProfiles = (await fetch(new URL('/api/profiles', server.url)).then((r) => r.json())) as {
      profiles: Array<{ file: string }>;
    };
    expect(modelProfiles.profiles.some((p) => p.file === 'narrative_presets.yaml')).toBe(false);

    // Built-in overwrite and delete are rejected
    const overwriteRes = await fetch(new URL('/api/narrative-presets', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'long_form_novel',
        label: 'Hijack',
        profile: {
          delivery_scope: 'x',
          preferred_cycle: 'A',
          agency_lock: false,
          strict_engine_authority: false,
        },
      }),
    });
    expect(overwriteRes.status).toBe(409);
    const delBuiltIn = await fetch(new URL('/api/narrative-presets/long_form_novel', server.url), {
      method: 'DELETE',
    });
    expect(delBuiltIn.status).toBe(409);

    // Deleting custom preset succeeds and 404s when repeated
    const delRes = await fetch(new URL('/api/narrative-presets/noir_mystery', server.url), {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { ok: boolean; presets: unknown[] };
    expect(delBody.ok).toBe(true);
    expect(delBody.presets).toHaveLength(4);
    const delAgain = await fetch(new URL('/api/narrative-presets/noir_mystery', server.url), {
      method: 'DELETE',
    });
    expect(delAgain.status).toBe(404);
  });
});
