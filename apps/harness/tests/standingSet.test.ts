import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler, type ChatMessage } from '@story-harness/llm';
import { initStoryRepo, runGit, writeTextNormalized } from '@story-harness/repo';
import { CycleAEngine } from '../src/cycleAEngine.ts';
import { CycleBEngine } from '../src/cycleBEngine.ts';
import { createHarnessServer } from '../src/server.ts';
import { Slot1Session } from '../src/slot1Session.ts';
import { Slot0Writer, type Slot0WriterOptions } from '../src/slot0Writer.ts';
import { startMockCycleServer, type MockCycleServer } from './mockCycleServer.ts';

let mock: MockCycleServer;
let root: string;
let repo: string;
let client: LlamaClient;

const write = (rel: string, text: string) => writeTextNormalized(path.join(repo, rel), text);
const unit = (id: string, body: string) => write(`units/${id}.md`, `---\nmeaning: m\n---\n${body}\n`);
const desk = (...lines: string[]) => write('desk_stage.md', `# Desk: Stage\n${lines.join('\n')}\n`);
const entity = (name: string, fact: string) => write(`entities/${name}.md`, `---\nkind: thing\nstatus: active\n---\n## Invariants\n${fact}\n`);
const writer = (extra: Partial<Slot0WriterOptions> = {}) =>
  new Slot0Writer({ client, scheduler: new SlotScheduler(), compactionWarnTokens: 100_000, ...extra });
const sent = () => mock.requests.filter((r) => r.pathname === '/apply-template').map((r) => r.body!.messages as ChatMessage[]);
const beat = [{ beat_id: 'b1', summary: 'Rain falls.' }];
const expectAlternation = (messages: ChatMessage[]) =>
  expect(messages.map((m) => m.role)).toEqual(messages.map((_, i) => (i === 0 ? 'system' : i % 2 ? 'user' : 'assistant')));

/** Generate, "publish" and commit one unit, as the engines do. */
async function turn(slot0: Slot0Writer, n: number, prose = `Prose of unit ${n}.`) {
  const unitId = `unit_0${n}`;
  const gen = await slot0.generateUnit({ repoDir: repo, unitId, activeBeats: beat });
  unit(unitId, prose);
  expect(slot0.commitUnitToTape('story', unitId, prose, gen.turn)).toBe(true);
  return sent().at(-1)!;
}

beforeEach(() => {
  mock = startMockCycleServer();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-set-'));
  repo = path.join(root, 'story');
  initStoryRepo(repo, { profile: { preferred_cycle: 'A' } });
  client = new LlamaClient({ baseUrl: mock.baseUrl });
  entity('lamp', 'The lamp is green.');
  entity('door', 'The door is oak.');
  desk('- [[entities/lamp.md#Invariants]]', 'Stage note: keep it quiet.');
});
afterEach(() => { mock.stop(); fs.rmSync(root, { recursive: true, force: true }); });

describe('Slot 0 standing set', () => {
  test('sends the full desk once, then appends without touching the prefix', async () => {
    const slot0 = writer();
    const first = await turn(slot0, 1);
    expect(first).toHaveLength(2);
    expect(first[1]!.content).toContain('The lamp is green.');
    expect(first[1]!.content).toContain('Stage note: keep it quiet.');
    expect(first[1]!.content).not.toContain('End of the Previous Unit');
    const second = await turn(slot0, 2);
    expect(second.slice(0, 2)).toEqual(first);
    expect(second[2]).toEqual({ role: 'assistant', content: 'Prose of unit 1.' });
    expect(second[3]!.content).toStartWith('Stage Desk: no changes.\n');
    expect(second[3]!.content).not.toContain('The lamp is green.');
    const third = await turn(slot0, 3);
    expect(third.slice(0, 4)).toEqual(second);
    expectAlternation(third);
  });

  test('sends only added, updated and removed desk items', async () => {
    const slot0 = writer();
    await turn(slot0, 1);
    desk('- [[entities/lamp.md#Invariants]]', '- [[entities/door.md#Invariants]]');
    const added = (await turn(slot0, 2)).at(-1)!.content!;
    expect(added).toContain('Added to stage:\n\n### [[entities/door.md#Invariants]]\nThe door is oak.');
    expect(added).toContain('Removed from stage: (note) Stage note: keep it quiet.');
    expect(added).not.toContain('The lamp is green.');
    entity('lamp', 'The lamp is red.');
    const updated = (await turn(slot0, 3)).at(-1)!.content!;
    expect(updated).toContain('Updated on stage:\n\n### [[entities/lamp.md#Invariants]]\nThe lamp is red.');
    expect(updated).not.toContain('The door is oak.');
    desk('- [[entities/door.md#Invariants]]');
    expect((await turn(slot0, 4)).at(-1)!.content).toContain('Removed from stage: [[entities/lamp.md#Invariants]]');
  });

  test('commits the patched prose, not the raw draft', async () => {
    const slot0 = writer();
    mock.enqueueCompletion({ tokens: ['Raw draft.'] });
    await turn(slot0, 1, 'Patched prose.');
    const next = await turn(slot0, 2);
    expect(next[2]!.content).toBe('Patched prose.');
    expect(JSON.stringify(next)).not.toContain('Raw draft.');
  });

  test.each([
    ['reader taste', () => write('reader_taste.md', '- Short sentences.\n')],
    ['narrative profile', () => write('narrative_profile.yaml', 'delivery_scope: beat\n')],
  ])('strikes the set when the %s changes', async (_label, change) => {
    const slot0 = writer();
    await turn(slot0, 1);
    change();
    const next = await turn(slot0, 2);
    expect(next).toHaveLength(2);
    expect(next[1]!.content).toContain('The lamp is green.');
    expect(next[1]!.content).toContain('End of the Previous Unit (continue from here)\nProse of unit 1.');
    expect(mock.requests.some((r) => r.pathname === '/slots/0')).toBe(true);
  });

  test('strikes the set over compactionWarnTokens and bridges from the last unit', async () => {
    const slot0 = writer({ compactionWarnTokens: 900 });
    const long = `${'Filler sentence here. '.repeat(300)}\n\nThe last line of unit one.`;
    await turn(slot0, 1, long);
    const next = await turn(slot0, 2);
    expect(next).toHaveLength(2);
    expect(next[1]!.content).toContain('The last line of unit one.');
    expect(next[1]!.content).not.toContain('Filler sentence');
  });

  test('strikes the set when the tape no longer matches the committed units', async () => {
    const slot0 = writer();
    await turn(slot0, 1);
    await turn(slot0, 2);
    fs.rmSync(path.join(repo, 'units', 'unit_02.md'));
    expect(await turn(slot0, 2)).toHaveLength(2);
  });

  test('persists the tape and a pending staged turn across instances', async () => {
    const stateDir = path.join(root, 'state');
    const before = writer({ stateDir });
    await turn(before, 1);
    await before.generateUnit({ repoDir: repo, unitId: 'unit_02', activeBeats: beat });
    expect(before.getStandingSet('story')!.messages).toHaveLength(3); // a staged turn is not on the tape
    const after = writer({ stateDir });
    unit('unit_02', 'Promoted.');
    expect(after.commitUnitToTape('story', 'unit_02', 'Promoted.')).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'story.slot0.json'))).toBe(true);
    const next = await turn(writer({ stateDir }), 3);
    expect(next).toHaveLength(6);
    expect(next[4]!.content).toBe('Promoted.');
    expectAlternation(next);
  });

  test('drops a turn generated on a set that was struck afterwards', async () => {
    const slot0 = writer();
    await turn(slot0, 1);
    const gen = await slot0.generateUnit({ repoDir: repo, unitId: 'unit_02', activeBeats: beat });
    await slot0.resetStandingSet('story');
    expect(slot0.commitUnitToTape('story', 'unit_02', 'x', gen.turn)).toBe(false);
    expect(slot0.getStandingSet('story')!.messages).toEqual([]);
  });
});

describe('engine wiring', () => {
  const slot2 = {
    getPendingReconcile: () => null,
    reconcileAndCurate: async () => ({ deskDelta: '' }),
  };
  const slot1 = (consolidated = () => false) => ({
    draftArcBeats: async () => ({ queue: { ordering: 'linear', beats: beat.map((b) => ({ ...b })), canon_locks: [] } }),
    auditAndHarvest: async () => ({ verdict: { verdict: 'PATCH_REQUIRED', patches: [{ old_text: 'Raw', new_text: 'Patched', reason: 'r' }], completed_beats: [], hooks_kept: [] } }),
    consolidateAct: async () => ({ consolidated: consolidated(), tokensBefore: 0 }),
    checkpoint: () => {},
    preemptBackground: () => 0,
    evolveMacroplot: async () => {},
  });
  const draft = () => mock.enqueueCompletion({ tokens: ['Raw draft.'] });
  const tape = (slot0: Slot0Writer) => slot0.getStandingSet('story')!.messages;

  test('Cycle A commits patched live and promoted units, and strikes at an act boundary', async () => {
    const slot0 = writer();
    let actBreak = false;
    const engine = new CycleAEngine({ repoDir: repo, slot0, slot1: slot1(() => actBreak) as never, slot2: slot2 as never });
    draft();
    await engine.runLiveEdgeTurn();
    expect(tape(slot0).at(-1)!.content).toBe('Patched draft.');
    draft();
    await engine.stageNextUnit();
    expect(tape(slot0)).toHaveLength(3);
    await engine.advanceUnit();
    expect(tape(slot0)).toHaveLength(5);
    expect(tape(slot0).at(-1)!.content).toBe('Patched draft.');
    actBreak = true;
    draft();
    await engine.runLiveEdgeTurn();
    expect(tape(slot0)).toEqual([]);
  });

  test('Cycle B commits the written unit and keeps the desk to deltas', async () => {
    const slot0 = writer();
    write('macro_compass.md', '## Macro Compass\nHead north.\n');
    const engine = new CycleBEngine({ repoDir: repo, slot0, slot1: slot1() as never, slot2: slot2 as never, stateDir: path.join(root, 'state') });
    await engine.executeTurn(repo, { external_input: 'Look around.', waitForSignals: true });
    await engine.executeTurn(repo, { external_input: 'Open the door.', waitForSignals: true });
    expect(tape(slot0)).toHaveLength(5);
    const second = sent().at(-1)!.at(-1)!.content!;
    expect(second).toContain('Head north.');
    expect(second).toContain('Open the door.');
    expect(second).not.toContain('The lamp is green.');
  });

  test('a hard pivot through the server strikes the set', async () => {
    const stateDir = path.join(root, 'state');
    const slot0 = writer({ stateDir });
    await turn(slot0, 1);
    write('desk_showrunner.md', '# Desk\n');
    new Slot1Session({ client, scheduler: new SlotScheduler(), slot2Service: {} as never, repoDir: repo, stateDir }).checkpoint('unit_01');
    for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'u1'], ['tag', 'unit_01']]) runGit(repo, args);
    const before = JSON.parse(fs.readFileSync(path.join(stateDir, 'story.slot0.json'), 'utf8'));
    expect(before.messages).toHaveLength(3);
    const server = createHarnessServer({ port: 0, storiesRoot: root, stateDir, baseUrl: mock.baseUrl });
    try {
      // The rewrite after the rollback may fail against the mock; the reset happens before it.
      await fetch(new URL('/api/stories/story/steering/pivot', server.url), { method: 'POST', body: JSON.stringify({ targetUnitTag: 'unit_01', pivotInstruction: 'Turn back.' }) });
    } finally {
      server.stop(true);
    }
    const after = JSON.parse(fs.readFileSync(path.join(stateDir, 'story.slot0.json'), 'utf8'));
    expect(after.setId).not.toBe(before.setId);
    expect(after.messages).toEqual([]);
    expect(mock.requests.some((r) => r.pathname === '/slots/0')).toBe(true);
  });
});
