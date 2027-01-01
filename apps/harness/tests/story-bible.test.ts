import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, LlamaError, SlotScheduler } from '@story-harness/llm';
import { countTokens, initStoryRepo, readTextNormalized, runGit, writeTextNormalized, readRepoId } from '@story-harness/repo';
import { createHarnessServer } from '../src/server.ts';
import { SessionZeroService, Slot2Service, isValidAuthorIntent, validateGenesisBootstrap, splitLongMarkdownArchive } from '../src/index.ts';
import { entityBlock, routeAll, startMockCycleServer, type MockCycleServer } from './mockCycleServer.ts';

const mock: MockCycleServer = startMockCycleServer();
const tempDirs: string[] = [];
function tempDir(): string { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-bible-test-')); tempDirs.push(dir); return dir; }
afterEach(() => { mock.reset(); while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

it('ingests an uploaded Story Bible before author intent and extracts its canon', async () => {
  const repoDir = tempDir();
  const bibleText = '# The Harbor Bible\n\nElena is a courier. Pier 09 is under permanent quarantine. The seal-maker is revealed at the third harbor visit.\n';
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2Service = new Slot2Service({ client, scheduler, archiveCacheDir: tempDir() });
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service });
  mock.genesis.route = (user) => routeAll(user, 'elena', 'pier_09');
  mock.genesis.distill = () => 'FACT|Elena is a courier.\nFACT|Now: Pier 09 is quarantined.';
  mock.genesis.threads = () => JSON.stringify({
    debts: [{ debt_id: 'reveal_seal_maker', type: 'FORWARD_PREREQUISITE', summary: 'Reveal the seal-maker at the third harbor visit.', entities: ['elena'] }],
    extracted_reader_taste: '',
  });

  let authorIntentPrompt = '';
  let intentSystemPrompt = '';
  mock.enqueueChat(2, {
    content: '# Author Intent\n\nPreserve Elena, the quarantine, and the third-visit reveal.\n',
    onReceive: (body) => {
      const messages = body.messages as Array<{ role: string; content?: string }>;
      intentSystemPrompt = String(messages[0]?.content ?? '');
      authorIntentPrompt = String(messages.at(-1)?.content ?? '');
    },
  });

  const result = await sessionZero.igniteStory(repoDir, {
    premise: '',
    narrativeProfile: { preferred_cycle: 'A' },
    seedArchive: { sourceName: 'story_bible.md', type: 'md', bibleText },
    gitAuthor: { name: 'Bible Test', email: 'bible@example.test' },
  });

  // Intent sees the premise and archive only; nothing is seeded before T0 is chosen.
  for (const fact of ['archives/story_bible_md/INDEX.md', 'archives/story_bible_md/story_bible.md', 'Elena is a courier']) {
    expect(authorIntentPrompt).toContain(fact);
  }
  expect(authorIntentPrompt).not.toContain('entities/elena.md');
  expect(intentSystemPrompt).toContain('pure text synthesis');
  expect(result.authorIntent).toContain('third-visit reveal');
  expect(readTextNormalized(path.join(repoDir, 'debts.yaml'))).toContain('FORWARD_PREREQUISITE');
  expect(readTextNormalized(path.join(repoDir, 'desk_showrunner.md'))).toContain('[[debts.yaml#reveal_seal_maker]]');
  expect(readTextNormalized(path.join(repoDir, 'desk_stage.md'))).toContain('[[entities/pier_09.md#main/Stage]]');
  expect(runGit(repoDir, ['tag', '--list']).stdout).toContain('unit_00');
}, 20000);

it('retries invalid author intent without caching placeholders and strips a Runtime Meter footer', async () => {
  const repoDir = tempDir();
  const stateDir = tempDir();
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2Service = new Slot2Service({ client, scheduler, archiveCacheDir: tempDir() });
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service, stateDir });
  const runtimePath = path.join(stateDir, `${path.basename(repoDir)}.json`);
  initStoryRepo(repoDir);
  writeTextNormalized(runtimePath, JSON.stringify({ repoId: readRepoId(repoDir), ignition: { intent_done: false } }));
  let retryPrompt = '';
  mock.enqueueChat(2, { content: '# Author Intent\n\n[pending without colon]\n' });
  mock.enqueueChat(2, {
    content: '# Author Intent\n\n[PENDING: canon]\n',
    onReceive: (body) => {
      const messages = body.messages as Array<{ role: string; content?: string }>;
      retryPrompt = String(messages.at(-1)?.content ?? '');
    },
  });
  await expect(sessionZero.igniteStory(repoDir, { premise: 'A lighthouse mystery.' }))
    .rejects.toThrow('after one retry');
  expect(retryPrompt).toContain('Correction: return a non-empty, concrete author_intent.md');
  expect(JSON.parse(readTextNormalized(runtimePath)).ignition.intent_done).toBe(false);
  expect(readTextNormalized(path.join(repoDir, 'author_intent.md'))).not.toContain('[PENDING:');

  mock.enqueueChat(2, {
    content: '# Author Intent\n\nA keeper investigates a vanished signal.\n\n---\n**Runtime Meter:**\nstep=2 ctx=400/4096',
  });
  const result = await sessionZero.igniteStory(repoDir, { premise: 'A lighthouse mystery.' });
  expect(result.authorIntent).toContain('vanished signal');
  expect(result.authorIntent).not.toContain('Runtime Meter:');
  expect(readTextNormalized(path.join(repoDir, 'author_intent.md'))).not.toContain('Runtime Meter:');
  expect(JSON.parse(readTextNormalized(runtimePath)).ignition.intent_done).toBe(true);

  const startMeterRepo = tempDir();
  let startMeterRetry = '';
  mock.enqueueChat(2, { content: 'Runtime Meter: step=1 ctx=200/4096' });
  mock.enqueueChat(2, {
    content: '# Author Intent\n\nThe keeper traces the vanished signal.',
    onReceive: (body) => {
      const messages = body.messages as Array<{ role: string; content?: string }>;
      startMeterRetry = String(messages.at(-1)?.content ?? '');
    },
  });
  const startMeterResult = await sessionZero.igniteStory(startMeterRepo, { premise: 'A lighthouse mystery.' });
  expect(startMeterRetry).toContain('Correction: return a non-empty, concrete author_intent.md');
  expect(startMeterResult.authorIntent).toContain('traces the vanished signal');
}, 20000);

it('rejects bare headings and Runtime Meter-only author intent bodies', () => {
  expect(isValidAuthorIntent('# Author Intent\n')).toBe(false);
  expect(isValidAuthorIntent('# Author Intent\n\n**Runtime Meter:**\nContext: 0')).toBe(false);
});

it('validates parser-sensitive invariants and Stage content on genesis bootstrap', () => {
  const repoDir = tempDir();
  initStoryRepo(repoDir);
  writeTextNormalized(path.join(repoDir, 'author_intent.md'), '# Author Intent\n\nElena enters the harbor conflict.');
  writeTextNormalized(path.join(repoDir, 'entities', 'elena.md'), `---
kind: person
status: active
---
# Invariants
- Wrong heading level.
## Epoch: main
### Showrunner
- Seeking the sealed ledger.
### Stage
`);
  writeTextNormalized(path.join(repoDir, 'desk_stage.md'), '# Desk: Stage\n- [[entities/elena.md#main/Stage]]\n');

  const issues = validateGenesisBootstrap(repoDir);
  expect(issues.join('\n')).toContain('H2 ## Invariants');
  expect(issues.join('\n')).toContain('non-empty ### Stage');
  expect(issues.join('\n')).toContain('#Invariants');

  writeTextNormalized(path.join(repoDir, 'entities', 'elena.md'), `---
kind: person
status: active
---
## Invariants
- Hazel eyes.
## Epoch: main
### Showrunner
- Seeking the sealed ledger.
### Stage
- Soaked coat; clipped speech.
`);
  writeTextNormalized(path.join(repoDir, 'desk_stage.md'), '# Desk: Stage\n- [[entities/elena.md#Invariants]]\n- [[entities/elena.md#main/Stage]]\n');
  expect(validateGenesisBootstrap(repoDir)).toEqual([]);
});

const PHASES = ['## Theme', 'SECTION_THEME_FACT', '## Timeline', ...Array.from({ length: 4 }, (_, i) => `### Phase ${i + 1} ${'fact '.repeat(260)}`)];

async function intentRun(nCtx: number, picks: string[]) {
  const repoDir = tempDir();
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  client.fetchProps = async () => ({ nCtx, totalSlots: 1, source: 'props' });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2Service = new Slot2Service({ client, scheduler, archiveCacheDir: tempDir() });
  slot2Service.ingestArchive = async (targetDir) => {
    const archiveDir = path.join(targetDir, 'archives', 'bible');
    writeTextNormalized(path.join(archiveDir, 'INDEX.md'), '# Archive INDEX\n- [A](./sections/001_a.md)\n- [B](./sections/002_b.md)\n');
    writeTextNormalized(path.join(archiveDir, 'sections', '001_a.md'), `${PHASES.join('\n')}\n`);
    writeTextNormalized(path.join(archiveDir, 'sections', '002_b.md'), 'SECTION_PREMISE_FACT\n');
    return { archiveDir: 'archives/bible', indexPath: 'archives/bible/INDEX.md' };
  };
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service });
  let selectorCalls = 0;
  mock.genesis.route = (user) => routeAll(user, 'meta');
  mock.genesis.select = () => { selectorCalls++; return JSON.stringify({ sections: picks }); };
  let intentPrompt = '';
  mock.enqueueChat(2, {
    content: '# Author Intent\n\nThe keeper waits.',
    onReceive: (body) => { intentPrompt = String((body.messages as Array<{ content?: string }>).at(-1)?.content ?? ''); },
  });
  // No section yields a claim, so entities fall back to author_intent.md.
  mock.genesis.entities = () => entityBlock('mara');
  await sessionZero.igniteStory(repoDir, { premise: 'A lighthouse mystery.', forceChunked: true, seedArchive: { sourceName: 'bible', type: 'md' } });
  return { intentPrompt, selectorCalls };
}

it('passes a fitting archive in document order without a selector call', async () => {
  const { intentPrompt, selectorCalls } = await intentRun(16384, []);
  expect(selectorCalls).toBe(0);
  expect(intentPrompt.indexOf('SECTION_THEME_FACT')).toBeGreaterThan(0);
  expect(intentPrompt.indexOf('SECTION_THEME_FACT')).toBeLessThan(intentPrompt.indexOf('SECTION_PREMISE_FACT'));
}, 20000);

it('asks the selector when the archive exceeds the budget and drops unknown paths', async () => {
  const { intentPrompt, selectorCalls } = await intentRun(1024, ['archives/bible/sections/002_b.md', 'archives/bible/sections/999.md']);
  expect(selectorCalls).toBe(1);
  expect(intentPrompt).toContain('SECTION_PREMISE_FACT');
  expect(intentPrompt).not.toContain('SECTION_THEME_FACT');
}, 20000);

it('repairs a pre-existing draft entity that lacks a Stage subsection', async () => {
  const repoDir = tempDir();
  initStoryRepo(repoDir);
  writeTextNormalized(path.join(repoDir, 'entities', 'elena.md'), '---\nkind: person\nstatus: active\n---\n## Invariants\n- A courier.\n## Epoch: Opening\n### Showrunner\n- Seeking a signal.\n');
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service: new Slot2Service({ client, scheduler }) });
  const repair = `printf -- '### Stage\\n- Weathered coat.\\n' >> entities/elena.md
printf '# Desk: Stage\\n- [[entities/elena.md#Invariants]]\\n- [[entities/elena.md#Opening/Stage]]\\n' > desk_stage.md`;
  let repairTask = '';
  mock.enqueueChat(2, { content: '# Author Intent\n\nThe keeper follows the signal to the inlet.' });
  mock.enqueueChat(2, {
    tool_calls: [{ id: 'repair', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: repair }) } }],
    finish_reason: 'tool_calls',
    onReceive: (body) => {
      repairTask = String((body.messages as Array<{ role: string; content?: string }>).find((m) => m.role === 'user')?.content ?? '');
    },
  });

  await sessionZero.igniteStory(repoDir, { premise: 'A keeper follows a signal.' });
  expect(repairTask).toContain('must contain non-empty ### Stage');
  expect(readTextNormalized(path.join(repoDir, 'desk_stage.md'))).toContain('entities/elena.md#Opening/Stage');
  expect(runGit(repoDir, ['tag', '--list']).stdout).toContain('unit_00');
}, 20000);

it('copies Story Bible Markdown from either a single file or a directory into the archive', async () => {
  const repoDir = tempDir(); initStoryRepo(repoDir);
  const sourceDir = path.join(repoDir, 'sources'); fs.mkdirSync(sourceDir, { recursive: true });
  writeTextNormalized(path.join(sourceDir, 'bible.md'), '# File Bible\n\nA lighthouse watches the inlet.\n');
  writeTextNormalized(path.join(sourceDir, 'characters.md'), '# Characters\n\nMara is the keeper.\n');
  const service = new Slot2Service({ client: new LlamaClient({ baseUrl: mock.baseUrl }), scheduler: new SlotScheduler({ maxConcurrentActive: 2 }), archiveCacheDir: path.join(repoDir, '.archive-cache') });
  await service.ingestArchive(repoDir, { sourcePathOrUrl: path.join(sourceDir, 'bible.md'), sourceName: 'single_file', type: 'md' });
  await service.ingestArchive(repoDir, { sourcePathOrUrl: sourceDir, sourceName: 'directory', type: 'md' });
  expect(readTextNormalized(path.join(repoDir, 'archives', 'single_file', 'bible.md'))).toContain('lighthouse');
  expect(readTextNormalized(path.join(repoDir, 'archives', 'directory', 'characters.md'))).toContain('Mara');
}, 20000);

it('does not abort archive ingestion when the server explicitly lacks slot erase support', async () => {
  const repoDir = tempDir(); initStoryRepo(repoDir);
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  client.eraseSlot = async () => {
    throw new LlamaError(
      '[slot 2] llama-server /slots/2?action=erase (https://myllamaui999.shares.zrok.io/slots/2?action=erase) failed (501): {"error":{"message":"This server does not support slots action. Start it with `--slot-save-path`","type":"not_supported_error"}}',
      {
        slotId: 2,
        endpoint: '/slots/2?action=erase',
        url: 'https://myllamaui999.shares.zrok.io/slots/2?action=erase',
        status: 501,
        bodySnippet: '{"error":{"message":"This server does not support slots action. Start it with `--slot-save-path`","type":"not_supported_error"}}',
      },
    );
  };
  const service = new Slot2Service({ client, scheduler: new SlotScheduler({ maxConcurrentActive: 2 }), archiveCacheDir: path.join(repoDir, '.archive-cache') });
  await service.ingestArchive(repoDir, { sourceName: 'archive', type: 'md', bibleText: '# Bible\n' });
  const result = await service.seedArchiveEntities(repoDir);
  expect(result.erasedSlot).toBeNull();
}, 15000);

it('accepts uploaded bibleText through POST /api/stories when the premise is empty', async () => {
  const root = tempDir();
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot: path.join(root, 'stories'), stateDir: path.join(root, 'state'), client, scheduler });
  mock.enqueueChat(2, { content: '# Author Intent\n\nA coastal mystery centered on Mara.\n' });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/stories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'uploaded_bible', premise: '',
        narrative_profile: { delivery_scope: 'chapter', preferred_cycle: 'A', agency_lock: true, strict_engine_authority: false },
        seedArchive: { type: 'md', sourceName: 'browser-bible.md', bibleText: '# Harbor Bible\n\nMara keeps the lighthouse.\n' },
      }),
    });
    expect(response.status).toBe(201);
    const created = await response.json() as { id: string; repoDir: string };
    expect(created.id).toBe('uploaded_bible');
    expect(readTextNormalized(path.join(created.repoDir, 'archives', 'browser_bible_md', 'browser-bible.md'))).toContain('Mara keeps the lighthouse');
  } finally { server.stop(true); }
}, 20000);

it('streams ignition phases, Slot 2 progress, intent tokens, ready state, and handles client aborts', async () => {
  const root = tempDir();
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot: path.join(root, 'stories'), stateDir: path.join(root, 'state'), client, scheduler });
  mock.enqueueChat(2, { content: '# Author Intent\n\nKeep the harbor mystery.' });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/stories?stream=1`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ id: 'streamed_bible', premise: '', seedArchive: { type: 'md', sourceName: 'story_bible', bibleText: '# Harbor Bible\n\nMara guards the harbor.' } }),
    });
    const streamText = await response.text();
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(streamText).toContain('event: phase');
    expect(streamText).toContain('splitting_bible');
    expect(streamText).toContain('ingesting_canon');
    expect(streamText).toContain('event: progress');
    expect(streamText).toContain('step_start');
    expect(streamText).toContain('event: token');
    expect(streamText).toContain('Author Intent');
    expect(streamText).toContain('event: ready');
    expect(streamText).toContain('streamed_bible');

    mock.enqueueChat(2, { content: 'Slow response.', delayMs: 1000 });
    const abort = new AbortController();
    const pending = fetch(`http://127.0.0.1:${server.port}/api/stories?stream=1`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ id: 'cancelled_ignition', premise: 'A short test.' }), signal: abort.signal,
    });
    const abortResponse = await pending;
    const reader = abortResponse.body!.getReader();
    await reader.read();
    const nextRead = reader.read();
    abort.abort();
    await expect(nextRead).rejects.toMatchObject({ name: 'AbortError' });
    await reader.cancel().catch(() => undefined);
    expect(abort.signal.aborted).toBe(true);
  } finally { server.stop(true); }
}, 20000);

it('splits a 500-line Bible deterministically and seeds it one section at a time', async () => {
  const repoDir = tempDir(); initStoryRepo(repoDir);
  fs.appendFileSync(path.join(repoDir, '.git', 'config'), '\n[user]\n\tname = Section Test\n\temail = sections@example.test\n', 'utf8');
  runGit(repoDir, ['add', '-A']); runGit(repoDir, ['commit', '-m', 'section test baseline']);
  const sourceDir = path.join(repoDir, 'sources'); fs.mkdirSync(sourceDir, { recursive: true });
  const groups = [
    { heading: 'Characters', subsections: ['Character Facts', 'Relationships'] },
    { heading: 'Locations', subsections: ['Location Facts', 'World Rules'] },
    { heading: 'Planned Setups', subsections: ['Promises', 'Payoffs'] },
  ];
  const bible = ['# Long Story Bible', ...groups.flatMap((group, groupIndex) => [
    `## ${group.heading}`,
    ...group.subsections.flatMap((subheading, subIndex) => [
      `### ${subheading}`,
      ...Array.from({ length: 100 }, (_, line) => `${group.heading} canon fact ${line + 1}: detail ${groupIndex + 1}.${subIndex + 1}.`),
    ]),
  ])].join('\n') + '\n';
  const sourcePath = path.join(sourceDir, 'bible.md'); writeTextNormalized(sourcePath, bible);

  const splitDir = path.join(repoDir, 'preflight_archive'); fs.mkdirSync(splitDir, { recursive: true });
  writeTextNormalized(path.join(splitDir, 'bible.md'), bible);
  const split = splitLongMarkdownArchive(splitDir);
  expect(bible.split('\n').filter(Boolean)).toHaveLength(610);
  expect(readTextNormalized(path.join(splitDir, 'bible.md'))).toBe(bible);
  expect(split.length).toBe(7);
  expect(split.every((section) => section.lineCount <= 150)).toBe(true);
  const toc = readTextNormalized(path.join(splitDir, 'INDEX.md'));
  expect(toc).toContain('sections/002_characters_character_facts.md');
  expect(toc).toMatch(/\d+ lines, ~[\d.]+k? tok \(source: bible\.md\)/);

  const seen: string[] = [];
  mock.genesis.route = (user) => { seen.push(user); return routeAll(user, 'mara'); };
  const service = new Slot2Service({ client: new LlamaClient({ baseUrl: mock.baseUrl }), scheduler: new SlotScheduler({ maxConcurrentActive: 2 }), archiveCacheDir: path.join(repoDir, '.archive-cache') });
  await service.ingestArchive(repoDir, { sourcePathOrUrl: sourcePath, sourceName: 'long_bible', type: 'md' });
  await service.seedArchiveEntities(repoDir);
  // Every line of a section reaches the router, numbered or as a continuation of its block.
  const facts = readTextNormalized(path.join(repoDir, 'archives', 'long_bible', 'sections', '002_characters_character_facts.md')).trim();
  const sent = seen.join('\n').split('\n').map((l) => l.replace(/^\[B\d+\] /, ''));
  for (const line of facts.split('\n').filter((l) => l.startsWith('Characters canon fact'))) {
    expect(sent).toContain(line);
  }
  expect(seen.length).toBeGreaterThan(1);
  expect(readTextNormalized(path.join(repoDir, 'archives', 'long_bible', 'bible.md'))).toBe(bible);
}, 20000);
