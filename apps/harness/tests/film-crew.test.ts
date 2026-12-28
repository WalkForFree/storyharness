import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { CycleAEngine, Slot0Writer, Slot1Session, Slot2Service, type Slot1SessionOptions } from '../src/index.ts';
import { startMockCycleServer } from './mockCycleServer.ts';

const mock = startMockCycleServer();
const tempDirs: string[] = [];
afterEach(() => { mock.reset(); while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'film-crew-'));
  tempDirs.push(dir);
  return dir;
}

function repo(): string {
  const dir = tempDir();
  initStoryRepo(dir);
  return dir;
}

function session(repoDir: string, extra: Partial<Slot1SessionOptions> = {}): Slot1Session {
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  return new Slot1Session({ client, scheduler, slot2Service: new Slot2Service({ client, scheduler }), repoDir, ctxLimit: 24576, ...extra });
}

const QUEUE = JSON.stringify({ beats: [{ beat_id: 'b1', summary: 'Mara waits.' }] });
const CLEAN = JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: ['b1'], hooks_kept: ['HOOK_FACT'] });
const roles = (slot1: Slot1Session) => slot1.getMessages().map((m) => m.role);
const alternates = (slot1: Slot1Session) =>
  roles(slot1).slice(1).every((role, i) => role === (i % 2 === 0 ? 'user' : 'assistant'));
const prompt = (name: string) => readTextNormalized(path.join(import.meta.dir, '../prompts', `${name}.md`));

it.each([
  ['slot1_author', ['cannot see `author_intent.md`', '1 beat = 1 unit', 'in place after each committed unit', 'Do not emit `[meter: ...]` lines or `[Unit ... Approved]` markers']],
  ['slot1_audit', ["active beat's `canon_locks`", 'fabricating macro-lore', 'grounded micro-texture and canon-safe emotional divergence are `hooks_kept`']],
  ['slot0_director', ['micro-texture extrapolated', 'Never invent macro canon', 'characters do not recite']],
  ['slot1_macro_evolve', ['Slot 0 reads `## Macro Compass`']],
  ['slot2_assistant', ['never turn figurative prose', 'literal `## Invariants`']],
])('%s states its contract', (name, lines) => {
  for (const line of lines) expect(prompt(name)).toContain(line);
});

it('initial context maps entities and archive section titles', () => {
  const dir = repo();
  writeTextNormalized(path.join(dir, 'entities', 'INDEX.md'), 'ENTITY_INDEX_FACT\n');
  writeTextNormalized(path.join(dir, 'archives', 'bible', 'INDEX.md'), '## Sections\n- [## Harbor Phase](./sections/001.md) — 9 lines\n');
  const context = session(dir).getMessages()[1]!.content!;
  expect(context).toContain('ENTITY_INDEX_FACT');
  expect(context).toContain('- archives/bible/INDEX.md');
  expect(context).toContain('- [## Harbor Phase]');
  expect(context).not.toContain('sections/001.md');
  const small = session(dir, { ctxLimit: 16 }).getMessages()[1]!.content!;
  // The entity index is never evicted; archive indexes still are.
  expect(small).toContain('ENTITY_INDEX_FACT');
  expect(small).not.toContain('Harbor Phase');
  expect(small).toContain('use consult_assistant');
});

it('a recap replaces recent units instead of repeating them', () => {
  const dir = repo();
  writeTextNormalized(path.join(dir, 'units', 'unit_01.md'), '---\nmeaning: m\n---\nDISK_PROSE\n');
  const slot1 = session(dir) as unknown as { buildInitialMessages(recap: string): Array<{ content: string }> };
  const context = slot1.buildInitialMessages('recap text')[1]!.content;
  expect(context.match(/## Recent Published Units/g)).toHaveLength(1);
  expect(context).toContain('recap text');
  expect(context).not.toContain('DISK_PROSE');
});

it('buffers notes across a restart and failed turns, keeping roles alternating', async () => {
  const dir = repo();
  const stateDir = tempDir();
  const slot1 = session(dir, { stateDir });
  mock.enqueueChat(2, { content: CLEAN });
  await slot1.auditAndHarvest('unit_01', 'Prose.', []);
  slot1.appendSteering('STEERING_FACT');
  expect(alternates(slot1)).toBe(true);
  expect(roles(slot1)).toHaveLength(3);

  const restarted = session(dir, { stateDir });
  expect(restarted.getPendingNotes()).toHaveLength(2);
  mock.enqueueChat(1, { content: 'not json' });
  mock.enqueueChat(1, { content: 'still not json' });
  await expect(restarted.draftArcBeats()).rejects.toThrow();
  expect(roles(restarted)).toHaveLength(3);
  expect(restarted.getPendingNotes()).toHaveLength(2);

  let user = '';
  mock.enqueueChat(1, { content: QUEUE, onReceive: (body) => { user = (body.messages as Array<{ content: string }>).at(-1)!.content; } });
  await restarted.draftArcBeats();
  expect(user).toStartWith('[Unit unit_01 Approved | Delivered beats: b1 | Hooks kept: HOOK_FACT]');
  expect(user).toContain('STEERING_FACT');
  expect(user).toContain('call consult_assistant first');
  expect(restarted.getPendingNotes()).toHaveLength(0);
  expect(alternates(restarted)).toBe(true);
});

it('rollback restores the note that was pending at the checkpoint', async () => {
  const slot1 = session(repo(), { stateDir: tempDir() });
  mock.enqueueChat(2, { content: CLEAN });
  await slot1.auditAndHarvest('unit_01', 'Prose.', []);
  slot1.checkpoint('unit_01');
  slot1.appendSteering('LATER_NOTE');
  slot1.truncateToCheckpoint('unit_01');
  expect(slot1.getPendingNotes()).toHaveLength(1);
});

it.each(['# Author Intent\n', '# Author Intent\n\n[PENDING: fill]', '# Author Intent\n[meter: ctx=1]'])(
  'consolidation keeps a valid author_intent.md over %p', async (bad) => {
    const dir = repo();
    const intent = path.join(dir, 'author_intent.md');
    writeTextNormalized(intent, '# Author Intent\n\nKEEP_ME\n');
    const slot1 = session(dir, { actConsolidateThreshold: 1 });
    mock.enqueueChat(1, { content: bad });
    await slot1.consolidateAct(dir);
    expect(readTextNormalized(intent)).toBe('# Author Intent\n\nKEEP_ME\n');
  });

it.each([[undefined, 384], [900, 900]])('tool budget %p sends %p', async (toolBudgetTokens, expected) => {
  const slot1 = session(repo(), { toolBudgetTokens });
  let budget: unknown;
  mock.enqueueChat(1, { content: QUEUE, onReceive: (body) => { budget = body.reasoning_budget_tokens; } });
  await slot1.draftArcBeats();
  expect(budget).toBe(expected);
});

it('Cycle A gives Slot 0 and the audit the same merged canon locks', async () => {
  const dir = repo();
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2 = new Slot2Service({ client, scheduler });
  const slot1 = new Slot1Session({ client, scheduler, slot2Service: slot2, repoDir: dir });
  const engine = new CycleAEngine({ repoDir: dir, slot0: new Slot0Writer({ client, scheduler }), slot1, slot2 });
  mock.enqueueChat(1, { content: JSON.stringify({
    canon_locks: ['QUEUE_LOCK', 'SHARED_LOCK'],
    beats: [
      { beat_id: 'b1', summary: 'One.', canon_locks: ['BEAT_LOCK', 'SHARED_LOCK'] },
      { beat_id: 'b2', summary: 'Two.', canon_locks: ['LATER_LOCK'] },
    ],
  }) });
  mock.enqueueCompletion({ tokens: ['Mara waited.'] });
  let audit = '';
  mock.enqueueChat(2, { content: CLEAN, onReceive: (body) => { audit = (body.messages as Array<{ content: string }>)[1]!.content; } });
  await engine.stageNextUnit();
  const writer = JSON.stringify(mock.requests.filter((r) => r.pathname !== '/v1/chat/completions').map((r) => r.body));
  for (const seen of [writer, audit]) {
    for (const lock of ['QUEUE_LOCK', 'BEAT_LOCK', 'SHARED_LOCK']) expect(seen).toContain(lock);
    expect(seen).not.toContain('LATER_LOCK');
  }
  // The stored queue is left as Slot 1 wrote it.
  expect(engine.getActiveBeatQueue()!.beats[0]!.canon_locks).toEqual(['BEAT_LOCK', 'SHARED_LOCK']);
});

it('keeps every index in the anchor, dropping recent units first and never repeating an index', () => {
  const dir = repo();
  writeTextNormalized(path.join(dir, 'entities', 'INDEX.md'), 'ENTITY_INDEX_FACT\n');
  for (const name of ['bible', 'lore']) writeTextNormalized(path.join(dir, 'archives', name, 'INDEX.md'), `- [${name}_TITLE](./a.md)\n`);
  writeTextNormalized(path.join(dir, 'desk_showrunner.md'), '- [[archives/bible/INDEX.md]]\n- [[entities/INDEX.md]]\n');
  writeTextNormalized(path.join(dir, 'units', 'unit_01.md'), `---\nmeaning: m\n---\n${'OLD_PROSE '.repeat(4000)}\n`);
  writeTextNormalized(path.join(dir, 'units', 'unit_02.md'), '---\nmeaning: m\n---\nNEW_PROSE\n');
  const context = session(dir, { ctxLimit: 4096 }).getMessages()[1]!.content!;
  for (const fact of ['ENTITY_INDEX_FACT', 'bible_TITLE', 'lore_TITLE']) expect(context.split(fact)).toHaveLength(2);
  expect(context).toContain('NEW_PROSE');
  expect(context).not.toContain('OLD_PROSE');
  expect(context).toContain('Omitted (token budget): units/unit_01.md');
});
