import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { countTokens, initStoryRepo, lintRepo, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { SessionZeroService, Slot2Service } from '../src/index.ts';
import { packSections } from '../src/genesisSeeding.ts';
import { entityBlock, startMockCycleServer } from './mockCycleServer.ts';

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

function services(totalSlots?: number, options: { genesisBatchTokens?: number; genesisConcurrency?: number } = { genesisBatchTokens: 1 }) {
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2, totalSlots });
  return { client, scheduler, slot2Service: new Slot2Service({ client, scheduler, ...options }) };
}

const sectionOf = (user: string) => user.match(/SECTION_(\w+)/)![1]!;
const entityRequests = () => mock.requests.filter((r) => r.pathname === '/v1/chat/completions');
const file = (dir: string, rel: string) => readTextNormalized(path.join(dir, rel));
const until = async (ready: () => boolean) => { while (!ready()) await Bun.sleep(2); };

it('packs adjacent sections in document order up to the target and runs oversized ones alone', () => {
  const dir = tempDir();
  const sizes = [700, 700, 700, 2500, 100, 100];
  const paths = sizes.map((words, i) => {
    writeTextNormalized(path.join(dir, `s${i}.md`), 'word '.repeat(words));
    return `s${i}.md`;
  });
  expect(countTokens('word '.repeat(700).trim())).toBe(700);
  expect(packSections(dir, paths)).toEqual([['s0.md', 's1.md'], ['s2.md'], ['s3.md'], ['s4.md', 's5.md']]);
});

it('sends one request per batch with every SOURCE header, and keeps only sources from that batch', async () => {
  const dir = repo(['a', 'c']);
  const users: string[] = [];
  const block = (slug: string, source: string) => entityBlock(slug).replace('[[archives/wrong/path.md]]', source);
  mock.genesis.entities = (user) => {
    users.push(user);
    return `${block('mara', '[[archives/b/c.md]]')}\n${block('ghost', '[[archives/wrong/path.md]]')}`;
  };
  const steps: number[] = [];
  const result = await services(1, {}).slot2Service.seedArchiveEntities(dir, { onProgress: (ev) => { if (ev.type === 'step_start') steps.push(ev.step); } });
  expect(users).toHaveLength(1);
  expect(users[0]).toContain('SOURCE: [[archives/b/a.md]]\nSECTION_a\n\nSOURCE: [[archives/b/c.md]]\nSECTION_c');
  expect([result.stepsUsed, steps]).toEqual([1, [1]]);
  expect(file(dir, 'entities/mara.md')).toContain('source: "[[archives/b/c.md]]"');
  expect(file(dir, 'entities/ghost.md')).not.toContain('source:');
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
  const { scheduler, client, slot2Service } = services(totalSlots, { genesisBatchTokens: 1, genesisConcurrency: cap });
  // As the server does: an absent /props leaves the count unknown.
  if (totalSlots === undefined) scheduler.setTotalSlotsProbe(async () => {
    const props = await client.fetchProps();
    return props.source === 'props' ? props.totalSlots : undefined;
  });
  let active = 0;
  let peak = 0;
  let started = 0;
  mock.genesis.entities = async (user) => {
    started++;
    peak = Math.max(peak, ++active);
    // The first batch is slow: with a spare worker, the rest must not wait for it.
    if (sectionOf(user) === 'a' && workers > 1) await until(() => started === names.length);
    else await Bun.sleep(5);
    active--;
    return 'NONE';
  };
  await slot2Service.seedArchiveEntities(dir);
  expect(peak).toBe(workers);
  const used = new Set(entityRequests().map((r) => r.slotId));
  expect(used).toEqual(new Set(totalSlots === undefined ? [null] : Array.from({ length: workers }, (_, i) => i)));
  expect(scheduler.maxConcurrentActive).toBe(2);
});

it.each(['error', 'abort'])('restores the concurrency limit after an %s', async (kind) => {
  const dir = repo(['a', 'b', 'c', 'd']);
  const { scheduler, slot2Service } = services(4);
  const controller = new AbortController();
  const limits: number[] = [];
  mock.genesis.entities = async () => {
    limits.push(scheduler.maxConcurrentActive);
    if (kind === 'error') return 'not an entity file';
    controller.abort();
    return 'NONE';
  };
  const seeded: string[] = [];
  await expect(slot2Service.seedArchiveEntities(dir, { signal: controller.signal, onSectionSeeded: (s) => seeded.push(s) })).rejects.toThrow();
  expect(limits[0]).toBe(4);
  expect(scheduler.maxConcurrentActive).toBe(2);
  expect(scheduler.getActiveCount()).toBe(0);
  expect(scheduler.getQueueLength()).toBe(0);
  if (kind === 'error') expect(seeded).toEqual([]);
});

it('merges a shared slug in batch order, marks only merged sections, and resumes the rest', async () => {
  const dir = repo(['a', 'b', 'c']);
  const { slot2Service } = services(3);
  let answered = 0;
  const reply = (name: string) => entityBlock('mara', 'character', `From ${name}.`);
  mock.genesis.entities = async (user) => {
    const name = sectionOf(user);
    // Replies arrive c, b, a; b never yields an entity file.
    await until(() => answered >= { c: 0, b: 1, a: 2 }[name as 'a' | 'b' | 'c']);
    setTimeout(() => answered++, 20);
    return name === 'b' ? 'not an entity file' : reply(name);
  };
  const seeded: string[] = [];
  await expect(slot2Service.seedArchiveEntities(dir, { onSectionSeeded: (s) => {
    expect(file(dir, 'entities/mara.md')).toContain(`From ${path.basename(s, '.md')}.`);
    seeded.push(s);
  } })).rejects.toThrow('no entity files for archives/b/b.md');
  expect(seeded).toEqual(['archives/b/a.md', 'archives/b/c.md']);

  const again: string[] = [];
  mock.genesis.entities = (user) => { again.push(sectionOf(user)); return reply(sectionOf(user)); };
  await slot2Service.seedArchiveEntities(dir, { done: seeded });
  expect(again).toEqual(['b']);
  expect(file(dir, 'entities/mara.md')).toContain('## Invariants\n- From a.\n- From c.\n- From b.\n## Epoch: main');
});

it('after a step pause, adds later facts to an earlier entity without rewriting the rest of it', async () => {
  const dir = repo(['a', 'c']);
  const stateDir = tempDir();
  const { client, scheduler, slot2Service } = services(undefined);
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service, stateDir });
  mock.genesis.entities = () => entityBlock('mara', 'character', 'Before the pause.');
  mock.enqueueChat(2, { content: '# Author Intent\n\nMara waits.' });
  await expect(sessionZero.igniteStory(dir, { premise: 'A watch.', ingestMaxSteps: 1 })).rejects.toThrow('maxSteps (1)');

  const mara = path.join(dir, 'entities', 'mara.md');
  writeTextNormalized(mara, `${readTextNormalized(mara)}\n## Epoch: later\n### Stage\n- Hand-written later.\n`);
  mock.genesis.entities = () => `=== FILE: entities/mara.md ===
## Invariants
- before the PAUSE.
- After the pause.
- N/A
## Epoch: main
### Showrunner
  - Indented secret.
### Stage
- mara stands watch in a weathered coat.
- Now soaked.`;
  await sessionZero.igniteStory(dir, { premise: 'A watch.', ingestAction: 'continue' });
  const text = readTextNormalized(mara);
  expect(text).toContain('## Invariants\n- Before the pause.\n- After the pause.\n## Epoch: main');
  expect(text).toContain('- mara hides a letter.\n- Indented secret.\n### Stage');
  expect(text).toContain('- mara stands watch in a weathered coat.\n- Now soaked.');
  expect(text).toContain('## Epoch: later\n### Stage\n- Hand-written later.');
  expect(text).toContain('source: "[[archives/b/a.md]]"');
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
