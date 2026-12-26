import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, lintRepo, loadDebts, parseUnitMarkdown, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { SessionZeroService, Slot2Service } from '../src/index.ts';
import { renderGenesisUnit, selectEntitySections } from '../src/genesisSeeding.ts';
import { loadPrompt } from '../src/prompts.ts';
import { entityBlock, startMockCycleServer } from './mockCycleServer.ts';

const mock = startMockCycleServer();
const dirs: string[] = [];
afterEach(() => { mock.reset(); while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genesis-test-'));
  dirs.push(dir);
  initStoryRepo(dir);
  fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[user]\n\tname = T\n\temail = t@example.test\n');
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2Service = new Slot2Service({ client, scheduler });
  return { dir, slot2Service, sessionZero: new SessionZeroService({ client, scheduler, slot2Service }) };
}
const read = (dir: string, file: string) => readTextNormalized(path.join(dir, file));
const BIBLE = ['# Bible', '## Introduction', ...Array(40).fill('intro'), '## Characters', ...Array(40).fill('cast'),
  '## Timeline', ...Array(40).fill('when'), '## Theme', 'mood'].join('\n') + '\n';
const seed = { sourceName: 'b', type: 'md' as const, bibleText: BIBLE };

it('selects cast sections and always the timeline, which comes last', () => {
  const sections = ['Timeline', 'Introduction', 'Characters', 'Theme'].map((heading) => ({ heading, path: heading }));
  expect(selectEntitySections(sections).map((s) => s.heading)).toEqual(['Characters', 'Timeline']);
  const named = ['Elena', 'World Rules', 'Theme'].map((heading) => ({ heading, path: heading }));
  expect(selectEntitySections(named).map((s) => s.heading)).toEqual(['Elena', 'World Rules']);
});

it('forces source: to the preloaded section, merges repeats and keeps the prompt entity-only', async () => {
  const { dir, slot2Service } = setup();
  mock.genesis.entities = (user) => entityBlock('mara', 'character', user.includes('when') ? 'From the timeline.' : 'From the cast.');
  await slot2Service.ingestArchive(dir, seed);
  const mara = read(dir, 'entities/mara.md');
  expect(mara).toContain('source: "[[archives/b/sections/003_characters.md]]"');
  expect(mara).not.toContain('archives/wrong');
  expect(mara).toContain('- From the cast.\n- From the timeline.');
  expect(lintRepo(dir).errors).toEqual([]);
  for (const forbidden of ['meaning:', 'debts.yaml', 'desk_', 'unit_00']) expect(loadPrompt('genesis_entities')).not.toContain(forbidden);
  expect(loadPrompt('genesis_entities').length).toBeLessThan(1300);
});

it('clears stale sections on a fresh ingest only', async () => {
  const { dir, slot2Service } = setup();
  mock.genesis.entities = () => 'NONE';
  const stale = path.join(dir, 'archives', 'b', 'sections', '999_old.md');
  writeTextNormalized(stale, 'old\n');
  await slot2Service.ingestArchive(dir, { ...seed, resumePartial: true });
  expect(fs.existsSync(stale)).toBe(true);
  await slot2Service.ingestArchive(dir, seed);
  expect(fs.existsSync(stale)).toBe(false);
});

it('serialises threads, renders desks deterministically and writes unit_00', async () => {
  const { dir, sessionZero } = setup();
  mock.genesis.entities = () => [entityBlock('mara'), entityBlock('ghost'), entityBlock('world', 'setting')].join('\n');
  mock.genesis.threads = () => JSON.stringify({
    debts: [
      { debt_id: 'Ferry Bond', type: 'FORWARD_PREREQUISITE', summary: 'Mara owes the ferry bond.', entities: ['mara', 'nobody'] },
      { debt_id: 'later', type: 'DEFERRED', summary: 'The tide returns.', entities: [] },
      { debt_id: 'idea', type: 'UNEXPLAINED_DEBT', summary: 'TBD: maybe a twin?', entities: [] },
    ],
    extracted_reader_taste: 'Present tense.',
  });
  mock.genesis.desks = () => JSON.stringify({ active_stage: ['mara'], off_stage: ['ghost'] });
  mock.enqueueChat(2, { content: '# Author Intent\n\n## Starting Phase\nMara boards the last ferry. The pier is closed.\n\n## Later\nSECRET.' });

  await sessionZero.igniteStory(dir, { premise: 'A ferry.', seedArchive: seed });

  expect(loadDebts(dir).debts.map((d) => [d.debt_id, d.type, d.status, d.entities])).toEqual([
    ['ferry_bond', 'FORWARD_PREREQUISITE', 'OPEN', ['[[entities/mara.md]]']],
    ['later', 'DEFERRED', 'DEFERRED', []],
  ]);
  expect(read(dir, 'reader_taste.md')).toContain('Present tense.');
  const showrunner = read(dir, 'desk_showrunner.md');
  for (const slug of ['ghost', 'mara', 'world']) {
    expect(showrunner).toContain(`[[entities/${slug}.md#Invariants]]`);
    expect(showrunner).toContain(`[[entities/${slug}.md#main/Showrunner]]`);
  }
  for (const link of ['debts.yaml#ferry_bond', 'archives/b/INDEX.md', 'archives/b/sections/004_timeline.md']) {
    expect(showrunner).toContain(`[[${link}]]`);
  }
  expect(read(dir, 'desk_stage.md')).toBe('# Desk: Stage\n\n- [[entities/mara.md#Invariants]]\n- [[entities/mara.md#main/Stage]]\n- [[entities/world.md#Invariants]]\n- [[entities/world.md#main/Stage]]\n');
  const unit = parseUnitMarkdown('unit_00.md', read(dir, 'units/unit_00.md'));
  expect(unit.frontmatter).toMatchObject({ strand: 'main', meaning: 'Story opens: Mara boards the last ferry.' });
  expect(unit.body).not.toContain('SECRET');
  expect(renderGenesisUnit('# Author Intent\n\n## Starting Phase\nMara boards the last ferry. The pier is closed.'))
    .toBe(read(dir, 'units/unit_00.md'));
});

it.each([
  { name: 'file content', onDisk: '# Reader Taste\n\nMine.\n', readerTaste: undefined },
  { name: 'readerTaste input', onDisk: '# Reader Taste\n\n', readerTaste: 'Mine.' },
])('preserves user reader taste from $name', async ({ onDisk, readerTaste }) => {
  const { dir, sessionZero } = setup();
  writeTextNormalized(path.join(dir, 'reader_taste.md'), onDisk);
  mock.genesis.threads = () => JSON.stringify({ debts: [], extracted_reader_taste: 'Model taste.' });
  mock.enqueueChat(2, { content: '# Author Intent\n\nMara waits.' });
  await sessionZero.igniteStory(dir, { premise: 'A watch.', readerTaste });
  expect(read(dir, 'reader_taste.md')).toBe('# Reader Taste\n\nMine.\n');
});

it('warns, without blocking, when a unit carries entity headings', () => {
  const { dir } = setup();
  writeTextNormalized(path.join(dir, 'units', 'unit_01.md'), '---\nstrand: main\nmeaning: x\n---\n## Invariants\n- y\n### Stage\n');
  const result = lintRepo(dir);
  expect(result.ok).toBe(true);
  expect(result.warnings.map((w) => w.code)).toContain('UNIT_ENTITY_HEADING');
});
