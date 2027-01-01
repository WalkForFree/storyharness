import { afterAll, afterEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { expandDesk, initStoryRepo, lintRepo, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { deriveContextBudgets, ModelProfileSchema, type ArchiveBrief } from '@story-harness/shared';
import { preserveIntentSections } from '../src/authorIntent.ts';
import { emptyBrief, seedDesks, writeSeededDesks } from '../src/genesisSeeding.ts';
import {
  applyDuplicates, dedupeGroups, distill, distillRequests, isRunawayRoute, mergeRoutes, parseBullets, readRouteSection,
  routeCacheKey, routeSection, routeMaxTokens, sortEntity, writeCraftConstraints, type Bullet, type EntityPassages,
} from '../src/genesisPasses.ts';
import { loadPrompt } from '../src/prompts.ts';
import { Slot2Service } from '../src/slot2Service.ts';
import { routeAll, sortBullets, startMockCycleServer } from './mockCycleServer.ts';

const mock = startMockCycleServer();
const dirs: string[] = [];
afterEach(() => { mock.reset(); while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guards-test-'));
  dirs.push(dir);
  initStoryRepo(dir);
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2Service = new Slot2Service({ client, scheduler, archiveCacheDir: path.join(dir, '.cache') });
  return { dir, client, scheduler, slot2Service, ctx: { client, scheduler } };
}
function sectionOf(dir: string, text: string, name = 'a.md') {
  writeTextNormalized(path.join(dir, 'archives', 'b', name), text);
  return readRouteSection(dir, { heading: name, path: `archives/b/${name}` });
}
const brief = (slugs: string[], full = false): ArchiveBrief => ({
  ...emptyBrief(), full_bible_seen: full, seed_entities: slugs.map((slug) => ({ slug, kind: 'character' })),
});
const paragraphs = (n: number) => Array.from({ length: n }, (_, i) => `Line ${i + 1}.`).join('\n\n');
const chatBodies = (prefix: string) => mock.requests
  .map((r) => r.body as { messages?: Array<{ content: string }>; max_tokens?: number; temperature?: number } | null)
  .filter((b) => b?.messages?.[0]?.content.startsWith(prefix))
  .map((b) => b!);
const passages = (slices: EntityPassages['slices'] = []): EntityPassages => ({ slug: 'mara', kind: 'character', aliases: [], slices });
const noContext = { premise: '', authorIntent: '', entityKinds: [] };

// 1. Router

it('drops out-of-range block ids, including a copied format example, and repeated lines', async () => {
  const { dir, ctx } = setup();
  mock.genesis.route = () => 'baker: B91-B93\nmara: B0-B2\nmara: B01, B02\nmara: B02-B99';
  const route = await routeSection(ctx, brief(['mara']), sectionOf(dir, 'One.\n\nTwo.\n\nThree.'));
  expect(route.buckets).toEqual({ mara: [1, 2, 3] });
});

it('keeps only a foreign format example in the route prompt', () => {
  const prompt = loadPrompt('genesis_route');
  expect(prompt).toContain('baker: B91-B93');
  expect(prompt).not.toMatch(/elias|world \[override\]|new:elias/i);
});

it('scales max_tokens with the block count, leaving room for a long timeline reply', async () => {
  expect([routeMaxTokens(1), routeMaxTokens(30), routeMaxTokens(500)]).toEqual([192, 540, 1024]);
  const { dir, ctx } = setup();
  mock.genesis.route = (user) => routeAll(user, 'mara');
  await routeSection(ctx, brief(['mara']), sectionOf(dir, paragraphs(24)));
  expect(chatBodies('Route numbered').map((b) => b.max_tokens)).toEqual([468]);
});

it('detects loops by line behaviour or a cut-off reply', () => {
  expect(isRunawayRoute('a: B01\na: B01\na: B01', 'stop', 10, 4)).toBe(false);
  expect(isRunawayRoute('a: B01\na: B01\na: B01\na: B01', 'stop', 10, 4)).toBe(true);
  expect(isRunawayRoute('a: B01\nb: B01\nc: B01', 'stop', 1, 4)).toBe(false);
  expect(isRunawayRoute('a: B1\nb: B1\nc: B1\nd: B1\ne: B1\nf: B1', 'stop', 2, 4)).toBe(true);
  expect(isRunawayRoute('a: B01', 'length', 10, 4)).toBe(true);
  // Empty buckets are not a loop.
  expect(isRunawayRoute('a: B01\n[none]\n[none]\n[none]\n[none]\nb: [none]\ncraft: none\nmeta:', 'stop', 1, 1)).toBe(false);
});

it('retries a looping section once, warmer and with the full allowance', async () => {
  const { dir, ctx } = setup();
  let calls = 0;
  mock.genesis.route = () => (calls++ === 0 ? 'mara: B01\n'.repeat(8) : 'mara: B01-B02');
  await routeSection(ctx, brief(['mara']), sectionOf(dir, 'One.\n\nTwo.'));
  expect(chatBodies('Route numbered').map((b) => [b.temperature, b.max_tokens])).toEqual([[0.1, 204], [0.25, 1024]]);
});

it('changes the route cache key with the seeds, the closed flag and the model, not with seed order', () => {
  const { dir } = setup();
  const section = sectionOf(dir, 'One.');
  const key = routeCacheKey(section, brief(['a', 'b']), undefined, 'm1');
  expect(routeCacheKey(section, brief(['b', 'a']), undefined, 'm1')).toBe(key);
  for (const other of [
    routeCacheKey(section, brief(['a', 'c']), undefined, 'm1'),
    routeCacheKey(section, brief(['a', 'b'], true), undefined, 'm1'),
    routeCacheKey(section, brief(['a', 'b']), undefined, 'm2'),
  ]) expect(other).not.toBe(key);
});

// 2. Closed and open routing

it('refuses new: buckets when the whole bible was seen', async () => {
  const { dir, ctx } = setup();
  mock.genesis.route = () => 'mara: B01\nnew:mara_temper: B02\ncraft: B03';
  const route = await routeSection(ctx, brief(['mara'], true), sectionOf(dir, 'One.\n\nTwo.\n\nThree.'));
  expect(route.buckets).toEqual({ mara: [1], craft: [3], world: [2] });
  expect(chatBodies('Route numbered')[0]!.messages![1]!.content).toContain('new: buckets: not allowed');
});

it('never folds a compound slug by its prefix; only the normalisation reply merges', async () => {
  const { dir } = setup();
  const section = sectionOf(dir, 'One.\n\nTwo.\n\nThree.');
  const route = { hash: section.hash, buckets: { world: [1], world_tree: [2], mara_temper: [3] }, open: {}, override: {} };
  const seeds = brief(['mara']);
  expect([...mergeRoutes([[section, route]], seeds).entities.keys()].sort()).toEqual(['mara_temper', 'world', 'world_tree']);
  expect([...mergeRoutes([[section, route]], seeds, [], { mara_temper: 'mara' }).entities.keys()].sort()).toEqual(['mara', 'world', 'world_tree']);
});

it('runs the normalisation pass for new names and records full_bible_seen', async () => {
  const { dir, slot2Service } = setup();
  writeTextNormalized(path.join(dir, 'archives', 'b', 'a.md'), `${'harbor '.repeat(30000)}\n\nThe tree.\n`);
  mock.genesis.brief = () => JSON.stringify({ entity_kinds: [], time_scheme: '', epistemic_cues: '', seed_entities: [{ slug: 'mara', kind: 'character' }] });
  mock.genesis.route = (user) => routeAll(user, 'mara_temper', 'world_tree');
  mock.genesis.slugs = () => 'mara_temper -> mara\nworld_tree -> world_tree';
  const result = await slot2Service.seedArchiveEntities(dir);
  // Too large to fit, so the brief did not see it all and routing stays open.
  expect(result.brief?.full_bible_seen).toBe(false);
  expect(fs.readdirSync(path.join(dir, 'entities')).filter((f) => f !== 'INDEX.md').sort()).toEqual(['mara.md', 'world_tree.md']);
});

it('marks a fitting bible as fully seen', async () => {
  const { dir, slot2Service } = setup();
  writeTextNormalized(path.join(dir, 'archives', 'b', 'a.md'), 'Mara keeps watch.\n');
  expect((await slot2Service.seedArchiveEntities(dir)).brief?.full_bible_seen).toBe(true);
  expect(chatBodies('Read the work')[0]!.messages![1]!.content).toStartWith('The whole work is below.');
});

// 3. Slice headers

it('heads slices with the whole heading trail, without block ids, and lets an inline phase win', () => {
  const { dir } = setup();
  const section = sectionOf(dir, '## [P8] Fall\nThe wall falls.\n\n### Tracks across phases\nShe saves coin.\n\n## [P8] Again\n[P9] The wall is rebuilt.');
  const [request] = distillRequests(passages([{ source: section.path, blocks: section.blocks }]), emptyBrief());
  expect(request).not.toMatch(/B0\d/);
  expect(request).toContain('### Source: b/a.md > [P8] Fall\nThe wall falls.');
  expect(request).toContain('### Source: b/a.md > [P8] Fall > Tracks across phases\nShe saves coin.');
  expect(request).toContain('### Source: b/a.md > Again\n[P9] The wall is rebuilt.');
});

// 4. Distill parser

it('infers or rejects a literal holder, and strips block tags and stray pipes', () => {
  expect(parseBullets([
    'BELIEF(holder)|Elias believes the inn is safe.',
    'BELIEF(Holder)|[P2] She thinks it is cursed.',
    'SECRET(who_knows)|The key is brass.',
    'FACT|The door | is iron. [B09, B11] |',
    'FACT|The bell rings (B01-B05).',
    'FACT|[B2] The siege begins.',
  ].join('\n'))).toEqual([
    { tag: 'BELIEF', holder: 'Elias', text: 'Elias believes the inn is safe.' },
    { tag: 'BELIEF', holder: 'unknown', text: '[P2] She thinks it is cursed.' },
    { tag: 'SECRET', text: 'The key is brass.' },
    { tag: 'FACT', text: 'The door; is iron.' },
    { tag: 'FACT', text: 'The bell rings.' },
    { tag: 'FACT', text: '[B2] The siege begins.' },
  ]);
});

it('treats the copied example name as a missing holder unless the passages use it', async () => {
  const { ctx } = setup();
  mock.genesis.distill = () => 'BELIEF(Alice)|Cursed.';
  expect(await distill(ctx, 'Entity: inn\n\nThe inn.')).toEqual([{ tag: 'BELIEF', holder: 'unknown', text: 'Cursed.' }]);
  expect(chatBodies('Extract what')).toHaveLength(2);
  expect(await distill(ctx, 'Entity: inn\n\nAlice hates it.')).toEqual([{ tag: 'BELIEF', holder: 'Alice', text: 'Cursed.' }]);
});

it('keeps header stubs and trailing-colon fragments out of Craft Constraints', () => {
  const { dir } = setup();
  writeTextNormalized(path.join(dir, 'author_intent.md'), '# Author Intent\n\nPlans.\n');
  writeCraftConstraints(dir, [
    '- **[P1] Arrival**', '- **What she wants**', '- How she reads it:', '**How she reads it**:', '## Voice',
    '**Never use first person.**', 'Keep the tone dry.', 'Rules:\n- no dream sequences',
  ]);
  expect(readTextNormalized(path.join(dir, 'author_intent.md')).split('## Craft Constraints (from archive)\n')[1])
    .toBe('- **Never use first person.**\n- Keep the tone dry.\n- Rules: - no dream sequences\n');
});

it('keeps Craft Constraints through an act consolidation, last and verbatim', () => {
  const before = '## T0\nOld.\n\n**Non-negotiable Canon Boundaries**\n- Rule.\n\n## Craft Constraints (from archive)\n- Dry.';
  const after = preserveIntentSections(before, '## T0\nNew.\n\n## Craft Constraints (from archive)\n- Softened.\n\n## Plans\ny');
  expect(after).toEndWith('## Craft Constraints (from archive)\n- Dry.');
  expect(after).not.toContain('Softened');
  expect(after).toContain('## Plans\ny');
});

// 5. Delete-only dedupe

it('deletes only same-group repeats, never rewriting or deleting an override', () => {
  const bullets: Bullet[] = [
    { tag: 'FACT', text: 'The inn has a red door.' },
    { tag: 'FACT', text: 'The inn door is red.' },
    { tag: 'FACT', text: '[P2] The inn door is red.' },
    { tag: 'BELIEF', holder: 'kethra', text: 'The inn door is red.' },
    { tag: 'BELIEF', holder: 'elias', text: 'The inn door is red.' },
    { tag: 'FACT', override: true, text: 'The inn has a red door now.' },
    { tag: 'FACT', text: 'Iron burns the warden.' },
  ];
  const groups = dedupeGroups(bullets);
  expect(groups).toEqual([[1, 2, 6, 7]]);
  // Phase, kind/holder, override, unrelated wording, and deleting a line others rest on.
  expect(applyDuplicates(bullets, groups, '3=1\n4=5\n6=1\n7=1\n2: The door is scarlet.')).toEqual(bullets);
  expect(applyDuplicates(bullets, groups, '2=1\n1=2\n1=6')).toEqual(bullets.filter((_, i) => i !== 1));
});

it('asks for duplicates only above the bullet threshold', async () => {
  const { dir, slot2Service } = setup();
  const lines = Array.from({ length: 34 }, (_, i) => `Mara owns lantern number ${i + 100}.`);
  writeTextNormalized(path.join(dir, 'archives', 'b', 'a.md'), `${lines.join('\n\n')}\n`);
  mock.genesis.dedupe = () => '2=1';
  await slot2Service.seedArchiveEntities(dir);
  expect(chatBodies('Find repeated')).toHaveLength(1);
  expect(readTextNormalized(path.join(dir, 'entities', 'mara.md')).match(/lantern number/g)).toHaveLength(33);
});

// 6. Projection and sort

const facts = (n: number): Bullet[] => Array.from({ length: n }, (_, i) => ({ tag: 'FACT', text: `Fact ${i + 1}.` }));

it('separates established_prior from active_now, and both count as reached', async () => {
  const { ctx } = setup();
  expect(loadPrompt('genesis_project')).toContain('"established_prior": [], "active_now": []');
  mock.genesis.sort = () => 'STAGE: 1-3';
  const spec = { t0_state: '', established_prior: ['[P1]'], active_now: ['[P2]'], deferred_after_t0: ['[P1]', '[P2]', '[P3]'], excluded_by_premise: [], projection_notes: '' };
  const { entity } = await sortEntity(ctx, passages(), [
    { tag: 'FACT', text: '[P1] Rooms are apart.' }, { tag: 'FACT', text: '[P2] She waits.' }, { tag: 'FACT', text: '[P3] She leaves.' },
  ], { ...noContext, spec });
  expect(entity.stage).toEqual(['- [P1] Rooms are apart.', '- [P2] She waits.']);
  expect(entity.showrunner).toEqual(['- [P3] She leaves.']);
});

it.each(['None', 'N/A', '0', '-', ''])('reads "DROP: %s" as nothing dropped', async (drop) => {
  const { ctx } = setup();
  mock.genesis.sort = () => `STAGE: 1, 2\nDROP: ${drop}`;
  const { entity } = await sortEntity(ctx, passages(), facts(2), noContext);
  expect(entity.stage).toEqual(['- Fact 1.', '- Fact 2.']);
  expect(chatBodies('Sort one')).toHaveLength(1);
});

it('keeps a bullet listed with DROP, and settles a tiny STAGE/SHOW overlap without a retry', async () => {
  const { ctx } = setup();
  mock.genesis.sort = () => 'INV: 1\nSTAGE: 2-5\nSHOW: 4, 5\nDROP: 1, 2';
  const { entity } = await sortEntity(ctx, passages(), facts(5), noContext);
  expect([entity.invariants.length, entity.stage.length, entity.showrunner.length]).toEqual([1, 2, 2]);
  expect(chatBodies('Sort one')).toHaveLength(1);
});

it.each([
  ['more than two shared numbers', 'STAGE: 1-5\nSHOW: 1-3'],
  ['an overlap that empties STAGE', 'INV: 1-4\nSTAGE: 5\nSHOW: 5'],
])('retries %s', async (_, first) => {
  const { ctx } = setup();
  let calls = 0;
  mock.genesis.sort = () => (calls++ === 0 ? first : 'STAGE: 1-5');
  const { entity } = await sortEntity(ctx, passages(), facts(5), noContext);
  expect(calls).toBe(2);
  expect(entity.stage).toHaveLength(5);
});

it('never empties an entity, and marks surviving overrides', async () => {
  const { ctx } = setup();
  mock.genesis.sort = (user) => `DROP: ${sortBullets(user).map((b) => b.id).join(', ')}`;
  const { entity } = await sortEntity(ctx, passages(), [
    { tag: 'BELIEF', holder: 'kethra', text: 'Cursed.' }, { tag: 'FACT', override: true, text: 'The door is iron.' },
  ], noContext);
  expect(entity.showrunner).toEqual(['- (Belief: kethra) Cursed.', '- [OVERRIDE] The door is iron.']);
});

it('forces [after P7] bullets to Showrunner in sortEntity when deferred_after_t0 has [P7]', async () => {
  const { ctx } = setup();
  mock.genesis.sort = () => 'STAGE: 1, 2';
  const spec = {
    t0_state: '',
    established_prior: ['[P1]'],
    active_now: ['[P2]'],
    deferred_after_t0: ['[P7] The failed return'],
    excluded_by_premise: [],
    projection_notes: '',
  };
  const { entity } = await sortEntity(ctx, passages(), [
    { tag: 'FACT', text: '[P2] She waits at the gate.' },
    { tag: 'FACT', text: '[after P7] She claims the relic.' },
  ], { ...noContext, spec });
  expect(entity.stage).toEqual(['- [P2] She waits at the gate.']);
  expect(entity.showrunner).toEqual(['- [after P7] She claims the relic.']);
});

// 7. Desks and budgets

const entity = (dir: string, slug: string, kind: string, stage: string, showrunner: string) => writeTextNormalized(
  path.join(dir, 'entities', `${slug}.md`),
  `---\nkind: ${kind}\n---\n## Invariants\n- ${slug} is tall.\n## Epoch: main\n### Showrunner\n- ${showrunner}\n### Stage\n- ${stage}\n`);

it('gives every primary cast entity a place before one large file takes the rest', () => {
  const { dir } = setup();
  entity(dir, 'elias', 'character', 'waits', 'broods '.repeat(160));
  entity(dir, 'kethra', 'character', 'watches', 'plots '.repeat(60));
  writeSeededDesks(dir, { lod0: ['elias', 'kethra'], lod1: [], showrunnerArchives: [] }, { showrunner: 200, stage: 200 });
  const desk = readTextNormalized(path.join(dir, 'desk_showrunner.md'));
  expect(desk).toContain('entities/elias.md#Invariants');
  expect(desk).toContain('entities/kethra.md#Invariants');
  expect(desk).toContain('entities/kethra.md#main/Showrunner');
  expect(desk).not.toContain('entities/elias.md#main/Showrunner');
  expect(expandDesk(dir, 'desk_showrunner.md', 200).overBudget).toBe(false);
});

it('keeps abstract devices on the showrunner desk only', async () => {
  const { dir, ctx } = setup();
  writeTextNormalized(path.join(dir, 'author_intent.md'), 'Plans.\n');
  writeTextNormalized(path.join(dir, 'entities', 'INDEX.md'), '# Index\n');
  entity(dir, 'elias', 'character', 'waits', 'broods');
  entity(dir, 'the_shield', 'concept', 'carried', 'a metaphor');
  entity(dir, 'the_clock', 'rule', 'ticks', 'a device');
  mock.genesis.desks = () => JSON.stringify({ lod0_full: ['elias', 'the_shield'], lod1_invariants: [], lod2_index_only: [], showrunner_only: ['the_clock'] });
  const desks = await seedDesks(ctx, dir);
  expect(desks.lod0).toEqual(['elias']);
  expect(desks.offStage.sort()).toEqual(['the_clock', 'the_shield']);
  expect(readTextNormalized(path.join(dir, 'desk_stage.md'))).not.toMatch(/the_shield|the_clock/);
  expect(readTextNormalized(path.join(dir, 'desk_showrunner.md'))).toMatch(/the_clock[^]*the_shield/);
});

it('derives a 7.5% stage desk from the shipped profile at both slot sizes', () => {
  const file = path.resolve(import.meta.dir, '../../../profiles/gemma4_26b.yaml');
  const profile = ModelProfileSchema.parse(YAML.parse(fs.readFileSync(file, 'utf8')));
  for (const [nCtx, showrunner, stage] of [[24576, 1228, 614], [36864, 1843, 921]] as const) {
    const b = deriveContextBudgets(profile, nCtx, 3);
    expect([b.deskShowrunnerTokens, b.deskStageTokens]).toEqual([showrunner, stage]);
    expect(b.deskShowrunnerTokens + b.deskStageTokens + b.rollingProseTokens).toBeLessThan(b.compactionWarnTokens);
  }
});

// Downstream integrity and infra

it('lints clean when an entity has only OPEN statements and so no file', async () => {
  const { dir, slot2Service } = setup();
  writeTextNormalized(path.join(dir, 'archives', 'b', 'a.md'), 'Mara keeps watch.\n\nOPEN|A twin, maybe.\n');
  mock.genesis.route = () => 'mara: B01\ntwin: B02';
  await slot2Service.seedArchiveEntities(dir);
  expect(fs.existsSync(path.join(dir, 'entities', 'twin.md'))).toBe(false);
  expect(readTextNormalized(path.join(dir, 'brainstorm.md'))).toContain('## twin');
  expect(lintRepo(dir).errors).toEqual([]);
});

it('warns once when the server cannot erase slots, and still reports the failure', async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response('{"error":{"message":"This server does not support slots action"}}', { status: 501 }) });
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const traces: unknown[] = [];
    const client = new LlamaClient({ baseUrl: server.url.origin, onTrace: (t) => traces.push(t) });
    for (const slot of [0, 1, 2]) await expect(client.eraseSlot(slot)).rejects.toMatchObject({ status: 501 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(traces).toEqual([]);
  } finally {
    warn.mockRestore();
    server.stop(true);
  }
});
