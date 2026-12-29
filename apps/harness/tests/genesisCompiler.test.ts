import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { countTokens, expandDesk, initStoryRepo, lintRepo, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { SessionZeroService, Slot1Session, Slot2Service } from '../src/index.ts';
import { preserveIntentSections } from '../src/authorIntent.ts';
import { emptyBrief, projectClaimBatch, routeClaims, trimSummaryAtBoundary, validateClaimPartition, writeSeededDesks } from '../src/genesisSeeding.ts';
import { echoReduce, mapReply, startMockCycleServer, type MockClaim } from './mockCycleServer.ts';

const mock = startMockCycleServer();
const dirs: string[] = [];
afterEach(() => { mock.reset(); while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

const INTENT = `# Author Intent

## T0
Elias opens the inn's first night.

## Core Premise
An innkeeper opens his doors.

**Primary Conflicts**
Elias against the ledger.

**Planned Phase Roadmap**
[P5] The winter. [P7] The second inn.

**Non-negotiable Canon Boundaries**
- The ledger cannot lie.
- Kethra never sleeps.`;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compiler-test-'));
  dirs.push(dir);
  initStoryRepo(dir);
  fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[user]\n\tname = T\n\temail = t@example.test\n');
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2Service = new Slot2Service({ client, scheduler, archiveCacheDir: path.join(dir, '.archive-cache') });
  return { dir, client, scheduler, slot2Service, sessionZero: new SessionZeroService({ client, scheduler, slot2Service }) };
}
const read = (dir: string, file: string) => readTextNormalized(path.join(dir, file));

/** The two sections repeat each other, as the bug report's bible did. */
const CLAIMS: MockClaim[] = [
  [['elias'], 'Elias is left-handed.'],
  [['the_ledger'], 'The ledger records every debt.'],
  [['ledger'], 'the ledger records every debt.'],
  [['elias'], '[P7] Elias starts drinking and opens a second inn.', 'FACT'],
  [['elias'], 'Maybe Elias had a twin? Not decided.', 'IDEA'],
  [['elias'], 'Elias once burned a ledger page.', 'SECRET'],
  [['kethra', 'world'], 'Kethra believes the inn is cursed.', 'BELIEF'],
  [[], 'Nobody knows who built the inn.'],
  [[], 'Write in close third person.', 'CRAFT'],
];

async function ignite(premise = 'An inn.') {
  const env = setup();
  mock.genesis.brief = () => JSON.stringify({
    entity_kinds: ['character', 'item', 'setting'], time_scheme: 'phases', epistemic_cues: '',
    seed_entities: [{ slug: 'elias', kind: 'character' }, { slug: 'the_ledger', kind: 'item' }],
  });
  mock.genesis.map = () => mapReply(CLAIMS);
  mock.genesis.project = () => JSON.stringify({
    t0_state: 'Opening night at the inn.',
    established_prior_and_now: ['[P1] Opening night'],
    deferred_after_t0: ['[P7]'],
    excluded_by_premise: [],
    projection_notes: 'Linear phases.',
  });
  mock.genesis.project_claims = (user) => {
    const active_ids: number[] = [];
    const deferred_ids: number[] = [];
    for (const m of user.matchAll(/^\[(\d+)\] \[[A-Z]+\] (.+)$/gm)) {
      const id = Number(m[1]);
      if (m[2]!.includes('[P7]')) deferred_ids.push(id);
      else active_ids.push(id);
    }
    return JSON.stringify({ active_ids, deferred_ids, excluded_ids: [] });
  };
  mock.enqueueChat(2, { content: INTENT });
  const bibleText = ['# Bible', '## Cast', ...Array(60).fill('cast'), '## Arcs', ...Array(60).fill('later')].join('\n');
  await env.sessionZero.igniteStory(env.dir, { premise, seedArchive: { sourceName: 'bible', type: 'md', bibleText } });
  return env;
}

const publicPart = (text: string) => text.replace(/### Showrunner[\s\S]*?(?=### Stage)/, '');

it('keeps FUTURE, IDEA, SECRET and BELIEF out of Invariants, Stage and everything Slot 0 reads', async () => {
  const reduced: string[] = [];
  mock.genesis.reduce = (user) => { reduced.push(user); return echoReduce(user); };
  const { dir } = await ignite();

  // The request that writes Invariants/Stage never even sees withheld claims.
  for (const user of reduced.filter((u) => u.includes('Sections: Invariants, Stage'))) {
    expect(user).not.toMatch(/P7|drinking|second inn|twin|burned|cursed/);
  }
  const stage = expandDesk(dir, 'desk_stage.md').expandedText;
  expect(stage).toContain('Elias is left-handed.');
  expect(stage).not.toMatch(/P7|drinking|second inn|twin|burned|cursed/);
  for (const name of ['elias', 'kethra', 'the_ledger', 'world']) {
    expect(publicPart(read(dir, `entities/${name}.md`))).not.toMatch(/P7|drinking|second inn|twin|burned|cursed/);
  }
  const elias = read(dir, 'entities/elias.md');
  expect(elias).toContain('[P7] Elias starts drinking');
  expect(elias).not.toContain('twin');
  expect(read(dir, 'entities/kethra.md')).toContain('Kethra believes');
  expect(read(dir, 'entities/world.md')).not.toContain('cursed');
  // Nothing about Kethra is open at T0, so she stays off the stage desk.
  expect(read(dir, 'desk_stage.md')).not.toContain('kethra');
});

it('writes one file per entity with no repeated facts', async () => {
  const { dir } = await ignite();
  const files = fs.readdirSync(path.join(dir, 'entities')).filter((f) => f !== 'INDEX.md').sort();
  expect(files).toEqual(['elias.md', 'kethra.md', 'the_ledger.md', 'world.md']);
  expect(read(dir, 'entities/the_ledger.md').match(/records every debt/gi)).toHaveLength(1);
  expect(read(dir, 'archives/bible/INDEX.md')).toContain('{elias, kethra, the_ledger, world}');
  expect(lintRepo(dir).errors).toEqual([]);
});

it('drops a later phase marker that a reduce reply invents for Stage', async () => {
  mock.genesis.reduce = (user) => user.includes('Sections: Showrunner') ? echoReduce(user)
    : JSON.stringify({ kind: 'character', invariants: ['Tall.', '[P7] Drinks.'], stage: ['Waiting.'] });
  const { dir } = await ignite();
  expect(read(dir, 'entities/elias.md')).not.toContain('[P7] Drinks.');
});

it('normalizes articles and plurals, preferring the seed slug', () => {
  const ir = JSON.parse(mapReply([[['ledger'], 'a'], [['the_ledgers'], 'b'], [['the_cellar'], 'c'], [['cellars'], 'd']]));
  const brief = { ...emptyBrief(), seed_entities: [{ slug: 'the_ledger', kind: 'item' }] };
  expect([...routeClaims([['s', ir]], brief).buckets.keys()].sort()).toEqual(['cellar', 'the_ledger']);
});

it('omitOverflow drops archive pointers first and keeps entities and debts; off by default', () => {
  const { dir } = setup();
  writeTextNormalized(path.join(dir, 'entities', 'mara.md'), '---\nkind: character\n---\n## Invariants\n- A keeper.\n');
  writeTextNormalized(path.join(dir, 'debts.yaml'), 'debts:\n  - debt_id: toll\n    type: DEFERRED\n    summary: The toll is due.\n    entities: []\n    status: DEFERRED\n    created_unit: unit_00\n');
  writeTextNormalized(path.join(dir, 'archives', 'b', 'big.md'), `${'harbor '.repeat(2000)}\n`);
  writeTextNormalized(path.join(dir, 'desk_showrunner.md'), '- [[archives/b/big.md]]\n- [[entities/mara.md#Invariants]]\n- [[debts.yaml#toll]]\n');

  const plain = expandDesk(dir, 'desk_showrunner.md', 300);
  expect([plain.ok, plain.overBudget, plain.items.length, plain.omitted.length]).toEqual([false, true, 3, 0]);
  expect(plain.diagnostic).toContain('exceeds token budget');

  const trimmed = expandDesk(dir, 'desk_showrunner.md', { budgetTokens: 300, omitOverflow: true });
  expect(trimmed.totalTokens).toBeLessThanOrEqual(300);
  expect(trimmed.overBudget).toBe(true);
  expect(trimmed.diagnostic).toStartWith('[DESK_BUDGET_EXCEEDED]');
  expect(trimmed.omitted.map((i) => i.resolvedPointer)).toEqual(['[[archives/b/big.md]]']);
  expect(trimmed.expandedText).toContain('A keeper.');
  expect(trimmed.expandedText).toContain('The toll is due.');
  expect(trimmed.expandedText).toContain('use consult_assistant:\n- [[archives/b/big.md]]');
  // A stage desk is never trimmed.
  expect(expandDesk(dir, 'desk_showrunner.md', { budgetTokens: 300, omitOverflow: true, audience: 'stage' }).omitted).toEqual([]);
});

it('packs seeded desks within their budgets, demoting before dropping', () => {
  const { dir } = setup();
  for (const slug of ['a', 'b']) {
    writeTextNormalized(path.join(dir, 'entities', `${slug}.md`), `---\nkind: character\n---\n## Invariants\n- ${slug} is tall.\n## Epoch: main\n### Stage\n- ${'waits '.repeat(100)}\n`);
  }
  writeTextNormalized(path.join(dir, 'archives', 'x', 'big.md'), `${'harbor '.repeat(2000)}\n`);
  const fitted = writeSeededDesks(dir, { lod0: ['a', 'b'], lod1: [], showrunnerArchives: ['archives/x/big.md'] }, { showrunner: 200, stage: 180 });
  expect(fitted).toEqual({ lod0: ['a'], lod1: ['b'] });
  expect(expandDesk(dir, 'desk_stage.md', 180).overBudget).toBe(false);
  expect(read(dir, 'desk_showrunner.md')).not.toContain('archives/');
});

it('Slot 1 keeps the archive index visible and does not consolidate after unit_01', async () => {
  const { dir, client, scheduler, slot2Service } = await ignite();
  // A desk far past its budget and a long section list, as in the bug report.
  writeTextNormalized(path.join(dir, 'archives', 'bible', 'huge.md'), `${'harbor '.repeat(9000)}\n`);
  writeTextNormalized(path.join(dir, 'archives', 'bible', 'INDEX.md'), `# Archive INDEX\n${Array.from({ length: 300 }, (_, i) => `- [Section ${i}](./huge.md) — ~9 tok :: ${'detail '.repeat(30)}{elias}`).join('\n')}\n`);
  fs.appendFileSync(path.join(dir, 'desk_showrunner.md'), '- [[archives/bible/huge.md]]\n');
  const slot1 = new Slot1Session({ client, scheduler, slot2Service, repoDir: dir, ctxLimit: 12288, deskShowrunnerBudget: 1843 });
  const anchor = slot1.getMessages()[1]!.content!;
  expect(anchor).toContain('## Sections: archives/bible');
  expect(anchor).toContain('Section 0');
  expect(anchor).toContain('Omitted (token budget); use consult_assistant:\n- [[archives/bible/huge.md]]');
  expect(countTokens(anchor)).toBeLessThan(12288 * 0.75);

  mock.enqueueChat(1, { content: JSON.stringify({ beats: [{ beat_id: 'b1', summary: 'Open.' }] }) });
  await slot1.draftArcBeats();
  mock.enqueueChat(2, { content: JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: ['b1'], hooks_kept: [] }) });
  await slot1.auditAndHarvest('unit_01', 'Prose.', []);
  expect(slot1.shouldConsolidateAct()).toBe(false);
});

it('consolidation keeps ## T0 and the canon boundaries, on Slot 1 with the planning thinking switch', async () => {
  const { dir, client, scheduler, slot2Service } = setup();
  writeTextNormalized(path.join(dir, 'author_intent.md'), `${INTENT}\n`);
  const slot1 = new Slot1Session({ client, scheduler, slot2Service, repoDir: dir, actConsolidateThreshold: 1, toolBudgetTokens: 1024 });
  let body: Record<string, unknown> = {};
  mock.enqueueChat(1, {
    content: '# Author Intent\n\nAct two begins.\n\n**Non-negotiable Canon Boundaries**\n- Softened.',
    onReceive: (b) => { body = b; },
  });
  await slot1.consolidateAct(dir);
  const intent = read(dir, 'author_intent.md');
  expect(intent).toContain('## T0\nElias opens');
  expect(intent).toContain('- The ledger cannot lie.\n- Kethra never sleeps.');
  expect(intent).not.toContain('Softened');
  expect(intent).toContain('Act two begins.');
  expect(body.id_slot).toBe(1);
  expect(body.reasoning_budget_tokens).toBe(512);
  expect(body.chat_template_kwargs).toEqual({ enable_thinking: true });
  expect(body.tools).toBeDefined();
});

it('preserveIntentSections handles heading-style boundaries and a rewritten T0', () => {
  const before = '## T0\nOld.\n\n## Non-negotiable Canon Boundaries\n### World\n- Rule.\n\n## Other\nx';
  const after = preserveIntentSections(before, '## T0\nNew phase.\n\n## Plans\ny');
  expect(after).toContain('New phase.');
  expect(after).not.toContain('Old.');
  expect(after).toContain('## Non-negotiable Canon Boundaries\n### World\n- Rule.');
  expect(after).not.toContain('## Other');
});

it('caches Layer 1 per archive across different Premises and does not invalidate when adding a second archive', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'layer1-cache-'));
  dirs.push(cacheDir);
  const bibleText = '# Bible\n## Cast\nElias keeps the ledger.\n';

  let briefCalls = 0;
  let mapCalls = 0;
  let projectCalls = 0;
  mock.genesis.brief = () => { briefCalls++; return JSON.stringify({ entity_kinds: ['character'], time_scheme: 'phases', epistemic_cues: '', seed_entities: [{ slug: 'elias', kind: 'character' }] }); };
  mock.genesis.map = () => { mapCalls++; return mapReply([[['elias'], 'Elias keeps the ledger.'], [['elias'], '[P7] Elias burns the ledger.']]); };
  mock.genesis.project = () => { projectCalls++; return JSON.stringify({ t0_state: 'Opening night.', established_prior_and_now: ['[P1]'], deferred_after_t0: ['[P7]'], excluded_by_premise: [], projection_notes: '' }); };

  const runWithPremise = async (premise: string, extraArchive = false) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-repo-'));
    dirs.push(dir);
    initStoryRepo(dir);
    fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[user]\n\tname = T\n\temail = t@example.test\n');
    const client = new LlamaClient({ baseUrl: mock.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const slot2Service = new Slot2Service({ client, scheduler, archiveCacheDir: cacheDir });
    const sessionZero = new SessionZeroService({ client, scheduler, slot2Service });
    await slot2Service.ingestArchive(dir, { sourceName: 'bible', type: 'md', bibleText });
    if (extraArchive) {
      await slot2Service.ingestArchive(dir, { sourceName: 'lore', type: 'md', bibleText: '# Lore\n## Rules\nIron rusts.\n' });
    }
    mock.enqueueChat(2, { content: INTENT });
    await sessionZero.igniteStory(dir, { premise });
    return dir;
  };

  await runWithPremise('Premise A: opening night.');
  expect([briefCalls, mapCalls, projectCalls]).toEqual([1, 1, 1]);

  // Second run with different Premise: 0 Brief/Map calls, Layer 2 re-projects.
  await runWithPremise('Premise B: alternate start.');
  expect([briefCalls, mapCalls, projectCalls]).toEqual([1, 1, 2]);

  // Adding a second archive does NOT invalidate the first archive's cache (only the new archive runs Layer 1).
  await runWithPremise('Premise C: with lore.', true);
  expect([briefCalls, mapCalls, projectCalls]).toEqual([2, 2, 3]);
});

it('fails closed to deferred (Call B) on missing/conflicting IDs after one retry and drops excluded_ids', async () => {
  const part = validateClaimPartition(4, {
    active_ids: [0, 1, 99],
    deferred_ids: [1, 2],
    excluded_ids: [],
  });
  expect([...part.active]).toEqual([0]);
  expect([...part.deferred]).toEqual([2]);
  expect(part.unresolved).toEqual([1, 3]);

  const { client, scheduler } = setup();
  let calls = 0;
  mock.genesis.project_claims = () => {
    calls++;
    // First call omits 2 and conflicts on 1; retry resolves 1 to excluded and still omits 2 (idx 1 in retry).
    return calls === 1
      ? JSON.stringify({ active_ids: [0, 1], deferred_ids: [1], excluded_ids: [] })
      : JSON.stringify({ active_ids: [], deferred_ids: [], excluded_ids: [0] });
  };
  const spec = { t0_state: 'Now.', established_prior_and_now: [], deferred_after_t0: [], excluded_by_premise: [], projection_notes: '' };
  const batch = [
    { id: 0, source: 's', claim: { entities: ['elias'], claim: 'Active fact.', tag: 'FACT' as const } },
    { id: 1, source: 's', claim: { entities: ['elias'], claim: 'Excluded fact.', tag: 'FACT' as const } },
    { id: 2, source: 's', claim: { entities: ['elias'], claim: 'Still missing.', tag: 'OVERRIDE' as const } },
  ];
  const res = await projectClaimBatch({ client, scheduler }, spec, batch);
  expect(calls).toBe(2);
  expect(res.active).toEqual([0]);
  expect(res.excluded).toEqual([1]);
  expect(res.deferred).toEqual([2]);
  expect(res.unresolvedFailClosedCount).toBe(1);

  const ir = JSON.parse(mapReply([
    [['elias'], 'Active fact.', 'FACT'],
    [['elias'], 'Excluded fact.', 'FACT'],
    [['elias'], 'Deferred override.', 'OVERRIDE'],
  ]));
  const routed = routeClaims([['s', ir]], emptyBrief(), [], {
    activeIds: new Set([0]),
    excludedIds: new Set([1]),
    deferredIds: new Set([2]),
  });
  const elias = routed.buckets.get('elias')!;
  expect(elias.open.map((c) => c.claim)).toEqual(['Active fact.']);
  expect(elias.withheld.map((c) => c.claim)).toEqual(['Deferred override.']);
});

it('trims multi-chunk INDEX summaries at clause boundaries, never mid-phrase', () => {
  const longSummary = 'Elias keeps the harbor ledger and records every debt; Kethra patrols the northern docks at dusk, watching for smugglers and stray lanterns';
  const trimmed = trimSummaryAtBoundary(longSummary, 16);
  expect(trimmed).toBe('Elias keeps the harbor ledger and records every debt');
  expect(trimmed).not.toContain('watching');
});
