import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, lintRepo, loadDebts, parseUnitMarkdown, readRepoId, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { SessionZeroService, Slot2Service } from '../src/index.ts';
import { listAllArchiveSections, renderGenesisUnit, seedEntitiesFromFile } from '../src/genesisSeeding.ts';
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
  // One section per request, so tests can script and count sections.
  const slot2Service = new Slot2Service({ client, scheduler, genesisBatchTokens: 1 });
  return { dir, slot2Service, sessionZero: new SessionZeroService({ client, scheduler, slot2Service }) };
}
const read = (dir: string, file: string) => readTextNormalized(path.join(dir, file));
const BIBLE = ['# Bible', '## Introduction', ...Array(40).fill('intro'), '## Characters', ...Array(40).fill('cast'),
  '## Timeline', ...Array(40).fill('when'), '## Theme', 'mood'].join('\n') + '\n';
const seed = { sourceName: 'b', type: 'md' as const, bibleText: BIBLE };

it('lists every section in document order, including short files beside split ones', async () => {
  const { dir, slot2Service } = setup();
  const source = path.join(dir, 'src_bible');
  fs.mkdirSync(source);
  writeTextNormalized(path.join(source, 'a_cast.md'), '# Cast\nMara.\n');
  writeTextNormalized(path.join(source, 'b_world.md'), `## Timeline\n${'when\n'.repeat(120)}## Theme\nmood\n`);
  await slot2Service.ingestArchive(dir, { sourceName: 'b', type: 'md', sourcePathOrUrl: source });
  expect(listAllArchiveSections(dir).map((s) => s.path.replace('archives/b/', ''))).toEqual([
    'a_cast.md', 'sections/001_timeline.md', 'sections/002_theme.md',
  ]);
});

it('forces source: to the preloaded section, merges repeats and keeps the prompt entity-only', async () => {
  const { dir, slot2Service } = setup();
  mock.genesis.entities = (user) => entityBlock('mara', 'character', user.includes('when') ? 'From the timeline.' : 'From the cast.');
  await slot2Service.ingestArchive(dir, seed);
  await slot2Service.seedArchiveEntities(dir);
  const mara = read(dir, 'entities/mara.md');
  expect(mara).toContain('source: "[[archives/b/sections/001_b_introduction.md]]"');
  expect(mara).not.toContain('archives/wrong');
  expect(mara).toContain('- From the cast.\n- From the timeline.');
  expect(lintRepo(dir).errors).toEqual([]);
  for (const forbidden of ['meaning:', 'debts.yaml', 'desk_', 'unit_00']) expect(loadPrompt('genesis_entities')).not.toContain(forbidden);
  expect(loadPrompt('genesis_entities').length).toBeLessThan(1450);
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
  mock.genesis.desks = () => JSON.stringify({
    lod0_full: ['mara'], lod1_invariants: ['mara', 'world', 'nobody'], lod2_index_only: ['ghost'],
    showrunner_archives: ['archives/b/sections/004_timeline.md', 'archives/b/missing.md', '../secret.md', 'archives/b/INDEX.md'],
  });
  mock.enqueueChat(2, { content: '# Author Intent\n\n## Starting Phase\nMara boards the last ferry. The pier is closed.\n\n## Later\nSECRET.' });

  await sessionZero.igniteStory(dir, { premise: 'A ferry.', seedArchive: seed });

  expect(loadDebts(dir).debts.map((d) => [d.debt_id, d.type, d.status, d.entities])).toEqual([
    ['ferry_bond', 'FORWARD_PREREQUISITE', 'OPEN', ['[[entities/mara.md]]']],
    ['later', 'DEFERRED', 'DEFERRED', []],
  ]);
  expect(read(dir, 'reader_taste.md')).toContain('Present tense.');
  const showrunner = read(dir, 'desk_showrunner.md');
  expect(showrunner).not.toContain('entities/ghost.md#');
  expect(read(dir, 'entities/ghost.md')).toContain('## Invariants');
  for (const slug of ['mara', 'world']) {
    expect(showrunner).toContain(`[[entities/${slug}.md#Invariants]]`);
    expect(showrunner).toContain(`[[entities/${slug}.md#main/Showrunner]]`);
  }
  for (const link of ['debts.yaml#ferry_bond', 'archives/b/sections/004_timeline.md']) {
    expect(showrunner).toContain(`[[${link}]]`);
  }
  for (const link of ['INDEX.md', 'missing.md', 'secret.md']) expect(showrunner).not.toContain(link);
  expect(read(dir, 'desk_stage.md')).toBe('# Desk: Stage\n\n- [[entities/mara.md#Invariants]]\n- [[entities/mara.md#main/Stage]]\n- [[entities/world.md#Invariants]]\n');
  const unit = parseUnitMarkdown('unit_00.md', read(dir, 'units/unit_00.md'));
  expect(unit.frontmatter).toMatchObject({ strand: 'main', meaning: 'Story opens.' });
  expect(unit.body.trim()).toBe('');
  expect(renderGenesisUnit('# Author Intent\n\nMara.')).toBe(read(dir, 'units/unit_00.md'));
  for (const intent of [
    '## T0\nHIDDEN\n## Core Premise\n\nA ferry clerk must flee.\n\n**Primary Conflicts**\n\n* SECRET',
    '**Core Premise**\nA ferry clerk must flee.\n**Primary Conflicts**\nSECRET',
    '**Core Premise:** A ferry clerk must flee.\n\nPrimary Conflicts\nSECRET',
    'Core Premise:\nA ferry clerk must flee.\n- SECRET',
  ]) {
    expect(parseUnitMarkdown('unit_00.md', renderGenesisUnit(intent)).body.trim()).toBe('A ferry clerk must flee.');
  }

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

it('conditions seeding on T0, anchors fresh sessions after the commit and wipes orphaned state', async () => {
  const { dir } = setup();
  fs.rmSync(dir, { recursive: true, force: true });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genesis-state-'));
  dirs.push(stateDir);
  const id = path.basename(dir);
  const stateFile = path.join(stateDir, `${id}.json`);
  writeTextNormalized(stateFile, JSON.stringify({ repoId: 'gone', slot1Messages: ['STALE'], ignition: { intent_done: true, bootstrap_done: true } }));
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service: new Slot2Service({ client, scheduler }), stateDir });
  const seen: Record<string, string> = {};
  mock.genesis.entities = (user) => { seen.entities = user; return [entityBlock('mara'), entityBlock('ghost')].join('\n'); };
  mock.genesis.threads = (user) => { seen.threads = user; return JSON.stringify({ debts: [], extracted_reader_taste: '' }); };
  mock.genesis.desks = () => JSON.stringify({ lod0_full: ['mara'], lod1_invariants: [], lod2_index_only: [] });
  mock.enqueueChat(2, { content: '# Author Intent\n\n## T0\n### Established Prior State\n\nThe pier burned.\n### Active Right Now\n\nMara boards the ferry.\n\n## Premise\nOUTSIDE_ANCHOR' });

  await sessionZero.igniteStory(dir, { premise: 'A ferry.', gitAuthor: { name: 'T', email: 't@example.test' } });

  expect(seen.entities).toContain('T0 anchor:\n## T0');
  expect(seen.entities!.slice(0, seen.entities!.indexOf('SOURCE:'))).not.toContain('OUTSIDE_ANCHOR');
  expect(seen.threads).toContain('Mara boards the ferry.');
  expect(seen.threads).toContain('# Entity Index');
  expect(read(dir, 'desk_stage.md')).not.toContain('ghost');
  expect(read(dir, 'units/unit_00.md')).not.toContain('Mara');
  const state = JSON.parse(readTextNormalized(stateFile));
  const repoId = readRepoId(dir)!;
  expect(state.repoId).toBe(repoId);
  expect(state.slot1Messages).toHaveLength(3);
  expect(state.checkpoints.unit_00).toBeDefined();
  expect(JSON.parse(readTextNormalized(path.join(stateDir, `${id}.slot0.json`)))).toMatchObject({ repoId, messages: [] });
}, 20000);

it('resumes paused entity seeding without repeating intent or finished sections', async () => {
  const { dir, slot2Service } = setup();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genesis-state-'));
  dirs.push(stateDir);
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service, stateDir });
  let calls = 0;
  // Sections that yield nothing must still count as done.
  mock.genesis.entities = () => { calls++; return 'NONE'; };
  mock.enqueueChat(2, { content: '# Author Intent\n\nMara waits.' });
  await expect(sessionZero.igniteStory(dir, { premise: 'A watch.', seedArchive: seed, ingestMaxSteps: 1 })).rejects.toThrow('maxSteps (1)');
  expect(calls).toBe(1);
  const total = listAllArchiveSections(dir).length;
  mock.genesis.entities = (user) => { calls++; return user.includes('(none: omit') ? entityBlock('mara') : 'NONE'; };
  // The server's resume can rename the source; the chunked archive must not be duplicated.
  await sessionZero.igniteStory(dir, { premise: 'A watch.', seedArchive: { ...seed, sourceName: 'story_bible' }, ingestAction: 'continue', ingestCompleted: false, ingestMaxSteps: total });
  expect(fs.readdirSync(path.join(dir, 'archives'))).toEqual(['b']);
  // Each section once, then the author_intent.md fallback.
  expect(calls).toBe(total + 1);
}, 20000);

const seedContext = () => ({ client: new LlamaClient({ baseUrl: mock.baseUrl }), scheduler: new SlotScheduler({ maxConcurrentActive: 2 }) });

it('keeps valid siblings when a retry repairs, omits or refuses blocks', async () => {
  const block = (slug: string, body: string) => `=== FILE: entities/${slug}.md ===\n---\nkind: character\n---\n${body}`;
  for (const [second, repaired] of [[block('mara', '## Invariants\n- Repaired.'), true], ['NONE', false]] as const) {
    const { dir } = setup();
    const ctx = seedContext();
    writeTextNormalized(path.join(dir, 'section.md'), 'text\n');
    let calls = 0;
    mock.genesis.entities = () => calls++ === 0
      ? `${block('door', '## Invariants\n- Old oak.')}\n${block('mara', '## Invariants\n### Stage\n- Waiting.')}`
      : second;
    await seedEntitiesFromFile(ctx, dir, 'section.md', new Set());
    expect(calls).toBe(2);
    expect(read(dir, 'entities/door.md')).toContain('- Old oak.');
    expect(read(dir, 'entities/mara.md')).toContain('- Waiting.');
    expect(read(dir, 'entities/mara.md').includes('- Repaired.')).toBe(repaired);
  }
});

it('accepts a missing Epoch heading without retrying, and drops placeholders and repeats', async () => {
  const { dir } = setup();
  const ctx = seedContext();
  writeTextNormalized(path.join(dir, 'section.md'), 'text\n');
  let calls = 0;
  mock.genesis.entities = () => {
    calls++;
    return ['=== FILE: entities/mara.md ===', '## Invariants', '- Tall.', '-  tall.', '* TALL.', '- None stated.', '- N/A', '- ""', '- ', 'None.',
      '- None of the doors open for her.', '- Left hand:', '  - scarred', '- Right hand:', '  - scarred', '### Stage', '- (None)', '- Waiting.'].join('\n');
  };
  await seedEntitiesFromFile(ctx, dir, 'section.md', new Set());
  expect(calls).toBe(1);
  expect(read(dir, 'entities/mara.md').split('## Invariants\n')[1]).toBe([
    '- Tall.', '- None of the doors open for her.', '- Left hand:', '  - scarred', '- Right hand:', '  - scarred',
    '## Epoch: main', '### Showrunner', '### Stage', '- Waiting.', '',
  ].join('\n'));
});
