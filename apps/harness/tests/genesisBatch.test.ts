import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { countTokens, initStoryRepo, lintRepo, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { SessionZeroService, Slot2Service } from '../src/index.ts';
import { splitIntoChunks } from '../src/genesisSeeding.ts';
import { entityBlock, mapReply, startMockCycleServer } from './mockCycleServer.ts';

const mock = startMockCycleServer();
const dirs: string[] = [];
afterEach(() => { mock.reset(); while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genesis-batch-'));
  dirs.push(dir);
  return dir;
}

/** A repo whose archive holds one file per name, each mentioning its own name. */
function repo(names: string[]): string {
  const dir = tempDir();
  initStoryRepo(dir);
  fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[user]\n\tname = T\n\temail = t@example.test\n');
  for (const name of names) writeTextNormalized(path.join(dir, 'archives', 'b', `${name}.md`), `SECTION_${name}\n`);
  return dir;
}

function services(totalSlots?: number, options: { genesisConcurrency?: number } = {}) {
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2, totalSlots });
  return { client, scheduler, slot2Service: new Slot2Service({ client, scheduler, archiveCacheDir: tempDir(), ...options }) };
}

const sectionOf = (user: string) => user.match(/SECTION_(\w+)/)![1]!;
const mapRequests = () => mock.requests.filter((r) => {
  if (r.pathname !== '/v1/chat/completions') return false;
  const msgs = (r.body?.messages as Array<{ content?: string }> | undefined) ?? [];
  return String(msgs[0]?.content ?? '').startsWith('Compile one archive chunk');
});
const file = (dir: string, rel: string) => readTextNormalized(path.join(dir, rel));
const until = async (ready: () => boolean) => { while (!ready()) await Bun.sleep(2); };

it('splits an oversized section on paragraphs, repeating the headings in force', () => {
  const paragraphs = Array.from({ length: 6 }, (_, i) => `P${i} ${'word '.repeat(300)}`.trim());
  const chunks = splitIntoChunks(['## Timeline', '### Phase 7', ...paragraphs].join('\n\n'), 850);
  expect(chunks.length).toBeGreaterThan(1);
  for (const chunk of chunks) {
    expect(chunk).toContain('## Timeline\n');
    expect(chunk).toContain('### Phase 7');
    expect(countTokens(chunk)).toBeLessThanOrEqual(900);
  }
  for (let i = 0; i < 6; i++) expect(chunks.filter((c) => c.includes(`P${i} `))).toHaveLength(1);
  expect(splitIntoChunks('word '.repeat(3000).trim(), 850).every((c) => countTokens(c) <= 850)).toBe(true);
});

it('sends one map request per section and writes entities only after all are mapped', async () => {
  const dir = repo(['a', 'c']);
  const users: string[] = [];
  mock.genesis.map = (user) => {
    users.push(user);
    expect(fs.existsSync(path.join(dir, 'entities', 'mara.md'))).toBe(false);
    return mapReply([[['mara'], `From ${sectionOf(user)}.`]]);
  };
  const steps: number[] = [];
  const result = await services(1).slot2Service.seedArchiveEntities(dir, { onProgress: (ev) => { if (ev.type === 'step_start') steps.push(ev.step); } });
  expect(users.map(sectionOf)).toEqual(['a', 'c']);
  expect(users[0]).toContain('SOURCE: archives/b/a.md');
  expect([result.stepsUsed, steps, result.compiled]).toEqual([2, [1, 2], ['mara']]);
  expect(file(dir, 'entities/mara.md')).toContain('## Invariants\n- From a.\n- From c.\n');
  expect(file(dir, 'archives/b/INDEX.md')).toContain('- [a.md](./a.md)');
  expect(file(dir, 'archives/b/INDEX.md')).toContain(':: Watch keeping and the ferry. {mara}');
  expect(lintRepo(dir).errors).toEqual([]);
});

it.each([
  { totalSlots: 1, cap: undefined, workers: 1 },
  { totalSlots: 2, cap: undefined, workers: 2 },
  { totalSlots: 4, cap: undefined, workers: 4 },
  { totalSlots: 4, cap: 3, workers: 3 },
  { totalSlots: 2, cap: 8, workers: 2 },
  { totalSlots: undefined, cap: undefined, workers: 3 },
  { totalSlots: undefined, cap: 4, workers: 4 },
])('runs $workers workers (totalSlots=$totalSlots, cap=$cap), pulling work as each finishes', async ({ totalSlots, cap, workers }) => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const dir = repo(names);
  const { scheduler, client, slot2Service } = services(totalSlots, { genesisConcurrency: cap });
  // As the server does: an absent /props leaves the count unknown.
  if (totalSlots === undefined) scheduler.setTotalSlotsProbe(async () => {
    const props = await client.fetchProps();
    return props.source === 'props' ? props.totalSlots : undefined;
  });
  let active = 0;
  let peak = 0;
  let started = 0;
  mock.genesis.map = async (user) => {
    started++;
    peak = Math.max(peak, ++active);
    // The first batch is slow: with a spare worker, the rest must not wait for it.
    if (sectionOf(user) === 'a' && workers > 1) await until(() => started === names.length);
    else await Bun.sleep(5);
    active--;
    return mapReply([]);
  };
  await slot2Service.seedArchiveEntities(dir);
  expect(peak).toBe(workers);
  const used = new Set(mapRequests().map((r) => r.slotId));
  expect(used).toEqual(new Set(totalSlots === undefined ? [null] : Array.from({ length: workers }, (_, i) => i)));
  expect(scheduler.maxConcurrentActive).toBe(2);
});

it.each(['error', 'abort'])('restores the concurrency limit after an %s', async (kind) => {
  const dir = repo(['a', 'b', 'c', 'd']);
  const { scheduler, slot2Service } = services(4);
  const controller = new AbortController();
  const limits: number[] = [];
  mock.genesis.map = async () => {
    limits.push(scheduler.maxConcurrentActive);
    if (kind === 'error') return 'not json';
    controller.abort();
    return mapReply([]);
  };
  const seeded: string[] = [];
  await expect(slot2Service.seedArchiveEntities(dir, { signal: controller.signal, onSectionSeeded: (s) => seeded.push(s) })).rejects.toThrow();
  expect(limits[0]).toBe(4);
  expect(scheduler.maxConcurrentActive).toBe(2);
  expect(scheduler.getActiveCount()).toBe(0);
  expect(scheduler.getQueueLength()).toBe(0);
  if (kind === 'error') expect(seeded).toEqual([]);
});

it('keeps document order whatever order replies arrive in, and re-maps only unfinished sections', async () => {
  const dir = repo(['a', 'b', 'c']);
  const { slot2Service } = services(3);
  let answered = 0;
  const reply = (name: string) => mapReply([[['mara'], `From ${name}.`]]);
  mock.genesis.map = async (user) => {
    const name = sectionOf(user);
    // Replies arrive c, b, a; b never yields JSON.
    await until(() => answered >= { c: 0, b: 1, a: 2 }[name as 'a' | 'b' | 'c']);
    setTimeout(() => answered++, 20);
    return name === 'b' ? 'not json' : reply(name);
  };
  const mapped: Record<string, import('@story-harness/shared').MapChunkOutput> = {};
  await expect(slot2Service.seedArchiveEntities(dir, { onSectionSeeded: (s, ir) => { mapped[s] = ir; } }))
    .rejects.toThrow('genesis_map returned invalid JSON');
  expect(Object.keys(mapped).sort()).toEqual(['archives/b/a.md', 'archives/b/c.md']);
  expect(fs.existsSync(path.join(dir, 'entities', 'mara.md'))).toBe(false);

  const again: string[] = [];
  mock.genesis.map = (user) => { again.push(sectionOf(user)); return reply(sectionOf(user)); };
  await slot2Service.seedArchiveEntities(dir, { mapped });
  expect(again).toEqual(['b']);
  expect(file(dir, 'entities/mara.md')).toContain('## Invariants\n- From a.\n- From b.\n- From c.\n## Epoch: main');
});

it('after a step pause, leaves a hand-written entity as written', async () => {
  const dir = repo(['a', 'c']);
  const stateDir = tempDir();
  const { client, scheduler, slot2Service } = services(undefined);
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service, stateDir });
  mock.enqueueChat(2, { content: '# Author Intent\n\nMara waits.' });
  await expect(sessionZero.igniteStory(dir, { premise: 'A watch.', ingestMaxSteps: 1 })).rejects.toThrow('maxSteps (1)');

  const mara = path.join(dir, 'entities', 'mara.md');
  const hand = '---\nkind: character\n---\n## Invariants\n- Hand-written.\n## Epoch: main\n### Stage\n- Waiting.\n';
  writeTextNormalized(mara, hand);
  await sessionZero.igniteStory(dir, { premise: 'A watch.', ingestAction: 'continue' });
  expect(readTextNormalized(mara)).toBe(hand);
});

it('re-renders desk_stage.md when a repair adds Invariants but not their pointer', async () => {
  const dir = repo([]);
  const { client, scheduler, slot2Service } = services(undefined);
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service, stateDir: tempDir() });
  // No Invariants on either attempt, so the first desk render has only the Stage pointer.
  mock.genesis.entities = () => '=== FILE: entities/ledger.md ===\n---\nkind: item\n---\n## Epoch: main\n### Stage\n- Lies open.';
  mock.enqueueChat(2, { content: '# Author Intent\n\nThe ledger waits.' });
  const command = "sed -i 's/^## Epoch: main/## Invariants\\n- A bound book.\\n## Epoch: main/' entities/ledger.md";
  mock.enqueueChat(2, { tool_calls: [{ id: 'r', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }] });
  await sessionZero.igniteStory(dir, { premise: 'A book.' });
  expect(file(dir, 'desk_stage.md')).toContain('- [[entities/ledger.md#Invariants]]\n- [[entities/ledger.md#main/Stage]]');
});

it('unsticks a failed genesis on resume once the entity has its Invariants', async () => {
  const dir = repo([]);
  const { client, scheduler, slot2Service } = services(undefined);
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service, stateDir: tempDir() });
  mock.genesis.entities = () => '=== FILE: entities/ledger.md ===\n---\nkind: item\n---\n## Epoch: main\n### Stage\n- Lies open.';
  mock.enqueueChat(2, { content: '# Author Intent\n\nThe ledger waits.' });
  await expect(sessionZero.igniteStory(dir, { premise: 'A book.' })).rejects.toThrow('after repair');
  const ledger = path.join(dir, 'entities', 'ledger.md');
  writeTextNormalized(ledger, readTextNormalized(ledger).replace('## Epoch: main', '## Invariants\n- A bound book.\n## Epoch: main'));
  const before = mock.requests.length;
  await sessionZero.igniteStory(dir, { premise: 'A book.' });
  expect(mock.requests.slice(before).filter((r) => r.body && 'tools' in r.body)).toHaveLength(0);
});
