import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatRuntimeMeter, LlamaClient, SlotScheduler } from '@story-harness/llm';
import {
  countTokens,
  initStoryRepo,
  readTextNormalized,
  runGit,
  writeTextNormalized,
} from '@story-harness/repo';
import {
  CycleAEngine,
  formatInboundContext,
  SessionZeroService,
  Slot0Writer,
  Slot1Session,
  Slot2Service,
} from '../src/index.ts';
import { startMockCycleServer, type MockCycleServer } from './mockCycleServer.ts';

let mockServer: MockCycleServer;
const tempDirs: string[] = [];

function makeTempDir(prefix = 'story-harness-app-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setupIgnitedRepo(): string {
  const dir = makeTempDir();
  initStoryRepo(dir, {
    profile: {
      delivery_scope: 'scene',
      agency_lock: true,
      strict_engine_authority: true,
      preferred_cycle: 'A',
      style_notes: 'Taut noir rain.',
    },
  });
  fs.appendFileSync(
    path.join(dir, '.git', 'config'),
    '\n[user]\n\tname = Test Author\n\temail = test@example.com\n',
    'utf8'
  );
  writeTextNormalized(
    path.join(dir, 'author_intent.md'),
    '# Author Intent\n\nElena investigates Pier 09 for traces of her brother Leo.\n'
  );
  writeTextNormalized(
    path.join(dir, 'entities', 'elena.md'),
    `---
kind: person
status: active
aliases: [El]
---
## Invariants
- Hazel eyes; left-handed.

## Epoch: main
### Showrunner
- Carrying forged harbor seal.
### Stage
- Grey trench coat; clipped speech.
`
  );
  writeTextNormalized(
    path.join(dir, 'desk_showrunner.md'),
    '# Desk: Showrunner\n- [[entities/elena.md#Invariants]]\n- [[entities/elena.md#main/Showrunner]]\n'
  );
  writeTextNormalized(
    path.join(dir, 'desk_stage.md'),
    '# Desk: Stage\n- [[entities/elena.md#Invariants]]\n- [[entities/elena.md#main/Stage]]\n'
  );
  runGit(dir, ['add', '-A']);
  runGit(dir, ['commit', '-m', 'genesis']);
  runGit(dir, ['tag', 'unit_00']);
  return dir;
}

beforeAll(() => {
  countTokens('warmup');
  mockServer = startMockCycleServer();
});

afterEach(() => {
  mockServer.reset();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(() => {
  mockServer.stop();
});

describe('apps/harness Part A (Cycle A + Session Zero)', () => {
  test('reconciliation failure preserves Slot 0 prose and pending retry runs Slot 2 only', async () => {
    const dir = setupIgnitedRepo();
    const stateDir = makeTempDir('slot2-recovery-state-');
    const unitText = 'Rain struck Pier 09 as Elena arrived.';
    writeTextNormalized(path.join(dir, 'units', 'unit_01.md'), `---\nstrand: main\nmeaning: PENDING\n---\n${unitText}\n`);
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler, stateDir, maxSteps: 1 });
    mockServer.enqueueChat(2, { tool_calls: [{ id: 'mutate_desk', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: "echo '# changed' > desk_stage.md" }) } }], finish_reason: 'tool_calls' });
    await expect(slot2.reconcileAndCurate(dir, { unitId: 'unit_01', unitPath: 'units/unit_01.md', unitText })).rejects.toThrow();
    expect(readTextNormalized(path.join(dir, 'units', 'unit_01.md'))).toContain(unitText);
    expect(slot2.getPendingReconcile(dir)).toEqual({ unitId: 'unit_01', unitPath: 'units/unit_01.md' });
    mockServer.enqueueChat(2, { content: 'Done.' });
    await slot2.reconcileAndCurate(dir, { unitId: 'unit_01', unitPath: 'units/unit_01.md', unitText });
    expect(mockServer.requests.filter((request) => request.slotId === 2)).toHaveLength(2);
    expect(readTextNormalized(path.join(dir, 'units', 'unit_01.md'))).toContain(unitText);
    expect(slot2.getPendingReconcile(dir)).toBeUndefined();
  });

  test('Session Zero retry after synthesizing_intent failure skips completed archive ingestion', async () => {
    const dir = makeTempDir('ignite-recovery-');
    const stateDir = makeTempDir('ignite-recovery-state-');
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler, stateDir });
    let ingestionCount = 0;
    slot2.ingestArchive = async (repoDir) => {
      ingestionCount++;
      fs.mkdirSync(path.join(repoDir, 'archives', 'seed'), { recursive: true });
      writeTextNormalized(path.join(repoDir, 'archives', 'seed', 'INDEX.md'), '# Seed\n\nCanon fact.\n');
      return { archiveDir: 'archives/seed', indexPath: 'archives/seed/INDEX.md', stepsUsed: 1, erasedSlot: null };
    };
    const service = new SessionZeroService({ client, scheduler, slot2Service: slot2, stateDir });
    const input = { premise: 'A harbor story.', seedArchive: { sourceName: 'seed', type: 'md' as const } };
    await expect(service.igniteStory(dir, { ...input, onPhase: (phase) => { if (phase === 'synthesizing_intent') throw new Error('simulated interruption'); } })).rejects.toThrow('simulated interruption');
    mockServer.enqueueChat(2, { content: '# Author Intent\n\nA harbor story.' });
    mockServer.enqueueChat(2, { content: 'Bootstrap done.' });
    await service.igniteStory(dir, input);
    expect(ingestionCount).toBe(1);
  });

  test('Session Zero continue reruns incomplete ingestion without deleting existing entities and applies the per-run budget', async () => {
    const dir = makeTempDir('ignite-ingest-continue-');
    const stateDir = makeTempDir('ignite-ingest-continue-state-');
    initStoryRepo(dir);
    const partialPath = path.join(dir, 'entities', 'partial.md');
    writeTextNormalized(partialPath, '---\nkind: person\nstatus: active\n---\n## Invariants\n- Existing partial canon.\n## Epoch: main\n### Showrunner\n- Existing partial canon remains.\n### Stage\n- Alert and guarded; keeps existing boundaries while awaiting the next clue.\n');
    writeTextNormalized(path.join(dir, 'desk_stage.md'), '# Desk: Stage\n- [[entities/partial.md#Invariants]]\n- [[entities/partial.md#main/Stage]]\n');
    writeTextNormalized(path.join(dir, 'author_intent.md'), '# Author Intent\n\nA continuing story.\n');
    const runtimePath = path.join(stateDir, `${path.basename(dir)}.json`);
    writeTextNormalized(runtimePath, JSON.stringify({ ignition: { ingest_done: true, ingestCompleted: false, indexes_done: true, intent_done: true, authorIntent: '# Author Intent\n\nA continuing story.\n', bootstrap_done: true } }));
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler, stateDir });
    let observed: { resumePartial?: boolean; ingestMaxSteps?: number } | undefined;
    slot2.ingestArchive = async (repoDir, input) => {
      observed = input;
      expect(fs.existsSync(partialPath)).toBe(true);
      fs.mkdirSync(path.join(repoDir, 'archives', 'seed'), { recursive: true });
      writeTextNormalized(path.join(repoDir, 'archives', 'seed', 'INDEX.md'), '# Seed\n\nCanon retained.\n');
      return { archiveDir: 'archives/seed', indexPath: 'archives/seed/INDEX.md', stepsUsed: 7, erasedSlot: null };
    };
    const service = new SessionZeroService({ client, scheduler, slot2Service: slot2, stateDir });
    await service.igniteStory(dir, { premise: 'A continuing story.', seedArchive: { sourceName: 'seed', type: 'md' }, ingestAction: 'continue', ingestCompleted: false, ingestMaxSteps: 40, gitAuthor: { name: 'Test Author', email: 'test@example.com' } });
    expect(observed).toMatchObject({ resumePartial: true, ingestMaxSteps: 40 });
    expect(readTextNormalized(partialPath)).toContain('Existing partial canon.');
    expect(runGit(dir, ['tag', '--list']).stdout).toContain('unit_00');
  });

  test('Session Zero skip keeps partial entities, marks ingestion complete, then runs Author Intent and unit_00', async () => {
    const dir = makeTempDir('ignite-ingest-skip-');
    const stateDir = makeTempDir('ignite-ingest-skip-state-');
    initStoryRepo(dir);
    const partialPath = path.join(dir, 'entities', 'partial.md');
    writeTextNormalized(partialPath, '---\nkind: person\nstatus: active\n---\n## Invariants\n- Keep this partial canon.\n## Epoch: main\n### Showrunner\n- The story continues from partial canon.\n### Stage\n- Present, alert, and quietly resolute; will not abandon established boundaries.\n');
    writeTextNormalized(path.join(dir, 'desk_stage.md'), '# Desk: Stage\n- [[entities/partial.md#Invariants]]\n- [[entities/partial.md#main/Stage]]\n');
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler, stateDir });
    slot2.ingestArchive = async () => { throw new Error('skip must not call ingestion'); };
    const service = new SessionZeroService({ client, scheduler, slot2Service: slot2, stateDir });
    mockServer.enqueueChat(2, { content: '# Author Intent\n\nThe story proceeds from partial canon.', finish_reason: 'stop' });
    const checkpoints: Array<{ step: string; status: string; message?: string }> = [];
    let ingestionComplete = false;
    await service.igniteStory(dir, {
      premise: 'Proceed from what exists.', ingestAction: 'skip', ingestCompleted: false,
      gitAuthor: { name: 'Test Author', email: 'test@example.com' },
      onCheckpoint: (step, status, message) => checkpoints.push({ step, status, message }),
      onIngestionComplete: (completed) => { ingestionComplete = completed; },
    });
    expect(checkpoints).toContainEqual({ step: 'entities', status: 'skipped', message: 'Skipped remaining ingestion; kept existing entities.' });
    expect(ingestionComplete).toBe(true);
    expect(readTextNormalized(partialPath)).toContain('Keep this partial canon.');
    expect(readTextNormalized(path.join(dir, 'author_intent.md'))).toContain('story proceeds');
    expect(runGit(dir, ['tag', '--list']).stdout).toContain('unit_00');
    const runtime = JSON.parse(readTextNormalized(path.join(stateDir, `${path.basename(dir)}.json`))) as { ignition: Record<string, unknown> };
    expect(runtime.ignition).toMatchObject({ ingestCompleted: true, indexes_done: true, bootstrap_done: true });
    expect(readTextNormalized(path.join(dir, 'entities', 'INDEX.md'))).toContain('partial');
  });

  test('Slot 1 meters only appended user turns, strips natural act marker, and consolidates at 65% after the unit boundary', async () => {
    const dir = setupIgnitedRepo();
    const previousLimit = process.env.LLAMA_CTX_LIMIT;
    process.env.LLAMA_CTX_LIMIT = '1';
    try {
      const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
      const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
      const slot1 = new Slot1Session({ client, scheduler, slot2Service: new Slot2Service({ client, scheduler }), repoDir: dir });
      const initialMessages = slot1.getMessages();
      const systemBytes = initialMessages[0]?.content;
      let requestSystem = '';
      let userTurn = '';
      mockServer.enqueueChat(1, {
        content: '{"ordering":"linear","beats":[{"beat_id":"turn","summary":"Resolve the immediate tension","canon_locks":[]}],"canon_locks":[]}\n[[ACT_BREAK_READY]]',
        finish_reason: 'stop', cache_n: 400,
        onReceive: (body) => { const messages = body.messages as Array<{role:string;content?:string|null}>; requestSystem = messages[0]?.content ?? ''; userTurn = messages.at(-1)?.content ?? ''; },
      });
      const planned = await slot1.draftArcBeats(undefined, 'Continue the story');
      expect(planned.queue.beats).toHaveLength(1);
      expect(slot1.getMessages()[0]?.content).toBe(systemBytes);
      expect(requestSystem).toBe(systemBytes ?? '');
      expect(userTurn).toContain('[meter: ctx=');
      expect(slot1.getMessages().at(-1)?.content).not.toContain('[[ACT_BREAK_READY]]');

      mockServer.enqueueChat(1, { content: '# Author Intent\n\nA natural act turn.', finish_reason: 'stop' });
      const consolidated = await slot1.consolidateAct(dir);
      expect(consolidated.consolidated).toBe(true);
      expect(readTextNormalized(path.join(dir, 'author_intent.md'))).toContain('natural act turn');
    } finally {
      if (previousLimit === undefined) delete process.env.LLAMA_CTX_LIMIT;
      else process.env.LLAMA_CTX_LIMIT = previousLimit;
    }
  });

  test('1. inboundFormatter translates world_constraints + states fallback into plain English with zero raw keys', () => {
    const dir = makeTempDir();
    initStoryRepo(dir, {
      profile: {
        delivery_scope: 'scene',
        agency_lock: true,
        strict_engine_authority: true,
        preferred_cycle: 'A',
        style_notes: 'Spare prose with concrete sensory detail.',
      },
    });
    writeTextNormalized(
      path.join(dir, 'states', 'main.yaml'),
      `lantern_oil: low\nactive_alarm: true\n`
    );

    const fallbackOut = formatInboundContext({ repoDir: dir, strand: 'main' });
    expect(fallbackOut.plainEnglish).toContain('Lantern oil: low');
    expect(fallbackOut.plainEnglish).toContain('Active alarm: true');
    expect(fallbackOut.plainEnglish).toContain('Spare prose with concrete sensory detail.');
    expect(fallbackOut.plainEnglish).not.toContain('agency_lock');
    expect(fallbackOut.plainEnglish).not.toContain('delivery_scope');
    expect(fallbackOut.plainEnglish).not.toContain('strict_engine_authority');
    expect(fallbackOut.plainEnglish).not.toContain('lantern_oil');

    const explicitOut = formatInboundContext({
      repoDir: dir,
      world_constraints: {
        dock_gate: 'Locked from the inside',
        visibility_meters: 8,
      },
    });
    expect(explicitOut.plainEnglish).toContain('Dock gate: Locked from the inside');
    expect(explicitOut.plainEnglish).toContain('Visibility meters: 8');
    expect(explicitOut.plainEnglish).not.toContain('dock_gate');

    const jsonStringOut = formatInboundContext({
      repoDir: dir,
      world_constraints: '{"sealed_gate":"Locked from inside","signal_strength":0}',
    });
    expect(jsonStringOut.plainEnglish).toContain('Sealed gate: Locked from inside');
    expect(jsonStringOut.plainEnglish).toContain('Signal strength: 0');
    expect(jsonStringOut.plainEnglish).not.toContain('signal_strength');
  });

  test('inboundFormatter omits below when strict authority has no external constraints', () => {
    const dir = makeTempDir();
    initStoryRepo(dir, {
      profile: {
        delivery_scope: 'scene',
        agency_lock: true,
        strict_engine_authority: true,
        preferred_cycle: 'A',
      },
    });

    const formatted = formatInboundContext({ repoDir: dir, world_constraints: undefined });
    expect(formatted.profileGuidance).toContain('absolute canon');
    expect(formatted.profileGuidance).not.toContain('below');
  });

  test('Slot 1 expands Showrunner desk canon into initial and audit payloads', async () => {
    const dir = setupIgnitedRepo();
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot1 = new Slot1Session({
      client,
      scheduler,
      slot2Service: new Slot2Service({ client, scheduler }),
      repoDir: dir,
    });

    const initialContext = slot1.getMessages()[1]?.content ?? '';
    expect(initialContext).toContain('Hazel eyes; left-handed.');
    expect(initialContext).toContain('Carrying forged harbor seal.');

    mockServer.enqueueChat(2, {
      content: JSON.stringify({
        verdict: 'CLEAN',
        patches: [],
        completed_beats: [],
        hooks_kept: [],
      }),
      finish_reason: 'stop',
    });
    await slot1.auditAndHarvest('unit_01', 'Elena waited.', []);

    const auditRequest = mockServer.requests
      .filter((request) => request.slotId === 2 && request.pathname === '/v1/chat/completions')
      .at(-1);
    const auditMessages = auditRequest?.body?.messages as
      | Array<{ role: string; content?: string }>
      | undefined;
    expect(auditMessages?.[1]?.content).toContain('Hazel eyes; left-handed.');
    expect(auditMessages?.[1]?.content).toContain('Carrying forged harbor seal.');
  });

  test('Slot 0 keeps the streamed result pure text if thinking markup arrives in split chunks', async () => {
    const dir = makeTempDir();
    initStoryRepo(dir);
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot0 = new Slot0Writer({ client, scheduler });
    mockServer.enqueueCompletion({
      tokens: ['Before ', '<thi', 'nk>private thought</think>', ' After'],
    });

    const streamed: string[] = [];
    const result = await slot0.generateUnit({
      repoDir: dir,
      activeBeats: [],
      onToken: (token) => streamed.push(token),
    });
    expect(result.text).toBe('Before  After');
    expect(streamed.join('')).toBe(result.text);
    expect(result.text).not.toMatch(/<\/?think>|private thought/i);
  }, 15000);

  test('Slot 2 snapshot includes expanded desk context and consultation briefs stay within 150 words', async () => {
    const dir = setupIgnitedRepo();
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler });

    const snapshot = slot2.buildFreshSnapshot(dir);
    expect(snapshot).toContain('Grey trench coat; clipped speech.');
    expect(snapshot).toMatch(/entities\/elena\.md#main\/Stage\]\]: \d+ tok/);

    mockServer.enqueueChat(2, {
      content: Array.from({ length: 180 }, (_, i) => `word${i}`).join(' '),
      finish_reason: 'stop',
    });
    const result = await slot2.consultAssistant(dir, {
      request: 'Summarize the established stage details.',
      need: 'Prepare the next scene.',
    });
    expect(result.brief.split(/\s+/)).toHaveLength(150);
  }, 15000);

  test('2. Session Zero igniteStory bootstraps repo, author_intent.md, entities, desks, and genesis tag unit_00', async () => {
    const dir = makeTempDir();
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2Service = new Slot2Service({ client, scheduler });
    const sessionZero = new SessionZeroService({ client, scheduler, slot2Service });

    // Interactive brainstorm turn
    let brainstormSystemPrompt = '';
    mockServer.enqueueChat(1, {
      content: 'Consider starting right as the harbor sirens begin.',
      finish_reason: 'stop',
      onReceive: (body) => {
        const messages = body.messages as Array<{ role: string; content?: string }>;
        brainstormSystemPrompt = String(messages[0]?.content ?? '');
      },
    });
    const brainstorm = await sessionZero.brainstormTurn(dir, 'I want a rainy harbor mystery.');
    expect(brainstorm.reply).toContain('harbor sirens');
    const layoutExamples = readTextNormalized(path.join(import.meta.dir, '../prompts/layout_examples.md')).trim();
    expect(brainstormSystemPrompt.split(layoutExamples)).toHaveLength(2);

    // igniteStory: Slot 2 writes author_intent.md and bootstraps entity + desk pointers
    mockServer.enqueueChat(2, {
      content: '# Author Intent\n\nElena hunts for the truth behind the Pier 09 arson.',
      finish_reason: 'stop',
    });
    mockServer.enqueueChat(2, {
      tool_calls: [
        {
          id: 's2_1',
          type: 'function',
          function: {
            name: 'bash',
            arguments: JSON.stringify({
              command: `cat << 'EOF' > entities/elena.md
---
kind: person
status: active
---
## Invariants
- Hazel eyes.
## Epoch: main
### Showrunner
- Searching Pier 09.
### Stage
- Grey trench coat.
EOF
printf "# Desk: Stage\\n- [[entities/elena.md#Invariants]]\\n- [[entities/elena.md#main/Stage]]\\n" > desk_stage.md
printf "# Desk: Showrunner\\n- [[entities/elena.md#main/Showrunner]]\\n" > desk_showrunner.md`,
            }),
          },
        },
      ],
      finish_reason: 'tool_calls',
    });
    mockServer.enqueueChat(2, {
      content: 'Starter entity elena and both desks initialized.',
      finish_reason: 'stop',
    });

    const res = await sessionZero.igniteStory(dir, {
      premise: 'A dockside courier investigates a harbor arson.',
      narrativeProfile: { preferred_cycle: 'A', agency_lock: true },
      gitAuthor: { name: 'Test Author', email: 'test@example.com' },
    });

    expect(res.tag).toBe('unit_00');
    expect(readTextNormalized(path.join(dir, 'author_intent.md'))).toContain('Pier 09 arson');
    expect(fs.existsSync(path.join(dir, 'entities', 'elena.md'))).toBe(true);
    expect(runGit(dir, ['tag', '--list']).stdout).toContain('unit_00');
  }, 15000);

  test('3. Cycle A Cold Start (unit_01 Live-Edge) with Slot 1 consult_assistant, audit pruning, and Slot 2 commit + DeskDelta', async () => {
    const dir = setupIgnitedRepo();
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler });
    const slot1 = new Slot1Session({ client, scheduler, slot2Service: slot2, repoDir: dir });
    const slot0 = new Slot0Writer({ client, scheduler });
    const engine = new CycleAEngine({ repoDir: dir, slot0, slot1, slot2 });

    // Slot 1 step 1: calls consult_assistant
    mockServer.enqueueChat(1, {
      tool_calls: [
        {
          id: 'ca_1',
          type: 'function',
          function: {
            name: 'consult_assistant',
            arguments: JSON.stringify({
              request: 'What is Elena carrying in main epoch?',
              need: 'Anchor beat_01 canon lock',
              verbatim: true,
            }),
          },
        },
      ],
      finish_reason: 'tool_calls',
    });

    // Slot 2 answers consult_assistant (1 step, read-only)
    mockServer.enqueueChat(2, {
      content: 'Elena carries a forged harbor seal in main/Showrunner.',
      finish_reason: 'stop',
    });

    // Slot 1 step 2: emits BeatQueue JSON
    mockServer.enqueueChat(1, {
      content: JSON.stringify({
        beat_queue: {
          ordering: 'linear',
          beats: [
            { id: 'beat_01', summary: 'Elena inspects Pier 09 in the rain.' },
            { id: 'beat_02', summary: 'Elena spots a lantern inside the locked barge.' },
          ],
          canon_locks: ['Elena has hazel eyes and carries the forged harbor seal.'],
        },
      }),
      finish_reason: 'stop',
    });

    // Slot 0 streams unit_01 live
    mockServer.enqueueCompletion({
      tokens: ['Elena ', 'paused ', 'at the edge of Pier 09.'],
      cache_n: 300,
    });

    // Stateless 1-pass audit runs on Slot 2 so the persistent Slot 1 cache stays hot.
    mockServer.enqueueChat(2, {
      content: JSON.stringify({
        verdict: 'CLEAN',
        patches: [],
        completed_beats: ['beat_01'],
        hooks_kept: ['A distant bell rang inside the quarantine barge.'],
      }),
      finish_reason: 'stop',
    });

    // Slot 2 reconciles unit_01 + updates desk_showrunner.md (without git commit)
    mockServer.enqueueChat(2, {
      tool_calls: [
        {
          id: 's2_rec1',
          type: 'function',
          function: {
            name: 'bash',
            arguments: JSON.stringify({
              command:
                'printf "\\n- [[units/unit_01.md:1-5]] | sticky: barge bell\\n" >> desk_showrunner.md',
            }),
          },
        },
      ],
      finish_reason: 'tool_calls',
    });
    mockServer.enqueueChat(2, {
      content: 'Reconciled unit_01 and added barge bell sticky pointer.',
      finish_reason: 'stop',
    });

    const streamed: string[] = [];
    const result = await engine.runLiveEdgeTurn({
      worldConstraints: { rain: 'Heavy downpour' },
      onToken: (tok) => streamed.push(tok),
    });

    expect(result.mode).toBe('live_edge');
    expect(result.unitId).toBe('unit_01');
    expect(streamed.join('')).toBe('Elena paused at the edge of Pier 09.');
    expect(result.commitResult?.tag).toBe('unit_01');
    expect(result.commitResult?.deskDelta).toContain('[[units/unit_01.md:1-5]]');
    expect(
      mockServer.requests.some(
        (request) =>
          request.body?.id_slot === 2 &&
          (request.body.chat_template_kwargs as Record<string, unknown> | undefined)?.enable_thinking === false
      )
    ).toBe(true);
    expect(runGit(dir, ['tag', '--list']).stdout).toContain('unit_01');

    // Verify Slot 1 messages[] did NOT retain raw audit prompt or patch boilerplate
    const serializedMessages = slot1.getMessages().map((m) => m.content ?? '').join('\n');
    expect(slot1.getPendingNotes().join('\n')).toContain('[Unit unit_01 Approved | Delivered beats: beat_01');
    expect(serializedMessages).not.toContain('Perform a single-pass mechanical and continuity audit');

    // beat_01 was consumed, beat_02 remains active
    expect(engine.getActiveBeatQueue()?.beats.map((b) => b.beat_id)).toEqual(['beat_02']);

    const templateRequest = mockServer.requests.find((r) => r.pathname === '/apply-template');
    const templateMessages = templateRequest?.body?.messages as
      | Array<{ role: string; content: string }>
      | undefined;
    expect(templateMessages?.[0]?.content).toContain('Taut noir rain.');
    expect(templateMessages?.[0]?.content).not.toContain('Heavy downpour');
    expect(templateMessages?.at(-1)?.content).toContain('Heavy downpour');
  }, 15000);

  test('4. Cycle A Steady-State (Mode B max_lead=1): surgical audit patch + advanceUnit + Wait Barrier before unit_03', async () => {
    const dir = setupIgnitedRepo();
    // Pre-commit unit_01 so we are in steady state
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
meaning: Elena arrives at Pier 09.
---
Elena stepped onto Pier 09.
`
    );
    runGit(dir, ['add', '-A']);
    runGit(dir, ['commit', '-m', 'unit_01']);
    runGit(dir, ['tag', 'unit_01']);

    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler });
    const slot1 = new Slot1Session({ client, scheduler, slot2Service: slot2, repoDir: dir });
    const slot0 = new Slot0Writer({ client, scheduler });
    const engine = new CycleAEngine({ repoDir: dir, slot0, slot1, slot2 });

    const eventOrder: string[] = [];

    // Draft beats for unit_02 & unit_03
    mockServer.enqueueChat(1, {
      content: JSON.stringify({
        ordering: 'linear',
        beats: [
          { beat_id: 'beat_02', summary: 'Elena boards the cargo barge.' },
          { beat_id: 'beat_03', summary: 'Elena finds Leo’s watch.' },
        ],
        canon_locks: ['Elena has hazel eyes.'],
      }),
      finish_reason: 'stop',
    });

    // Slot 0 writes staged/unit_02.md with a deliberate mechanical slip ("blue eyes")
    mockServer.enqueueCompletion({
      tokens: ['Elena squinted her blue eyes into the hold.'],
      cache_n: 200,
    });

    // Slot 2 audit detects invariant slip and emits surgical PATCH_REQUIRED
    mockServer.enqueueChat(2, {
      content: JSON.stringify({
        verdict: 'PATCH_REQUIRED',
        patches: [
          {
            old_text: 'blue eyes',
            new_text: 'hazel eyes',
            reason: 'Matches Elena Invariants',
          },
        ],
        completed_beats: ['beat_02'],
        hooks_kept: ['Rusty hatch was pried open recently.'],
      }),
      finish_reason: 'stop',
    });

    const staged2 = await engine.stageNextUnit();
    expect(staged2.unitId).toBe('unit_02');
    expect(readTextNormalized(path.join(dir, staged2.stagedPath))).toContain('meaning: PENDING');
    expect(staged2.text).toBe('Elena squinted her hazel eyes into the hold.');
    expect(readTextNormalized(path.join(dir, 'staged', 'unit_02.md'))).toContain('hazel eyes');

    // max_lead = 1: calling stageNextUnit again returns the same staged unit without calling Slot 0
    const stagedAgain = await engine.stageNextUnit();
    expect(stagedAgain.unitId).toBe('unit_02');

    // Now test advanceUnit() promoting unit_02, running Slot 2 commit (delayed 80ms) behind Wait Barrier,
    // and auto-staging unit_03 ONLY AFTER Slot 2 commit finishes!
    mockServer.enqueueChat(2, {
      delayMs: 80,
      onReceive: () => eventOrder.push('slot2_unit02_start'),
      tool_calls: [
        {
          id: 's2_u2',
          type: 'function',
          function: {
            name: 'str_replace',
            arguments: JSON.stringify({
              path: 'desk_stage.md',
              old_string: '- [[entities/elena.md#main/Stage]]',
              new_string: '- [[entities/elena.md#main/Stage]] | sticky: inside cargo hold',
            }),
          },
        },
      ],
      finish_reason: 'tool_calls',
    });
    mockServer.enqueueChat(2, {
      content: 'Updated desk_stage.md for cargo hold.',
      finish_reason: 'stop',
      onReceive: () => eventOrder.push('slot2_unit02_done'),
    });

    // Slot 0 for unit_03 (triggered by autoStageNext) MUST wait until slot2_unit02_done + commitUnit finishes
    mockServer.enqueueCompletion({
      tokens: ['A brass watch ticked inside the crate.'],
      cache_n: 340,
      onReceive: (body) => {
        eventOrder.push('slot0_unit03_start');
        // Verify Slot 0 sees the UPDATED desk_stage.md sticky note from Slot 2!
        const promptStr = String(body.prompt ?? '');
        expect(promptStr).toContain('sticky: inside cargo hold');
      },
    });
    mockServer.enqueueChat(2, {
      content: JSON.stringify({
        verdict: 'CLEAN',
        patches: [],
        completed_beats: ['beat_03'],
        hooks_kept: [],
      }),
      finish_reason: 'stop',
    });

    const adv = await engine.advanceUnit({
      awaitCommit: false,
      autoStageNext: true,
    });

    expect(adv.mode).toBe('staged_promoted');
    expect(adv.promotedTo).toBe('units/unit_02.md');
    expect(fs.existsSync(path.join(dir, 'staged', 'unit_02.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'units', 'unit_02.md'))).toBe(true);

    const commitRes = await adv.commitPromise;
    expect(commitRes.tag).toBe('unit_02');
    const staged3 = await adv.nextStagePromise!;
    expect(staged3.unitId).toBe('unit_03');

    // Verify strict Wait Barrier ordering: Slot 2 finishes BEFORE Slot 0 starts unit_03
    expect(eventOrder.indexOf('slot2_unit02_done')).toBeGreaterThan(-1);
    expect(eventOrder.indexOf('slot0_unit03_start')).toBeGreaterThan(
      eventOrder.indexOf('slot2_unit02_done')
    );
  }, 15000);

  test('Cycle A clears pending desk delta before runtime persistence', async () => {
    const dir = setupIgnitedRepo();
    const stateDir = makeTempDir('cycle-a-clear-state-');
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler, stateDir });
    const slot1 = new Slot1Session({ client, scheduler, slot2Service: slot2, repoDir: dir });
    const slot0 = new Slot0Writer({ client, scheduler });
    const engine = new CycleAEngine({ repoDir: dir, slot0, slot1, slot2, stateDir });
    const runtime = engine as unknown as {
      pendingDeskDelta?: string;
      persistRuntime(): void;
    };
    runtime.pendingDeskDelta = 'old desk delta';
    const persistedPending: Array<string | undefined> = [];
    runtime.persistRuntime = () => persistedPending.push(runtime.pendingDeskDelta);

    Object.assign(slot1, {
      draftArcBeats: async () => ({
        queue: {
          ordering: 'linear',
          beats: [{ beat_id: 'beat_01', summary: 'A first beat.' }],
          canon_locks: [],
        },
        consultCount: 0,
      }),
      auditAndHarvest: async () => ({
        verdict: {
          verdict: 'CLEAN',
          patches: [],
          completed_beats: [],
          hooks_kept: [],
        },
      }),
      consolidateAct: async () => ({ consolidated: false, tokensBefore: 0 }),
      checkpoint: () => {},
    });
    Object.assign(slot0, {
      generateUnit: async () => ({ text: 'Elena waited.', prompt: '' }),
    });
    Object.assign(slot2, {
      reconcileAndCurate: async () => ({
        unitId: 'unit_01',
        commitHash: 'test',
        tag: 'unit_01',
        deskDelta: 'new desk delta',
        stepsUsed: 0,
        cacheHits: 0,
      }),
    });

    await engine.runLiveEdgeTurn();
    expect(persistedPending[0]).toBeUndefined();
  });

  test('Cycle A persists runtime state after stage and advance mutations', async () => {
    const dir = setupIgnitedRepo();
    const stateDir = makeTempDir('cycle-a-persist-state-');
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler, stateDir });
    const slot1 = new Slot1Session({ client, scheduler, slot2Service: slot2, repoDir: dir });
    const slot0 = new Slot0Writer({ client, scheduler });
    const engine = new CycleAEngine({ repoDir: dir, slot0, slot1, slot2, stateDir });

    Object.assign(slot1, {
      draftArcBeats: async () => ({
        queue: {
          ordering: 'linear',
          beats: [
            { beat_id: 'beat_01', summary: 'A first beat.' },
            { beat_id: 'beat_02', summary: 'A second beat.' },
          ],
          canon_locks: [],
        },
        consultCount: 0,
      }),
      auditAndHarvest: async () => ({
        verdict: {
          verdict: 'CLEAN',
          patches: [],
          completed_beats: ['beat_01'],
          hooks_kept: [],
        },
      }),
      consolidateAct: async () => ({ consolidated: false, tokensBefore: 0 }),
      checkpoint: () => {},
    });
    Object.assign(slot0, {
      generateUnit: async () => ({ text: 'Elena waited.', prompt: '' }),
    });
    Object.assign(slot2, {
      reconcileAndCurate: async () => ({
        unitId: 'unit_01',
        commitHash: 'test',
        tag: 'unit_01',
        deskDelta: 'persisted desk delta',
        stepsUsed: 0,
        cacheHits: 0,
      }),
    });

    await engine.stageNextUnit();
    const runtimePath = path.join(stateDir, `${path.basename(dir)}.json`);
    const stagedState = JSON.parse(readTextNormalized(runtimePath)) as {
      cycleA: { activeBeatQueue: { beats: Array<{ beat_id: string }> }; pendingDeskDelta?: string };
    };
    expect(stagedState.cycleA.activeBeatQueue.beats.map((beat) => beat.beat_id)).toEqual([
      'beat_01',
      'beat_02',
    ]);
    expect(stagedState.cycleA.pendingDeskDelta).toBeUndefined();

    await engine.advanceUnit();
    const advancedState = JSON.parse(readTextNormalized(runtimePath)) as {
      cycleA: { activeBeatQueue: { beats: Array<{ beat_id: string }> }; pendingDeskDelta?: string };
    };
    expect(advancedState.cycleA.activeBeatQueue.beats.map((beat) => beat.beat_id)).toEqual([
      'beat_02',
    ]);
    expect(advancedState.cycleA.pendingDeskDelta).toBe('persisted desk delta');
  });

  test('5. Act consolidation triggers on low threshold, updates author_intent.md, resets messages[], and erases slot 1', async () => {
    const dir = setupIgnitedRepo();
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
meaning: Unit one.
---
First unit prose.
`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_02.md'),
      `---
strand: main
relation: after unit_01
meaning: Unit two.
---
Second unit prose.
`
    );

    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2 = new Slot2Service({ client, scheduler });
    const slot1 = new Slot1Session({
      client,
      scheduler,
      slot2Service: slot2,
      repoDir: dir,
      actConsolidateThreshold: 50, // low threshold for testing
    });

    mockServer.enqueueChat(1, {
      content: '# Author Intent\n\nConsolidated Act I: Elena now holds the watch key.',
      finish_reason: 'stop',
    });

    const res = await slot1.consolidateAct(dir);
    expect(res.consolidated).toBe(true);
    expect(readTextNormalized(path.join(dir, 'author_intent.md'))).toContain('Consolidated Act I');

    // Reset messages keep author_intent + last 2 units
    const msgsText = slot1.getMessages().map((m) => m.content ?? '').join('\n');
    expect(msgsText).toContain('Consolidated Act I');
    expect(msgsText).toContain('First unit prose.');
    expect(msgsText).toContain('Second unit prose.');
    expect(slot1.getMessages()).toHaveLength(3);

    const eraseReq = mockServer.requests.find((r) => r.pathname === '/slots/1');
    expect(eraseReq).toBeDefined();
  }, 15000);
});
