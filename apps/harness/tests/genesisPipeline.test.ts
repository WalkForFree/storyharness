import { afterAll, afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { countTokens, initStoryRepo, lintRepo, loadDebts, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import type { ArchiveBrief } from '@story-harness/shared';
import { SessionZeroService, Slot2Service } from '../src/index.ts';
import { emptyBrief } from '../src/genesisSeeding.ts';
import {
  distillPlan, distillRequest, distillRequests, mergeRoutes, numberBlocks, readRouteSection, RECORDED_TOKENS,
  routeSection, timingConflicts, type Bullet, type EntityPassages,
} from '../src/genesisPasses.ts';
import { loadPrompt } from '../src/prompts.ts';
import { echoDistill, routeAll, startMockCycleServer } from './mockCycleServer.ts';

const mock = startMockCycleServer();
const dirs: string[] = [];
afterEach(() => { mock.reset(); while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

function setup(totalSlots?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-test-'));
  dirs.push(dir);
  initStoryRepo(dir);
  fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[user]\n\tname = T\n\temail = t@example.test\n');
  const client = new LlamaClient({ baseUrl: mock.baseUrl });
  const scheduler = new SlotScheduler({ maxConcurrentActive: 2, totalSlots });
  const slot2Service = new Slot2Service({ client, scheduler, archiveCacheDir: path.join(dir, '.cache') });
  return { dir, client, scheduler, slot2Service, ctx: { client, scheduler } };
}
function sectionOf(dir: string, text: string, name = 'a.md') {
  writeTextNormalized(path.join(dir, 'archives', 'b', name), text);
  return readRouteSection(dir, { heading: name, path: `archives/b/${name}` });
}
const brief = (slugs: string[]): ArchiveBrief => ({ ...emptyBrief(), seed_entities: slugs.map((slug) => ({ slug, kind: 'character' })) });
const paragraphs = (n: number) => Array.from({ length: n }, (_, i) => `Line ${i + 1}.`).join('\n\n');
const userOf = (body: unknown) => (body as { messages: Array<{ content: string }> }).messages[1]!.content;
const requestsFor = (prefix: string) => mock.requests.filter((r) =>
  (r.body as { messages?: Array<{ content?: string }> } | null)?.messages?.[0]?.content?.startsWith(prefix));
const passages = (slices: EntityPassages['slices'], slug = 'mara'): EntityPassages => ({ slug, kind: 'character', aliases: [], slices });
const until = async (ready: () => boolean) => { while (!ready()) await Bun.sleep(2); };

// 1. Router

it('routes each section in its own call and writes nothing for empty buckets', async () => {
  const { dir, slot2Service } = setup(3);
  for (const name of ['a', 'b', 'c']) writeTextNormalized(path.join(dir, 'archives', 'x', `${name}.md`), `Fact ${name}.\n`);
  const asked: string[] = [];
  mock.genesis.route = (user) => { asked.push(user); return `${routeAll(user, 'mara')}\nworld: [none]\ncraft: none\n[none]`; };
  const routes: Record<string, { buckets: Record<string, number[]> }> = {};
  await slot2Service.seedArchiveEntities(dir, { onSectionRouted: (p, r) => { routes[p] = r; } });
  expect(asked).toHaveLength(3);
  expect(asked.join('\n')).not.toContain('=== SECTION');
  expect(Object.values(routes).map((r) => Object.keys(r.buckets))).toEqual([['mara'], ['mara'], ['mara']]);
  expect(loadPrompt('genesis_route')).not.toContain('=== SECTION');
});

const everything = (name: string) => `${name}: B01-B12\nmara: B01\nelias: B02\nledger: B03`;

it.each(['world', 'craft', 'meta'])('retries a greedy %s once, then drops only that line', async (name) => {
  const { dir, ctx } = setup();
  const asked: string[] = [];
  mock.genesis.route = (user) => { asked.push(user); return everything(name); };
  const route = await routeSection(ctx, brief(['mara', 'elias', 'ledger']), sectionOf(dir, paragraphs(12)));
  expect(asked).toHaveLength(2);
  expect(asked[1]).toStartWith(asked[0]!);
  expect(asked[1]).toContain(`every block under "${name}"`);
  expect(route.buckets).toMatchObject({ mara: [1], elias: [2], ledger: [3] });
  // Blocks only the catch-all claimed are still covered, by world.
  expect(route.buckets.world).toEqual(name === 'world' ? [4, 5, 6, 7, 8, 9, 10, 11, 12] : [4, 5, 6, 7, 8, 9, 10, 11, 12]);
  if (name !== 'world') expect(route.buckets[name]).toBeUndefined();
});

it('keeps the stricter reply when it stops being greedy', async () => {
  const { dir, ctx } = setup();
  let calls = 0;
  mock.genesis.route = () => (calls++ === 0 ? everything('world') : 'world: B04-B12\nmara: B01\nelias: B02\nledger: B03');
  const route = await routeSection(ctx, brief(['mara', 'elias', 'ledger']), sectionOf(dir, paragraphs(12)));
  expect(route.buckets.world).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

it.each([
  ['a character owning a whole section', 'mara: B01-B12\nelias: B02\nledger: B03\nkethra: B04', 12],
  ['a small section', 'world: B01-B09\nmara: B01\nelias: B02\nledger: B03', 9],
  ['only two other entities', 'world: B01-B12\nmara: B01\nelias: B02', 12],
])('leaves %s alone', async (_label, reply, blocks) => {
  const { dir, ctx } = setup();
  let calls = 0;
  mock.genesis.route = () => { calls++; return reply; };
  const route = await routeSection(ctx, brief(['mara', 'elias', 'ledger', 'kethra']), sectionOf(dir, paragraphs(blocks)));
  expect(calls).toBe(1);
  expect(Math.max(...Object.values(route.buckets).map((ids) => ids.length))).toBe(blocks);
});

it('lets meta win over craft on a shared block', () => {
  const { dir } = setup();
  const section = sectionOf(dir, 'Use this bible so.\n\nWrite dryly.');
  const merged = mergeRoutes([[section, { hash: section.hash, buckets: { craft: [1, 2], meta: [1] }, open: {}, override: {} }]], emptyBrief());
  expect(merged.craft.flatMap((s) => s.blocks.map((b) => b.text))).toEqual(['Write dryly.']);
});

// 2. Breadcrumbs

it('tracks # headings and standalone bold titles', () => {
  const blocks = numberBlocks([
    '# Bible', '**Early days**', 'She waits.', '**Later**:', 'She leaves.', '## Rules', 'Iron burns.',
    '**Never lie.**', '- **inside an item**', '  **indented**', `**${'long '.repeat(20)}**`, '**Orphan title**', '## End', 'Done.',
  ].join('\n'));
  expect(blocks.map((b) => [b.text, b.headings])).toEqual([
    ['She waits.', ['# Bible', '**Early days**']],
    ['She leaves.', ['# Bible', '**Later**:']],
    ['Iron burns.\n**Never lie.**', ['# Bible', '## Rules']],
    [`- **inside an item**\n  **indented**\n**${'long '.repeat(20)}**`, ['# Bible', '## Rules']],
    // A title with nothing under it is text, not a heading.
    ['**Orphan title**', ['# Bible', '## Rules']],
    ['Done.', ['# Bible', '## End']],
  ]);
});

it('groups slices by file and breadcrumb, in document order, with gaps marked and no block ids', () => {
  const { dir } = setup();
  const first = sectionOf(dir, '## Life\n\n**Youth**\n\nOne.\n\nSkipped.\n\nThree.\n\n**Age**\n\nFour.', 'a.md');
  const second = sectionOf(dir, '## Life\n\nFive.', 'b.md');
  const pick = (section: typeof first, ...ids: number[]) => ids.map((id) => section.blocks[id - 1]!);
  // Slices arrive out of order, as overriding passages do.
  const [request] = distillRequests(passages([
    { source: second.path, order: 1, blocks: pick(second, 1) },
    { source: first.path, order: 0, blocks: pick(first, 1, 3, 4) },
    { source: first.path, order: 0, blocks: pick(first, 2).map((b) => ({ ...b, override: true })) },
  ]), emptyBrief());
  expect(request!.slice(request!.indexOf('### Source'))).toBe([
    '### Source: b/a.md > Life > Youth', 'One.', '[override] Skipped.', 'Three.',
    '### Source: b/a.md > Life > Age', 'Four.',
    '### Source: b/b.md > Life', 'Five.',
  ].join('\n'));
  const [gapped] = distillRequests(passages([{ source: first.path, blocks: pick(first, 1, 3) }]), emptyBrief());
  expect(gapped).toContain('One.\n---\nThree.');
  expect(gapped).not.toMatch(/B0\d/);
});

// 3. Distill

const long = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag} passage ${i} ${'word '.repeat(250)}`).join('\n\n');

it('puts earlier bullets after the fixed head, and bounds them', () => {
  const { dir } = setup();
  const section = sectionOf(dir, long('mara', 12));
  const plan = distillPlan(passages([{ source: section.path, blocks: section.blocks }]), { ...emptyBrief(), time_scheme: 'phases' });
  expect(plan.chunks.length).toBeGreaterThan(1);
  const request = distillRequest(plan, 1, [{ tag: 'BELIEF', holder: 'elias', text: 'It is cursed.', override: true }]);
  expect(request).toStartWith(`${plan.head}\n\nAlready recorded (read-only):\n- BELIEF(elias) [override]|It is cursed.\n\n### Source:`);
  expect(distillRequest(plan, 0)).toStartWith(`${plan.head}\n\n### Source:`);

  const many: Bullet[] = Array.from({ length: 300 }, (_, i) => ({ tag: i % 2 ? 'FACT' : 'OPEN', text: `Statement number ${i} about the harbor.` }));
  const capped = distillRequest(plan, 1, many);
  const recorded = capped.slice(plan.head.length, capped.indexOf('### Source:'));
  expect(countTokens(recorded)).toBeLessThanOrEqual(RECORDED_TOKENS + 10);
  expect(recorded).not.toContain('OPEN|');
  expect(recorded).toContain('number 299 ');
  expect(recorded).not.toContain('number 1 ');
  expect(loadPrompt('genesis_distill')).toContain('adds zero new details, motives, causes, or qualifiers');
});

it('distills entities side by side, largest first, and one entity in order', async () => {
  const { dir, slot2Service } = setup(3);
  const sizes: Record<string, number> = { big: 16, mid: 9, small: 2, tiny: 1 };
  for (const [name, n] of Object.entries(sizes)) writeTextNormalized(path.join(dir, 'archives', 'x', `${name}.md`), `${long(name, n)}\n`);
  mock.genesis.route = (user) => routeAll(user, user.match(/SOURCE: archives\/x\/(\w+)\.md/)![1]!);
  const started: string[] = [];
  const active = new Map<string, number>();
  let peak = 0;
  mock.genesis.distill = async (user) => {
    const slug = user.match(/^Entity: (\w+)/)![1]!;
    expect(active.get(slug) ?? 0).toBe(0);
    active.set(slug, 1);
    started.push(slug);
    peak = Math.max(peak, [...active.values()].reduce((a, b) => a + b, 0));
    await Bun.sleep(10);
    active.set(slug, 0);
    return `FACT|${slug} fact from call ${started.filter((s) => s === slug).length}.`;
  };
  await slot2Service.seedArchiveEntities(dir);
  expect(started.slice(0, 3)).toEqual(['big', 'mid', 'small']);
  expect(peak).toBe(3);
  const bigCalls = requestsFor('Extract what').filter((r) => userOf(r.body).startsWith('Entity: big'));
  expect(bigCalls.length).toBeGreaterThan(2);
  expect(userOf(bigCalls[0]!.body)).not.toContain('Already recorded');
  expect(userOf(bigCalls[2]!.body)).toContain('- FACT|big fact from call 1.\n- FACT|big fact from call 2.');
  expect(new Set(bigCalls.map((r) => r.slotId))).toEqual(new Set([0]));

  // Everything is cached: a second run asks nothing.
  const before = requestsFor('Extract what').length;
  await slot2Service.seedArchiveEntities(dir);
  expect(requestsFor('Extract what')).toHaveLength(before);
});

it('counts only canon bullets toward the duplicate pass', async () => {
  const { dir, slot2Service } = setup();
  writeTextNormalized(path.join(dir, 'archives', 'b', 'a.md'), 'Mara.\n');
  mock.genesis.distill = () => [
    ...Array.from({ length: 30 }, (_, i) => `FACT|Mara owns lantern ${i + 100}.`),
    ...Array.from({ length: 10 }, (_, i) => `OPEN|Lantern ${i + 500}?`),
  ].join('\n');
  await slot2Service.seedArchiveEntities(dir);
  expect(requestsFor('Find repeated')).toHaveLength(0);
});

// 4. Timing conflicts

it('reports near-identical canon lines under different timing, and keeps both', async () => {
  const bullets: Bullet[] = [
    { tag: 'FACT', text: '[P2] Elias sleeps above the harbor forge.' },
    { tag: 'FACT', text: '[P7] Elias sleeps above the harbor forge.' },
    { tag: 'FACT', text: '[P7] Kethra counts every silver coin twice.' },
    { tag: 'BELIEF', holder: 'x', text: 'Elias sleeps above the harbor forge.' },
  ];
  expect(timingConflicts(bullets)).toEqual([[bullets[0]!, bullets[1]!]]);

  const { dir, slot2Service } = setup();
  writeTextNormalized(path.join(dir, 'archives', 'b', 'a.md'), 'Mara.\n');
  mock.genesis.distill = () => 'FACT|[P2] Mara sleeps above the harbor forge.\nFACT|Mara sleeps above the harbor forge.';
  await slot2Service.seedArchiveEntities(dir);
  expect(readTextNormalized(path.join(dir, 'brainstorm.md'))).toContain('timing to check');
  expect(readTextNormalized(path.join(dir, 'entities', 'mara.md')).match(/harbor forge/g)).toHaveLength(2);
});

// 5. Orchestration

it('overlaps brief with intent, projection with routing, and threads with desks', async () => {
  const { dir, client, scheduler, slot2Service } = setup(3);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-state-'));
  dirs.push(stateDir);
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service, stateDir });
  const seen = new Set<string>();
  // Each side of a pair waits for the other to start; a serial pipeline would time out.
  const meet = (mine: string, other: string) => async <T>(value: T): Promise<T> => {
    seen.add(mine);
    await until(() => seen.has(other));
    return value;
  };
  const brief = mock.genesis.brief;
  const route = mock.genesis.route;
  const project = mock.genesis.project;
  const debts = JSON.stringify({ debts: [{ debt_id: 'toll', type: 'DEFERRED', summary: 'The toll is due.', entities: ['mara'] }], extracted_reader_taste: '' });
  const desks = mock.genesis.desks;
  mock.genesis.brief = ((user: string) => meet('brief', 'intent')(brief(user))) as never;
  mock.genesis.route = async (user) => meet('route', 'project')(await route(user));
  mock.genesis.project = ((user: string) => {
    expect(user).toContain('Archive heading outline:\n- Bible > Harbor');
    return meet('project', 'route')(project(user));
  }) as never;
  mock.genesis.threads = ((_: string) => meet('threads', 'desks')(debts)) as never;
  mock.genesis.desks = ((user: string) => meet('desks', 'threads')(desks(user))) as never;
  mock.enqueueChat(2, { content: '# Author Intent\n\nMara waits.', onReceive: () => { seen.add('intent'); } });

  await sessionZero.igniteStory(dir, { premise: 'A watch.', forceChunked: true, seedArchive: { sourceName: 'bible', type: 'md', bibleText: '# Bible\n## Harbor\nMara waits.\n' } });

  expect([...seen].sort()).toEqual(['brief', 'desks', 'intent', 'project', 'route', 'threads']);
  expect(requestsFor('Project the User')).toHaveLength(1);
  const state = JSON.parse(readTextNormalized(path.join(stateDir, `${path.basename(dir)}.json`))).ignition;
  expect(state).toMatchObject({ intent_done: true, entities_done: true, threads_done: true, bootstrap_done: true, lod1: ['mara'] });
  expect(state.brief).toBeDefined();
  expect(state.projection).toBeDefined();
  expect(Object.keys(state.routes)).toHaveLength(1);
  // Desks were written after the debts they link.
  expect(loadDebts(dir).debts).toHaveLength(1);
  expect(readTextNormalized(path.join(dir, 'desk_showrunner.md'))).toContain('[[debts.yaml#toll]]');
  expect(lintRepo(dir).errors).toEqual([]);
  expect([scheduler.getActiveCount(), scheduler.getQueueLength(), scheduler.maxConcurrentActive]).toEqual([0, 0, 2]);
}, 15000);

it('keeps the finished half of a pair when the other fails, and leaves nothing running', async () => {
  const { dir, client, scheduler, slot2Service } = setup(3);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-state-'));
  dirs.push(stateDir);
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service, stateDir });
  mock.genesis.desks = () => 'not json';
  mock.enqueueChat(2, { content: '# Author Intent\n\nMara waits.' });
  await expect(sessionZero.igniteStory(dir, { premise: 'A watch.' })).rejects.toThrow('genesis_desks');
  const state = JSON.parse(readTextNormalized(path.join(stateDir, `${path.basename(dir)}.json`))).ignition;
  expect([state.threads_done, state.bootstrap_done]).toEqual([true, false]);
  expect([scheduler.getActiveCount(), scheduler.getQueueLength()]).toEqual([0, 0]);
});

it('echoes passages without the separators', () => {
  expect(echoDistill('### Source: a\nOne.\n---\nTwo.')).toBe('FACT|One.\nFACT|Two.');
});
