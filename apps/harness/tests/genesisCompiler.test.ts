import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { countTokens, expandDesk, initStoryRepo, lintRepo, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { SessionZeroService, Slot1Session, Slot2Service } from '../src/index.ts';
import { preserveIntentSections } from '../src/authorIntent.ts';
import { emptyBrief, trimSummaryAtBoundary, writeSeededDesks } from '../src/genesisSeeding.ts';
import { dedupeBullets, distill, mergeRoutes, numberBlocks, parseBullets, parseRanges, readRouteSection, sortEntity, type RouteSection } from '../src/genesisPasses.ts';
import { echoDistill, routeAll, sortBullets, startMockCycleServer } from './mockCycleServer.ts';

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
const BIBLE = `# Bible
## Cast
- Elias is left-handed.

- The ledger records every debt.

- [P7] Elias starts drinking and opens a second inn.

- OPEN|Maybe Elias had a twin?

- SECRET|Elias once burned a ledger page.

- BELIEF(kethra)|The inn is cursed.

## Again
- the ledger records every debt.

- Nobody knows who built the inn.

- Write in close third person.
`;

/** Routes each block by what it says. */
function route(user: string): string {
  const reply = (text: string) => {
    const buckets = new Map<string, string[]>();
    for (const [, id, body] of text.matchAll(/^\[(B\d+)\] (.*)$/gm)) {
      const names = /twin/.test(body!) ? ['elias [open]']
        : /third person/.test(body!) ? ['craft']
          : /cursed/.test(body!) ? ['new:kethra']
            : /Nobody knows/.test(body!) ? ['world']
              : /Elias/.test(body!) ? ['elias'] : ['ledger'];
      for (const name of names) buckets.set(name, [...(buckets.get(name) ?? []), id!]);
    }
    return [...buckets].map(([name, ids]) => `${name}: ${ids.join(', ')}`).join('\n');
  };
  const sections = user.split(/^=== SECTION \d+ ===$/m);
  return sections.length === 1 ? reply(user) : sections.slice(1).map((t, i) => `=== SECTION ${i + 1} ===\n${reply(t)}`).join('\n');
}

async function ignite(premise = 'An inn.') {
  const env = setup();
  mock.genesis.brief = () => JSON.stringify({
    entity_kinds: ['character', 'item', 'setting'], time_scheme: 'phases', epistemic_cues: '',
    seed_entities: [{ slug: 'elias', kind: 'character' }, { slug: 'the_ledger', kind: 'item' }, { slug: 'kethra', kind: 'character' }],
  });
  mock.genesis.route = route;
  mock.genesis.project = () => JSON.stringify({
    t0_state: 'Opening night at the inn.',
    established_prior: [], active_now: ['[P1] Opening night'],
    deferred_after_t0: ['[P7]'],
    excluded_by_premise: [],
    projection_notes: 'Linear phases.',
  });
  mock.enqueueChat(2, { content: INTENT });
  await env.sessionZero.igniteStory(env.dir, { premise, seedArchive: { sourceName: 'bible', type: 'md', bibleText: BIBLE } });
  return env;
}

const publicPart = (text: string) => text.replace(/### Showrunner[\s\S]*?(?=### Stage)/, '');

it('keeps later, undecided, secret and believed text out of Invariants, Stage and everything Slot 0 reads', async () => {
  const distilled: string[] = [];
  mock.genesis.distill = (user) => { distilled.push(user); return echoDistill(user); };
  // A sorter that puts everything on stage: the deterministic firewall still holds.
  mock.genesis.sort = (user) => `INV: ${sortBullets(user).map((b) => b.id).join(', ')}`;
  const { dir } = await ignite();

  // An open block stays with its entity, marked; an author rule reaches no entity.
  expect(distilled.join('\n')).toMatch(/\[open\] .*Maybe Elias had a twin/);
  expect(distilled.join('\n')).not.toContain('third person');
  const stage = expandDesk(dir, 'desk_stage.md').expandedText;
  expect(stage).toContain('Elias is left-handed.');
  expect(stage).not.toMatch(/P7|drinking|second inn|twin|burned|cursed/);
  for (const name of ['elias', 'kethra', 'the_ledger', 'world']) {
    expect(publicPart(read(dir, `entities/${name}.md`))).not.toMatch(/P7|drinking|second inn|twin|burned|cursed/);
  }
  expect(read(dir, 'entities/elias.md')).toContain('[P7] Elias starts drinking');
  expect(read(dir, 'entities/elias.md')).toContain('burned');
  expect(read(dir, 'brainstorm.md')).toContain('## elias\n- Maybe Elias had a twin?');
  expect(read(dir, 'entities/elias.md')).not.toContain('twin');
  expect(read(dir, 'entities/kethra.md')).toContain('- (Belief: kethra) The inn is cursed.');
  expect(read(dir, 'author_intent.md')).toContain('## Craft Constraints (from archive)\n- Write in close third person.');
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

it('numbers paragraphs and list items under their headings', () => {
  const blocks = numberBlocks('# A\nIntro line\nsame paragraph\n\n## B\n- one\n  - child\n- two\n---\n\n```\n# not a heading\n```');
  expect(blocks.map((b) => [b.id, b.text])).toEqual([
    [1, 'Intro line\nsame paragraph'], [2, '- one\n  - child'], [3, '- two\n---'], [4, '```\n# not a heading\n```'],
  ]);
  expect(blocks[1]!.headings).toEqual(['# A', '## B']);
  expect(parseRanges('B01-B03, B12, 9-7, junk', 8)).toEqual([1, 2, 3, 7, 8]);
});

it('asks again for missed blocks, then files them under world', async () => {
  const { dir, slot2Service } = setup();
  writeTextNormalized(path.join(dir, 'archives', 'b', 'a.md'), 'First.\n\nSecond.\n\nThird.\n');
  const asked: string[] = [];
  mock.genesis.route = (user) => { asked.push(user); return 'elias: B01'; };
  const routes: Record<string, unknown> = {};
  await slot2Service.seedArchiveEntities(dir, { onSectionRouted: (p, r) => { routes[p] = r; } });
  expect(asked).toHaveLength(2);
  expect(asked[1]).not.toContain('First.');
  expect(routes['archives/b/a.md']).toMatchObject({ buckets: { elias: [1], world: [2, 3] } });
});

it('coalesces tiny sections into one routing call', async () => {
  const { dir, slot2Service } = setup();
  for (const name of ['a', 'b', 'c']) writeTextNormalized(path.join(dir, 'archives', 'x', `${name}.md`), `Fact ${name}.\n`);
  const asked: string[] = [];
  mock.genesis.route = (user) => { asked.push(user); return routeAll(user, 'mara'); };
  await slot2Service.seedArchiveEntities(dir);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain('=== SECTION 3 ===');
  expect(read(dir, 'entities/mara.md')).toMatch(/Fact a\.[^]*Fact b\.[^]*Fact c\./);
});

it('merges spellings, carries modifiers per entity and pins overriding blocks last', () => {
  const { dir } = setup();
  const section = (name: string, text: string): RouteSection => {
    writeTextNormalized(path.join(dir, name), text);
    return readRouteSection(dir, { heading: name, path: name });
  };
  const late = section('a.md', 'Revised.\n');
  const early = section('b.md', 'Old.\n\nMaybe.\n\nTone.\n');
  const brief = { ...emptyBrief(), seed_entities: [{ slug: 'the_ledger', kind: 'item' }] };
  const merged = mergeRoutes([
    [late, { hash: late.hash, buckets: { ledger: [1], the_cellar: [1] }, open: {}, override: { ledger: [1] } }],
    [early, { hash: early.hash, buckets: { the_ledgers: [1, 2], cellars: [1], craft: [3] }, open: { the_ledgers: [2] }, override: {} }],
  ], brief);
  expect([...merged.entities.keys()].sort()).toEqual(['cellar', 'the_ledger']);
  expect(merged.entities.get('the_ledger')!.slices.map((s) => s.blocks.map((b) => [b.text, b.open, b.override])))
    .toEqual([[['Old.', false, false], ['Maybe.', true, false]], [['Revised.', false, true]]]);
  expect(merged.craft.flatMap((s) => s.blocks.map((b) => b.text))).toEqual(['Tone.']);
});

it('reads modifiers on either side of the colon without replacing the target', async () => {
  const { dir, slot2Service } = setup();
  writeTextNormalized(path.join(dir, 'archives', 'b', 'a.md'), 'One.\n\nTwo.\n\nThree.\n');
  mock.genesis.route = () => 'kethra [open]: B01-B02\nworld: B03 [override]';
  const routes: Record<string, unknown> = {};
  await slot2Service.seedArchiveEntities(dir, { onSectionRouted: (p, r) => { routes[p] = r; } });
  expect(routes['archives/b/a.md']).toMatchObject({ buckets: { kethra: [1, 2], world: [3] }, open: { kethra: [1, 2] }, override: { world: [3] } });
});

it('keeps kind, holder and override apart, and dedupes under the most restrictive kind', () => {
  const bullets = parseBullets([
    '- FACT [override]|Doors are iron.', 'FACT|[override] The bell is bronze.', 'BELIEF(kethra)|The inn is cursed.', 'BELIEF(elias)|the inn is cursed',
    'FACT|The key is brass.', '**SECRET(elias)**|the key is brass', 'OPEN|The well may be dry.', 'CRAFT|Stay sparse.', 'chatter',
  ].join('\n'));
  expect(dedupeBullets(bullets)).toEqual([
    { tag: 'BELIEF', holder: 'kethra, elias', text: 'The inn is cursed.' },
    { tag: 'SECRET', holder: 'elias', text: 'The key is brass.' },
    { tag: 'OPEN', text: 'The well may be dry.' },
    { tag: 'CRAFT', text: 'Stay sparse.' },
    { tag: 'FACT', override: true, text: 'Doors are iron.' },
    { tag: 'FACT', override: true, text: 'The bell is bronze.' },
  ]);
  // A passage marker copied into a FACT line keeps it out of canon.
  expect(parseBullets('FACT|[open] - A twin exists.')).toEqual([{ tag: 'OPEN', text: 'A twin exists.' }]);
  // A later decision settles an earlier proposal.
  expect(dedupeBullets(parseBullets('OPEN|The well is dry.\nFACT [override]|The well is dry.'))).toEqual([{ tag: 'FACT', override: true, text: 'The well is dry.' }]);
});

it('asks again for a missing belief holder', async () => {
  const { client, scheduler } = setup();
  let calls = 0;
  mock.genesis.distill = () => (calls++ === 0 ? 'BELIEF|Cursed.' : 'BELIEF(kethra)|Cursed.');
  expect(await distill({ client, scheduler }, 'Entity: inn\n\n### Source: a.md (B01)\nx')).toEqual([{ tag: 'BELIEF', holder: 'kethra', text: 'Cursed.' }]);
  expect(calls).toBe(2);
});

it('leaves a changeable state in Stage even when nothing is immutable', async () => {
  const { dir, slot2Service } = setup();
  writeTextNormalized(path.join(dir, 'archives', 'b', 'a.md'), 'Now: in debt bondage.\n');
  const sessionZero = new SessionZeroService({ client: new LlamaClient({ baseUrl: mock.baseUrl }), scheduler: new SlotScheduler({ maxConcurrentActive: 2 }), slot2Service });
  mock.enqueueChat(2, { content: INTENT });
  await sessionZero.igniteStory(dir, { premise: 'A debt.' });
  expect(read(dir, 'entities/mara.md')).toContain('## Invariants\n## Epoch: main\n### Showrunner\n### Stage\n- Now: in debt bondage.');
  expect(read(dir, 'desk_stage.md')).toContain('[[entities/mara.md#main/Stage]]');
});

it('retries an empty open sort, fails unlisted bullets closed and never prefixes Believes', async () => {
  const { client, scheduler } = setup();
  let calls = 0;
  mock.genesis.sort = () => (calls++ === 0 ? 'SHOW: 1-4' : 'INV: 1\nSTAGE: 2, 3\nSHOW: 3');
  const passages = { slug: 'ward', kind: 'rule', aliases: [], slices: [] };
  const { entity } = await sortEntity({ client, scheduler }, passages, [
    { tag: 'FACT', text: 'Iron breaks it.' }, { tag: 'FACT', text: 'It is lit.' },
    { tag: 'FACT', text: 'It will fail.' }, { tag: 'BELIEF', holder: 'townsfolk', text: 'It is holy.' },
  ], { premise: '', authorIntent: '', entityKinds: [] });
  expect(calls).toBe(2);
  expect(entity.invariants).toEqual(['- Iron breaks it.']);
  expect(entity.stage).toEqual(['- It is lit.']);
  expect(entity.showrunner).toEqual(['- It will fail.', '- (Belief: townsfolk) It is holy.']);
});

it('reports every model stage of a genesis, not only routing', async () => {
  const { dir, sessionZero } = setup();
  const seen: Array<{ stage: string; done: number; total: number }> = [];
  mock.enqueueChat(2, { content: INTENT });
  await sessionZero.igniteStory(dir, {
    premise: 'A watch.', seedArchive: { sourceName: 'bible', type: 'md', bibleText: BIBLE },
    onProgress: (ev) => { if (ev.type === 'stage') seen.push(ev); },
  });
  expect([...new Set(seen.map((e) => e.stage))]).toEqual(['brief', 'route', 'distill', 'project', 'sort', 'threads', 'desks', 'sessions']);
  for (const stage of new Set(seen.map((e) => e.stage))) {
    const last = seen.filter((e) => e.stage === stage).at(-1)!;
    expect(last.done).toBe(last.total);
  }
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

it('re-runs only the projection and sort for a new premise', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'layer1-cache-'));
  dirs.push(cacheDir);
  const bibleText = '# Bible\n## Cast\nElias keeps the ledger.\n';

  const calls = { brief: 0, route: 0, distill: 0, project: 0, sort: 0 };
  for (const name of Object.keys(calls) as Array<keyof typeof calls>) {
    const inner = mock.genesis[name];
    mock.genesis[name] = (user: string) => { calls[name]++; return inner(user) as string; };
  }

  const runWithPremise = async (premise: string, extraArchive = false) => {
    const { dir, client, scheduler } = setup();
    const slot2Service = new Slot2Service({ client, scheduler, archiveCacheDir: cacheDir });
    const sessionZero = new SessionZeroService({ client, scheduler, slot2Service });
    await slot2Service.ingestArchive(dir, { sourceName: 'bible', type: 'md', bibleText });
    if (extraArchive) {
      await slot2Service.ingestArchive(dir, { sourceName: 'lore', type: 'md', bibleText: '# Lore\n## Rules\nIron rusts.\n' });
    }
    mock.enqueueChat(2, { content: INTENT });
    await sessionZero.igniteStory(dir, { premise });
  };

  await runWithPremise('Premise A: opening night.');
  expect(calls).toEqual({ brief: 1, route: 1, distill: 1, project: 1, sort: 1 });
  await runWithPremise('Premise B: alternate start.');
  expect(calls).toEqual({ brief: 1, route: 1, distill: 1, project: 2, sort: 2 });
  // A second archive is briefed and routed on its own; only the changed entity is distilled again.
  await runWithPremise('Premise C: with lore.', true);
  expect([calls.brief, calls.route, calls.distill]).toEqual([2, 2, 2]);
});

it('trims multi-chunk INDEX summaries at clause boundaries, never mid-phrase', () => {
  const longSummary = 'Elias keeps the harbor ledger and records every debt; Kethra patrols the northern docks at dusk, watching for smugglers and stray lanterns';
  const trimmed = trimSummaryAtBoundary(longSummary, 16);
  expect(trimmed).toBe('Elias keeps the harbor ledger and records every debt');
  expect(trimmed).not.toContain('watching');
});
