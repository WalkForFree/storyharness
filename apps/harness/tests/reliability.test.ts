import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, Slot2AgentRunner, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, lintRepo, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { Slot0Writer, Slot2Service, splitLongMarkdownArchive } from '../src/index.ts';
import { createTraceLogger } from '../src/traceLogger.ts';
import { routeAll, startMockCycleServer } from './mockCycleServer.ts';

const mock = startMockCycleServer();
const tempDirs: string[] = [];
afterEach(() => { mock.reset(); while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reliability-test-'));
  tempDirs.push(dir);
  return dir;
}
const services = () => {
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  return { client, scheduler, slot2: new Slot2Service({ client, scheduler, archiveCacheDir: tempDir() }) };
};

it('entity seeding preloads dense sections in full', async () => {
  const dir = tempDir();
  initStoryRepo(dir);
  const bible = `# Bible\n${Array.from({ length: 180 }, (_, i) => `Fact ${i}: ${'x'.repeat(60)}`).join('\n')}\n`;
  expect(bible.length).toBeGreaterThan(12_000);
  const seen: string[] = [];
  mock.genesis.route = (user) => { seen.push(user); return routeAll(user, 'mara'); };
  const { slot2 } = services();
  await slot2.ingestArchive(dir, { sourceName: 'dense', type: 'md', bibleText: bible });
  await slot2.seedArchiveEntities(dir);
  expect(seen.join('\n')).toContain('Fact 179:');
  expect(seen.join('\n')).not.toContain('[TRUNCATED:');
});

it('entity seeding honours ingestMaxDurationMs', async () => {
  const dir = tempDir();
  initStoryRepo(dir);
  const { slot2 } = services();
  await slot2.ingestArchive(dir, { sourceName: 'b', type: 'md', bibleText: '# B\n' });
  await expect(slot2.seedArchiveEntities(dir, { ingestMaxDurationMs: 0 }))
    .rejects.toThrow('maxDurationMs (0)');
});

it('splits dense sections by size, including short files, and lists token counts', () => {
  const dir = tempDir();
  // Under the line threshold, over the character limit, with no H2/H3 headings.
  const dense = `${Array.from({ length: 40 }, (_, i) => `Line ${i}: ${'y'.repeat(300)}`).join('\n')}\n`;
  writeTextNormalized(path.join(dir, 'dense.md'), dense);
  const sections = splitLongMarkdownArchive(dir);
  expect(sections.length).toBeGreaterThan(1);
  const texts = sections.map((s) => readTextNormalized(path.join(dir, s.relativePath)));
  for (const text of texts) expect(text.length).toBeLessThanOrEqual(8_000);
  // Nothing lost or duplicated, including the first line of a headingless file.
  expect(texts.join('')).toBe(dense);
  expect(readTextNormalized(path.join(dir, 'INDEX.md'))).toMatch(/— \d+ lines, ~\d\.\dk tok \(source: dense\.md\)/);
});

it('keeps the heading on every part of a dense section', () => {
  const dir = tempDir();
  writeTextNormalized(path.join(dir, 'cast.md'), `## Cast\n### Elena\n${`- She ${'z'.repeat(400)}\n`.repeat(40)}`);
  const sections = splitLongMarkdownArchive(dir);
  expect(sections.length).toBeGreaterThan(1);
  for (const s of sections) expect(readTextNormalized(path.join(dir, s.relativePath))).toStartWith('## Cast\n### Elena\n');
});

it('Slot 2 run events and prompt tails land in the story trace file', async () => {
  const state = tempDir();
  const dir = tempDir();
  initStoryRepo(dir);
  const logger = createTraceLogger(state);
  const client = new LlamaClient({ baseUrl: mock.baseUrl, onTrace: logger.record, traceLogger: logger.recordEntry });
  mock.enqueueChat(2, { content: 'done' });
  await new Slot2AgentRunner({ client, scheduler: new SlotScheduler({ maxConcurrentActive: 2 }), repoDir: dir })
    .run({ freshSnapshot: '', task: 't', traceMeta: { storyId: 'story_a', phase: 'slot2_ingest' } });
  mock.enqueueCompletion({ tokens: ['x'] });
  await client.applyTemplateAndComplete({ messages: [{ role: 'user', content: 'hi' }], traceMeta: { storyId: 'story_a' } });

  const entries = readTextNormalized(path.join(state, 'story_a', 'logs', 'traces.jsonl')).trim().split('\n').map((l) => JSON.parse(l));
  for (const endpoint of ['run_start', 'step_timing', 'run_end', '/apply-template']) {
    expect(entries.some((e) => e.endpoint === endpoint)).toBe(true);
  }
  // One record per completion, not a second copy from writeTrace().
  expect(entries.filter((e) => e.content === 'done')).toHaveLength(1);
  expect(fs.existsSync(path.join(state, 'logs', 'traces.jsonl'))).toBe(false);
});

it('strips Gemma thought blocks from Slot 0 prose when its tags are configured', async () => {
  const dir = tempDir();
  initStoryRepo(dir);
  const { client, scheduler } = services();
  const writer = new Slot0Writer({ client, scheduler, thinkingTags: { start: '<|channel>thought', end: '<channel|>' } });
  mock.enqueueCompletion({ tokens: ['<|chan', 'nel>thought\nplan', '<chan', 'nel|>Mara ', 'waited.'] });
  const res = await writer.generateUnit({ repoDir: dir, activeBeats: [] });
  expect(res.text).toBe('Mara waited.');
});

it.each(['slot2_assistant.md', 'genesis_bible_policy.md'])('%s keeps every schema key', (name) => {
  const prompt = readTextNormalized(path.join(import.meta.dir, '../prompts', name));
  for (const key of ['UNEXPLAINED_DEBT', 'FORWARD_PREREQUISITE', 'DEFERRED', '## Invariants', '## Epoch:', '### Showrunner', '### Stage']) {
    expect(prompt).toContain(key);
  }
});

it('the entity stub in the Slot 2 prompt lints', () => {
  const prompt = readTextNormalized(path.join(import.meta.dir, '../prompts/slot2_assistant.md'));
  const stub = prompt.match(/```markdown\n([\s\S]*?)```/)![1]!;
  const dir = tempDir();
  initStoryRepo(dir);
  writeTextNormalized(path.join(dir, 'archives', 'bible', 'sections', '001_cast.md'), '## Cast\n');
  writeTextNormalized(path.join(dir, 'entities', 'clerk.md'), stub);
  expect(lintRepo(dir).errors).toEqual([]);
});
