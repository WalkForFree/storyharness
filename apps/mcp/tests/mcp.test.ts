import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { writeTextNormalized } from '@story-harness/repo';
import { loadModelProfile } from '../../harness/src/profile.ts';
import { createHarnessServer } from '../../harness/src/server.ts';
import { startMockCycleServer } from '../../harness/tests/mockCycleServer.ts';
import { BRIEFING_LIMIT } from '../src/briefing.ts';
import { createTools, PROSE_LIMIT, READ_LIMIT, TOOLS, type ToolContext } from '../src/tools.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const options = { webUrl: 'http://127.0.0.1:5173', writeTimeoutMs: 5_000, createTimeoutMs: 5_000 };
const briefingKeys = ['story_id', 'viewer_url', 'narrative_profile', 'author_intent', 'reader_taste', 'timeline', 'entities_index', 'debts', 'desk_stage', 'desk_showrunner', 'latest_unit'];

/** A scripted harness: `routes` maps "METHOD /path" to a response. */
function fake(routes: Record<string, (req: Request, url: URL) => Response | Promise<Response>>) {
  const calls: Array<{ key: string; search: string; body: any }> = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const url = new URL(req.url);
    const key = `${req.method} ${url.pathname}`;
    calls.push({ key, search: url.search, body: req.method === 'POST' ? await req.clone().json() : undefined });
    return routes[key]?.(req, url) ?? Response.json({ error: { code: 'NOT_FOUND', message: `No route ${key}` } }, { status: 404 });
  } });
  cleanups.push(() => server.stop(true));
  const call = createTools({ ...options, harnessUrl: `http://127.0.0.1:${server.port}` });
  return { calls, call, server };
}

const unit = (unitId: string, meaning: string, body = `Prose of ${unitId}.`) => ({ unitId, frontmatter: { meaning }, body });
const sse = (frames: Array<[string, unknown]>, open = false) => new Response(new ReadableStream<Uint8Array>({ start(sink) {
  for (const [event, data] of frames) sink.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  if (!open) sink.close();
} }), { headers: { 'Content-Type': 'text/event-stream' } });

/** Routes for one turn that writes unit_01 with `prose`. */
function turnRoutes(prose: string, frames?: Array<[string, unknown]>, open = false) {
  let written = false;
  return {
    'GET /api/stories/s1/state': () => Response.json({ units: [unit('unit_00', 'Genesis.'), ...(written ? [unit('unit_01', 'Mara leaves.')] : [])], entities: ['mara'] }),
    'GET /api/stories/s1/entities/mara': () => new Response(written ? 'Mara, gone north.' : 'Mara.'),
    'POST /api/stories/s1/turn': () => {
      written = true;
      return sse(frames ?? [['status', { status: 'running', message: 'Writing…' }], ['unit_ready', { unit_id: 'unit_01', text: prose }], ['status', { status: 'complete' }]], open);
    },
  };
}

describe('schemas', () => {
  test('exposes six strictly flat tools', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(['story_open', 'story_create', 'story_read', 'story_search', 'story_write_next', 'story_steer']);
    for (const { inputSchema } of TOOLS) {
      expect(inputSchema.type).toBe('object');
      expect(JSON.stringify(inputSchema)).not.toMatch(/"(anyOf|oneOf|allOf|\$ref|\$defs|items)"/);
      for (const property of Object.values(inputSchema.properties)) expect(['string', 'number', 'boolean']).toContain(property.type);
    }
  });

  test('serves them over stdio', async () => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(import.meta.dir, '../src/index.ts')], env: { HARNESS_URL: 'http://127.0.0.1:1' } }));
    cleanups.push(() => void client.close());
    expect((await client.listTools()).tools.map((t) => t.inputSchema)).toEqual(TOOLS.map((t) => t.inputSchema));
    const result = await client.callTool({ name: 'story_open', arguments: {} }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('Cannot reach the harness');
  });
});

describe('story_create', () => {
  test('reports a taken id as an error without offering to overwrite it', async () => {
    const { call, calls } = fake({
      'POST /api/stories': () => Response.json({ error: { code: 'STORY_EXISTS', message: 'exists' } }, { status: 409 }),
    });
    const result = await call('story_create', { story_id: 's1', premise: 'A lighthouse.' });
    expect(result.isError).toBe(true);
    expect(result.data.error).toContain('STORY_EXISTS');
    expect(result.data.error).toContain('was not changed');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.onConflict).toBeUndefined();
  });
});

describe('story_open', () => {
  test('lists stories, and builds the full briefing with the latest committed unit', async () => {
    const { call } = fake({
      'GET /api/stories': () => Response.json({ stories: ['s1'], summaries: [{ id: 's1', status: 'ready' }] }),
      'GET /api/stories/s1/state': () => Response.json({ narrative_profile: { preferred_cycle: 'A' }, authorIntent: 'Quiet.', units: [unit('unit_99', 'Ninety-nine.'), unit('unit_100', 'Hundred.'), unit('unit_101', 'PENDING')] }),
    });
    expect((await call('story_open')).data).toEqual({ stories: [{ id: 's1', status: 'ready' }], viewer_url: options.webUrl });
    const { data } = await call('story_open', { story_id: 's1' });
    expect(Object.keys(data)).toEqual(briefingKeys);
    expect(data.viewer_url).toBe('http://127.0.0.1:5173/?story=s1');
    expect(data.author_intent).toBe('Quiet.');
    expect(data.latest_unit).toEqual({ unit_id: 'unit_100', meaning: 'Hundred.', prose: 'Prose of unit_100.' });
  });

  test('keeps an oversized briefing within the limit and says what was cut', async () => {
    const big = 'line of canon\n'.repeat(3000);
    const { call } = fake({ 'GET /api/stories/s1/state': () => Response.json({
      narrative_profile: { style_notes: big }, authorIntent: big, reader_taste: big, timeline: `HEADER\n${big}LAST ROW`, entitiesIndex: big, deskStage: big, deskShowrunner: big,
      debts: Array.from({ length: 200 }, (_, i) => ({ debt_id: `d${i}`, status: 'OPEN', summary: 's'.repeat(400) })), units: [unit('unit_01', 'm', big)],
    }) });
    const { data } = await call('story_open', { story_id: 's1' });
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(BRIEFING_LIMIT + 400);
    expect(data.timeline).toStartWith('HEADER');
    expect(data.timeline).toEndWith('LAST ROW');
    expect(data.truncated_fields).toContain('latest_unit.prose');
  });
});

describe('story_read and story_search', () => {
  test('routes each target, slices lines and caps long content', async () => {
    const file = Array.from({ length: 2000 }, (_, i) => `row ${i + 1}`).join('\n') + '\n';
    const { call, calls } = fake({
      'GET /api/stories/s1/units/unit_01': () => new Response('a\nb\nc\n'),
      'GET /api/stories/s1/entities/mara': () => new Response('Mara.'),
      'GET /api/stories/s1/files': (_req, url) => Response.json({ path: url.searchParams.get('path'), content: file }),
    });
    expect((await call('story_read', { story_id: 's1', target: 'unit', name: 'unit_01' })).data).toEqual({ story_id: 's1', target: 'unit', path: 'units/unit_01.md', content: 'a\nb\nc', start_line: 1, end_line: 3, total_lines: 3, truncated: false });
    expect((await call('story_read', { story_id: 's1', target: 'entity', name: 'entities/mara.md' })).data.content).toBe('Mara.');
    expect((await call('story_read', { story_id: 's1', target: 'debts', start_line: 2, end_line: 3 })).data).toMatchObject({ content: 'row 2\nrow 3', start_line: 2, end_line: 3, truncated: false });
    expect(calls.at(-1)!.search).toBe('?path=debts.yaml');
    const long = (await call('story_read', { story_id: 's1', target: 'timeline' })).data;
    expect((long.content as string).length).toBeLessThanOrEqual(READ_LIMIT);
    expect(long).toMatchObject({ truncated: true, next_start_line: (long.end_line as number) + 1 });
    expect((await call('story_read', { story_id: 's1', target: 'file' })).isError).toBe(true);
    expect((await call('story_read', { story_id: 's1', target: 'entity', name: '../x' })).isError).toBe(true);
  });

  test('wraps search results and passes HTTP errors through', async () => {
    const found = { matches: [{ file: 'entities/mara.md', line: 1, text: 'Mara.' }], truncated: false };
    const { call, calls } = fake({ 'GET /api/stories/s1/search': () => Response.json(found) });
    expect((await call('story_search', { story_id: 's1', query: 'a&b', scope: 'entities' })).data).toEqual({ story_id: 's1', query: 'a&b', scope: 'entities', ...found });
    expect(calls[0]!.search).toBe('?q=a%26b&scope=entities');
    const missing = await call('story_search', { story_id: 'nope', query: 'x' });
    expect(missing).toEqual({ isError: true, data: { error: 'Harness HTTP 404 NOT_FOUND: No route GET /api/stories/nope/search' } });
    expect((await call('story_search', { story_id: '../s1', query: 'x' })).isError).toBe(true);
    expect((await call('story_search', { story_id: 's1', query: 'x', scope: 'git' })).isError).toBe(true);
  });
});

describe('story_write_next', () => {
  test('returns the committed unit, changed entities and progress', async () => {
    const { call, calls } = fake(turnRoutes('Mara left.'));
    const progress: string[] = [];
    const { data } = await call('story_write_next', { story_id: 's1', direction: 'North.' }, { progress: (m) => progress.push(m) });
    expect(data).toEqual({ story_id: 's1', unit_id: 'unit_01', meaning: 'Mara leaves.', prose: 'Mara left.', prose_truncated: false, entities_updated: ['mara'], viewer_url: `${options.webUrl}/?story=s1`, status: 'committed' });
    expect(calls.find((c) => c.key.endsWith('/turn'))!.body).toEqual({ external_input: 'North.' });
    expect(progress).toContain('Writing…');
  });

  test('caps oversized prose and points at story_read', async () => {
    const { call } = fake(turnRoutes('A sentence here. '.repeat(600)));
    const { data } = await call('story_write_next', { story_id: 's1' });
    expect((data.prose as string).length).toBeLessThanOrEqual(PROSE_LIMIT);
    expect(data.prose).toEndWith('here.');
    expect(data.prose_truncated).toBe(true);
    expect(data.full_prose).toBe('story_read(target: "unit", name: "unit_01")');
  });

  test('reports turn errors, and keeps the prose when only the commit failed', async () => {
    const failed = fake(turnRoutes('', [['error', { code: 'UPSTREAM_LLM_ERROR', message: 'down' }]]));
    expect(await failed.call('story_write_next', { story_id: 's1' })).toEqual({ isError: true, data: { error: 'Writing failed: UPSTREAM_LLM_ERROR: down' } });
    const half = fake(turnRoutes('', [['unit_ready', { unit_id: 'unit_01', text: 'Draft.' }], ['error', { message: 'lint' }]]));
    const result = await half.call('story_write_next', { story_id: 's1' });
    expect(result.isError).toBe(true);
    expect(result.data).toMatchObject({ status: 'commit_failed', prose: 'Draft.', error: 'lint' });
  });

  test('stops waiting on timeout without starting a second generation', async () => {
    const { server, calls } = fake(turnRoutes('', [['unit_ready', { unit_id: 'unit_01', text: 'Draft.' }]], true));
    const call = createTools({ ...options, writeTimeoutMs: 100, harnessUrl: `http://127.0.0.1:${server.port}` });
    expect((await call('story_write_next', { story_id: 's1' })).data).toMatchObject({ status: 'committing', unit_id: 'unit_01', prose: 'Draft.' });
    expect((await call('story_write_next', { story_id: 's1' })).data.status).toBe('still_running');
    expect(calls.filter((c) => c.key.endsWith('/turn'))).toHaveLength(1);
  });
});

describe('story_steer', () => {
  test('maps each kind to its route and body', async () => {
    const ok = () => Response.json({ ok: true });
    const { call, calls } = fake({ 'POST /api/stories/s1/steering/taste': ok, 'POST /api/stories/s1/steering/defer': ok, 'POST /api/stories/s1/steering/pivot': ok });
    for (const [kind, extra] of [['taste', {}], ['defer', { earliest_unit: 4 }], ['pivot', { target_unit: 'unit_02' }]] as const) {
      expect((await call('story_steer', { story_id: 's1', kind, instruction: 'x', ...extra })).data).toEqual({ ok: true, story_id: 's1', kind, viewer_url: `${options.webUrl}/?story=s1` });
    }
    expect(calls.map((c) => c.body)).toEqual([{ instruction: 'x' }, { summary: 'x', earliestUnit: 4 }, { targetUnitTag: 'unit_02', pivotInstruction: 'x' }]);
    expect((await call('story_steer', { story_id: 's1', kind: 'defer', instruction: 'x' })).isError).toBe(true);
    expect((await call('story_steer', { story_id: 's1', kind: 'pivot', instruction: 'x' })).isError).toBe(true);
  });
});

describe('against the real harness', () => {
  test('create, open, write, read, search and steer', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-mcp-'));
    const mock = startMockCycleServer();
    const server = createHarnessServer({ port: 0, storiesRoot: path.join(root, 'stories'), stateDir: path.join(root, 'state'), baseUrl: mock.baseUrl, modelProfile: loadModelProfile(path.resolve(import.meta.dir, '../../../profiles/gemma4_26b.yaml')) });
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }), () => mock.stop(), () => server.stop(true));
    const call = createTools({ ...options, harnessUrl: server.url.origin });
    const ok = async (name: string, args: Record<string, unknown>, context?: ToolContext) => {
      const outcome = await call(name, args, context);
      expect(outcome.data.error).toBeUndefined();
      return outcome.data as Record<string, any>;
    };

    mock.enqueueChat(2, { content: '# Author Intent\n\nA lighthouse keeper waits.' });
    const created = await ok('story_create', { story_id: 'real', title: 'The Light', premise: 'A lighthouse.', reader_taste: 'Plain prose.', cycle: 'A' });
    expect(created.narrative_profile).toMatchObject({ title: 'The Light', preferred_cycle: 'A' });
    expect(created.narrative_profile.delivery_scope).toBe('scene');
    expect(created.reader_taste).toContain('Plain prose.');
    expect(created.latest_unit.unit_id).toBe('unit_00');

    mock.enqueueChat(1, { content: JSON.stringify({ ordering: 'linear', beats: [{ beat_id: 'b1', summary: 'Rain falls.' }], canon_locks: [] }) });
    mock.enqueueChat(2, { content: JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: ['b1'], hooks_kept: [] }) });
    const unitFile = path.join(root, 'stories', 'real', 'units', 'unit_01.md');
    // Stands in for Slot 2 filling in the unit's meaning before the commit.
    mock.enqueueChat(2, { content: 'Done.', onReceive: () => writeTextNormalized(unitFile, fs.readFileSync(unitFile, 'utf8').replace('meaning: PENDING', 'meaning: Rain arrives.')) });
    const written = await ok('story_write_next', { story_id: 'real', direction: 'Let it rain.' });
    expect(written).toMatchObject({ unit_id: 'unit_01', status: 'committed', meaning: 'Rain arrives.' });
    expect(written.prose).toContain('Rain fell');

    expect((await ok('story_open', { story_id: 'real' })).latest_unit.unit_id).toBe('unit_01');
    expect((await ok('story_read', { story_id: 'real', target: 'unit' })).content).toContain('Rain fell');
    expect((await ok('story_read', { story_id: 'real', target: 'author_intent' })).content).toContain('lighthouse keeper');
    expect((await ok('story_search', { story_id: 'real', query: 'rain|snow', scope: 'units' })).matches.length).toBeGreaterThan(0);
    await ok('story_steer', { story_id: 'real', kind: 'taste', instruction: 'No rain.' });
    expect((await ok('story_read', { story_id: 'real', target: 'taste' })).content).toContain('No rain.');
  });
});
