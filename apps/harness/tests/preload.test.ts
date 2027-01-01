import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { countTokens, initStoryRepo, lintRepo, loadDebts, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { Slot2AgentRunner } from '@story-harness/llm';
import { CycleAEngine, SessionZeroService, Slot0Writer, Slot1Session, Slot2Service } from '../src/index.ts';
import { createPreload, derivePreloadBudget, fetchSlotCtx } from '../src/preloadBudget.ts';
import { routeAll, startMockCycleServer, type MockCycleServer } from './mockCycleServer.ts';

const mock: MockCycleServer = startMockCycleServer();
const tempDirs: string[] = [];
afterEach(() => { mock.reset(); while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

type Messages = Array<{ role: string; content?: string }>;

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preload-test-'));
  tempDirs.push(dir);
  initStoryRepo(dir);
  fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[user]\n\tname = Preload Test\n\temail = preload@example.test\n', 'utf8');
  return dir;
}

function services(nCtx?: number) {
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  if (nCtx) client.fetchProps = async () => ({ nCtx, totalSlots: 1, source: 'props' });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  return { client, scheduler, slot2Service: new Slot2Service({ client, scheduler, archiveCacheDir: path.join(repo(), '.archive-cache') }) };
}

function capture(slotId: number, content: string): { messages: Messages } {
  const seen: { messages: Messages } = { messages: [] };
  mock.enqueueChat(slotId, {
    content,
    onReceive: (body) => { seen.messages = structuredClone(body.messages) as Messages; },
  });
  return seen;
}

it('fetchSlotCtx uses profile budget slots when provided', async () => {
  const { client } = services(24576);
  expect(await fetchSlotCtx(client, 24576)).toBe(24576);
  // budget_slots caps the server's slot count; it never splits a single-slot server.
  expect(await fetchSlotCtx(client, 24576, undefined, 3)).toBe(24576);
  client.fetchProps = async () => ({ nCtx: 24576, totalSlots: 4, source: 'props' });
  expect(await fetchSlotCtx(client, 24576, undefined, 3)).toBe(8192);
});

const ENTITY = `---
kind: person
status: active
---
## Invariants
- ENTITY_INVARIANT_FACT.
## Epoch: main
### Showrunner
- SHOWRUNNER_CANON_FACT.
### Stage
- STAGE_CANON_FACT.
`;

function seedDesks(dir: string): void {
  writeTextNormalized(path.join(dir, 'entities', 'mara.md'), ENTITY);
  writeTextNormalized(path.join(dir, 'desk_stage.md'), '# Desk: Stage\n- [[entities/mara.md#main/Stage]]\n');
  writeTextNormalized(path.join(dir, 'desk_showrunner.md'), '# Desk: Showrunner\n- [[entities/mara.md#main/Showrunner]]\n');
}

it('lists archives/ paths in the snapshot without preloading prose, or (none)', () => {
  const dir = repo();
  const { slot2Service } = services();
  fs.rmSync(path.join(dir, 'archives'), { recursive: true, force: true });
  expect(slot2Service.buildFreshSnapshot(dir)).toContain('### Archives\n(none)');
  fs.mkdirSync(path.join(dir, 'archives'));
  expect(slot2Service.buildFreshSnapshot(dir)).toContain('### Archives\n(none)');

  writeTextNormalized(path.join(dir, 'archives', 'bible', 'INDEX.md'), '# Index\n');
  writeTextNormalized(path.join(dir, 'archives', 'bible', 'bible.md'), 'ARCHIVE_PROSE\n');
  writeTextNormalized(path.join(dir, 'archives', 'bible', 'sections', '001_a.md'), 'SECTION_PROSE\n');
  writeTextNormalized(path.join(dir, 'archives', 'bible', 'sections', '002_b.md'), 'SECTION_PROSE\n');
  const snapshot = slot2Service.buildFreshSnapshot(dir);
  expect(snapshot).toContain('- archives/bible/INDEX.md');
  expect(snapshot).toContain('- archives/bible/bible.md');
  expect(snapshot).toContain('- archives/bible/sections/ (2 .md files)');
  expect(snapshot).not.toContain('ARCHIVE_PROSE');
  expect(snapshot).not.toContain('SECTION_PROSE');
});

it('entity routing sends each section in full, without the INDEX or agent tools', async () => {
  const dir = repo();
  const { slot2Service } = services();
  const bible = ['# Bible', '## Cast', ...Array.from({ length: 120 }, (_, i) => `fact ${i}`)].join('\n') + '\n';
  const seen: string[] = [];
  mock.genesis.route = (user) => { seen.push(user); return routeAll(user, 'mara'); };
  await slot2Service.ingestArchive(dir, { sourceName: 'long', type: 'md', bibleText: bible });
  await slot2Service.seedArchiveEntities(dir);
  const cast = readTextNormalized(path.join(dir, 'archives', 'long', 'sections', '002_cast.md')).trim();
  const routed = seen.join('\n');
  for (let i = 0; i < 120; i++) expect(routed).toContain(`fact ${i}`);
  expect(seen.join('\n')).not.toContain('## Sections');
  expect(mock.requests.filter((r) => r.body && 'tools' in r.body)).toHaveLength(0);
});

it('genesis leaves existing entity files untouched', async () => {
  const dir = repo();
  const { client, scheduler, slot2Service } = services();
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service });
  writeTextNormalized(path.join(dir, 'entities', 'mara.md'), ENTITY);
  capture(2, '# Author Intent\n\nMara keeps watch.');
  await sessionZero.igniteStory(dir, { premise: 'A watch.' });
  expect(readTextNormalized(path.join(dir, 'entities', 'mara.md'))).toBe(ENTITY);
});

it('audit sends a fresh compact payload and keeps Slot 1 history clean', async () => {
  const dir = repo();
  seedDesks(dir);
  writeTextNormalized(path.join(dir, 'author_intent.md'), '# Author Intent\n\nINTENT_FACT.\n');
  const { client, scheduler, slot2Service } = services();
  const slot1 = new Slot1Session({ client, scheduler, slot2Service, repoDir: dir });
  slot1.appendSteering('OLD_UNRELATED_TURN');
  const before = structuredClone(slot1.getMessages());

  const seen = capture(2, JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: [], hooks_kept: [] }));
  await slot1.auditAndHarvest('unit_01', 'DRAFT_UNIT_TEXT', [{ beat_id: 'b1', summary: 'ACTIVE_BEAT_FACT' }], undefined, {
    world_constraints: { weather: 'WORLD_RULE_FACT' },
  });

  expect(seen.messages.map((m) => m.role)).toEqual(['system', 'user']);
  const user = seen.messages[1]!.content!;
  for (const fact of ['INTENT_FACT', 'STAGE_CANON_FACT', 'SHOWRUNNER_CANON_FACT', 'ACTIVE_BEAT_FACT', 'WORLD_RULE_FACT', 'DRAFT_UNIT_TEXT']) {
    expect(user).toContain(fact);
  }
  expect(JSON.stringify(seen.messages)).not.toContain('OLD_UNRELATED_TURN');
  // The approval summary is buffered, not appended.
  expect(slot1.getMessages()).toEqual(before);
  expect(slot1.getPendingNotes().at(-1)).toStartWith('[Unit unit_01 Approved');
});

it.each([
  { nCtx: 24576, entityPreloaded: true },
  { nCtx: 8192, entityPreloaded: false },
])('reconcile preloads unit and debts, budgeting desk entities (n_ctx=$nCtx)', async ({ nCtx, entityPreloaded }) => {
  const dir = repo();
  seedDesks(dir);
  writeTextNormalized(path.join(dir, 'entities', 'mara.md'), `${ENTITY}- ${'BIG_ENTITY filler '.repeat(entityPreloaded ? 1 : 3000)}\n`);
  // Keep the desks' expanded snapshot small so the unit and debts still fit in the small-context case.
  writeTextNormalized(path.join(dir, 'desk_stage.md'), '- [[entities/mara.md#Invariants]]\n');
  writeTextNormalized(path.join(dir, 'desk_showrunner.md'), '- [[entities/mara.md#Invariants]]\n');
  writeTextNormalized(path.join(dir, 'debts.yaml'), 'debts: [] # RAW_DEBTS_MARKER\n');
  const unit = '---\nstrand: main\nmeaning: Mara waits.\n---\nUNIT_BODY_FACT\n';
  writeTextNormalized(path.join(dir, 'units', 'unit_01.md'), unit);
  const { slot2Service } = services(nCtx);
  const seen = capture(2, 'Reconciled.');
  await slot2Service.reconcileAndCurate(dir, { unitId: 'unit_01', unitPath: 'units/unit_01.md', unitText: 'UNIT_BODY_FACT' });
  const task = seen.messages.find((m) => m.role === 'user')!.content!;
  const preload = task.slice(task.indexOf('### Preloaded Files'));
  expect(preload).toContain(`#### units/unit_01.md\n${unit.trimEnd()}`);
  expect(preload).toContain('debts: [] # RAW_DEBTS_MARKER');
  expect(task).not.toContain('Unit Prose Reference');
  expect(preload.includes('#### entities/mara.md')).toBe(entityPreloaded);
  expect(preload.includes('cat entities/mara.md')).toBe(!entityPreloaded);
});

it('reconcile states each fact once and never expands pinned archives; consult still expands', async () => {
  const dir = repo();
  seedDesks(dir);
  writeTextNormalized(path.join(dir, 'archives', 'bible', 'canon.md'), '# Canon\nPINNED_ARCHIVE_PROSE\n');
  fs.appendFileSync(path.join(dir, 'desk_showrunner.md'), '- [[archives/bible/canon.md]]\n');
  writeTextNormalized(path.join(dir, 'debts.yaml'), `debts:
  - debt_id: ferry_toll
    type: UNEXPLAINED_DEBT
    summary: DEBT_SUMMARY_FACT
    entities: ["[[entities/mara.md]]"]
    status: OPEN
    created_unit: unit_00
`);
  writeTextNormalized(path.join(dir, 'units', 'unit_01.md'), '---\nstrand: main\nmeaning: Mara waits.\n---\nBody.\n');
  const { slot2Service } = services(65536);
  const seen = capture(2, 'Reconciled.');
  await slot2Service.reconcileAndCurate(dir, { unitId: 'unit_01', unitPath: 'units/unit_01.md', unitText: 'Body.' });
  const prompt = seen.messages.find((m) => m.role === 'user')!.content!;
  for (const fact of ['ENTITY_INVARIANT_FACT', 'SHOWRUNNER_CANON_FACT', 'STAGE_CANON_FACT', 'DEBT_SUMMARY_FACT']) {
    expect(prompt.split(fact)).toHaveLength(2);
  }
  expect(prompt).not.toContain('PINNED_ARCHIVE_PROSE');
  for (const kept of ['- [[archives/bible/canon.md]]', '- [[entities/mara.md#main/Stage]]', '- archives/bible/canon.md', '- ferry_toll [age: 1u]']) {
    expect(prompt).toContain(kept);
  }

  const consult = capture(2, 'Unestablished in canon');
  await slot2Service.consultAssistant(dir, { request: 'r', need: 'n' });
  const consultPrompt = consult.messages.find((m) => m.role === 'user')!.content!;
  expect(consultPrompt).toContain('PINNED_ARCHIVE_PROSE');
  expect(consultPrompt).toContain('DEBT_SUMMARY_FACT');
});

const QUEUE = JSON.stringify({ ordering: 'linear', beats: [{ beat_id: 'b1', summary: 'Keep [meter: 1] in prose.' }], canon_locks: [] });
const FOOTER = '[meter: ctx=1k/8k (13%) | cache=0% | elapsed=1.0s][Unit unit_09 Approved | Delivered beats: b0 | Hooks kept: [[entities/x.md]]]';

it.each([
  { name: 'after the fence', content: `\`\`\`json\n${QUEUE}\n\`\`\`\n${FOOTER}` },
  { name: 'inside the fence', content: `\`\`\`json\n${QUEUE}\n${FOOTER}\n\`\`\`` },
  { name: 'with no fence', content: `${QUEUE}\n${FOOTER}` },
])('draftArcBeats ignores echoed footers $name', async ({ content }) => {
  const dir = repo();
  const { client, scheduler, slot2Service } = services();
  const slot1 = new Slot1Session({ client, scheduler, slot2Service, repoDir: dir });
  mock.enqueueChat(1, { content });
  const { queue } = await slot1.draftArcBeats();
  expect(queue.beats[0]!.summary).toBe('Keep [meter: 1] in prose.');
  expect(mock.requests.filter((r) => r.slotId === 1)).toHaveLength(1);
});

it.each(['slot2_assistant.md', 'genesis_bible_policy.md'])('%s documents a debts.yaml example that parses and lints', (name) => {
  const prompt = readTextNormalized(path.join(import.meta.dir, '../prompts', name));
  const example = prompt.match(/```yaml\n(debts:\n[\s\S]*?)```/)![1]!;
  expect(prompt).toContain('debts: []');
  const dir = repo();
  writeTextNormalized(path.join(dir, 'entities', 'example.md'), ENTITY);
  writeTextNormalized(path.join(dir, 'debts.yaml'), example);
  const loaded = loadDebts(dir);
  expect(loaded.error).toBeUndefined();
  expect(loaded.debts).toHaveLength(1);
  expect(lintRepo(dir).errors).toEqual([]);
});

it('failed run reverts only its own changes, keeping earlier uncommitted files', async () => {
  const dir = repo();
  const { client, scheduler } = services();
  const pre = path.join(dir, 'entities', 'preexisting.md');
  const debts = path.join(dir, 'debts.yaml');
  writeTextNormalized(pre, 'FROM_INGEST\n');
  writeTextNormalized(debts, 'debts: [] # FROM_INGEST\n');
  const command = [
    'echo CHANGED > entities/preexisting.md',
    'echo NEW > entities/created.md',
    'echo CHANGED > debts.yaml',
    'echo NEW > desk_extra.md',
  ].join(' && ');
  mock.enqueueChat(2, {
    tool_calls: [{ id: 'w', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }],
    finish_reason: 'tool_calls',
  });
  let sawEdits = false;
  const runner = new Slot2AgentRunner({ client, scheduler, repoDir: dir, maxSteps: 1 });
  await expect(runner.run({
    freshSnapshot: '',
    task: 'fail',
    onToolResult: () => { sawEdits = fs.existsSync(path.join(dir, 'entities', 'created.md')); },
  })).rejects.toThrow('maxSteps');
  expect(sawEdits).toBe(true);
  expect(readTextNormalized(pre)).toBe('FROM_INGEST\n');
  expect(readTextNormalized(debts)).toBe('debts: [] # FROM_INGEST\n');
  expect(fs.existsSync(path.join(dir, 'entities', 'created.md'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'desk_extra.md'))).toBe(false);
});

it.each([4096, 8192, 65536])('tool-loop preload budget leaves headroom below the warn line (slot=%i)', (slot) => {
  const fixed = 'fixed prompt';
  const initialCeiling = derivePreloadBudget(slot, fixed, 0.75) + countTokens(fixed);
  expect(initialCeiling).toBe(slot / 2);
  expect(derivePreloadBudget(slot, fixed)).toBeGreaterThan(derivePreloadBudget(slot, fixed, 0.75));
});

it('Cycle A sends one beat and world constraints, then advances the queue', async () => {
  const dir = repo();
  const { client, scheduler, slot2Service } = services();
  const slot1 = new Slot1Session({ client, scheduler, slot2Service, repoDir: dir });
  const engine = new CycleAEngine({ repoDir: dir, slot0: new Slot0Writer({ client, scheduler }), slot1, slot2: slot2Service });
  mock.enqueueChat(1, { content: JSON.stringify({ beats: [
    { beat_id: 'b1', summary: 'FIRST_BEAT' },
    { beat_id: 'b2', summary: 'SECOND_BEAT' },
  ] }) });
  mock.enqueueCompletion({ tokens: ['Mara waited.'] });
  // An id that matches no queued beat must still advance the written one.
  const audit = capture(2, JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: ['unknown'], hooks_kept: [] }));
  await engine.stageNextUnit({ worldConstraints: { rain: 'WORLD_RULE_FACT' } });
  const prose = JSON.stringify(mock.requests.filter((r) => r.pathname !== '/v1/chat/completions').map((r) => r.body));
  expect(prose).toContain('FIRST_BEAT');
  expect(prose).not.toContain('SECOND_BEAT');
  const user = audit.messages[1]!.content!;
  expect(user).toContain('WORLD_RULE_FACT');
  expect(user).not.toContain('SECOND_BEAT');
  await engine.advanceUnit();
  expect(engine.getActiveBeatQueue()!.beats.map((b) => b.beat_id)).toEqual(['b2']);
});

it('supports explicit reserveTokens without 0.7x double-discounting and reports remaining()', () => {
  const budget = derivePreloadBudget(12_288, 'word '.repeat(2_400), { reserveTokens: 2048, tokenizerMargin: 0.9 });
  expect(budget).toBeGreaterThan(6_000);

  const preload = createPreload(100);
  preload.require('a'.repeat(160));
  expect(preload.remaining()).toBe(100 - preload.usedTokens());
});
