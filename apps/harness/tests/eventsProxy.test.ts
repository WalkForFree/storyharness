import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, readTextNormalized } from '@story-harness/repo';
import { StoryEventHub } from '../src/eventHub.ts';
import { loadModelProfile } from '../src/profile.ts';
import { createHarnessServer, type HarnessServerOptions } from '../src/server.ts';
import { startMockCycleServer, type MockCycleServer } from './mockCycleServer.ts';

const profile = loadModelProfile(path.resolve(import.meta.dir, '../../../profiles/gemma4_26b.yaml'));
let mock: MockCycleServer;
let root: string;
let storiesRoot: string;
const cleanups: Array<() => void> = [];

beforeEach(() => {
  mock = startMockCycleServer();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-events-'));
  storiesRoot = path.join(root, 'stories');
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  mock.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

function harness(options: Partial<HarnessServerOptions> = {}) {
  const server = createHarnessServer({ port: 0, storiesRoot, stateDir: path.join(root, 'state'), baseUrl: mock.baseUrl, modelProfile: profile, ...options });
  cleanups.push(() => server.stop(true));
  const url = (p: string) => new URL(p, server.url);
  const post = (p: string, body: unknown, init: RequestInit = {}) => fetch(url(p), { method: 'POST', body: JSON.stringify(body), ...init });
  return { server, url, post };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
}

/** Reads an SSE endpoint in the background. */
async function listen(url: URL) {
  const controller = new AbortController();
  cleanups.push(() => controller.abort());
  const res = await fetch(url, { signal: controller.signal });
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const state = { text: '' };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) state.text += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
  const events = () => state.text.split('\n\n').flatMap((block) => {
    const event = block.match(/^event: (.*)$/m)?.[1];
    const data = block.match(/^data: (.*)$/m)?.[1];
    return event && data ? [{ event, data: JSON.parse(data) as Record<string, unknown> }] : [];
  });
  const names = () => events().map((e) => e.event);
  return { state, events, names, abort: () => controller.abort() };
}

/** Captures the server's private hub so disconnect cleanup can be observed. */
function captureHub() {
  const original = StoryEventHub.prototype.subscribe;
  const captured: { hub?: StoryEventHub } = {};
  StoryEventHub.prototype.subscribe = function (this: StoryEventHub, ...args) {
    captured.hub = this;
    return original.apply(this, args);
  };
  cleanups.push(() => { StoryEventHub.prototype.subscribe = original; });
  return captured;
}

const audit = { content: JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: ['b1'], hooks_kept: [] }) };
const beats = { content: JSON.stringify({ ordering: 'linear', beats: [{ beat_id: 'b1', summary: 'Rain falls.' }], canon_locks: [] }) };

describe('GET /api/stories/:id/events', () => {
  test('fans a turn out to every subscriber and drops disconnected ones without stopping the engine', async () => {
    const captured = captureHub();
    initStoryRepo(path.join(storiesRoot, 's1'), { profile: { preferred_cycle: 'A' } });
    const { url, post } = harness({ sseKeepaliveMs: 20 });
    const a = await listen(url('/api/stories/s1/events'));
    const b = await listen(url('/api/stories/s1/events'));
    const leaver = await listen(url('/api/stories/s1/events'));
    await waitFor(() => a.names().includes('connected') && b.names().includes('connected'), 'connected');
    expect(a.events()[0]).toEqual({ event: 'connected', data: { storyId: 's1', activeRun: false } });
    await waitFor(() => a.state.text.includes(': keepalive\n\n'), 'keepalive');
    expect(captured.hub!.subscriberCount('s1')).toBe(3);

    mock.enqueueChat(1, beats);
    mock.enqueueChat(2, audit);
    // The third subscriber leaves while Slot 0 is generating.
    mock.enqueueCompletion({ tokens: ['Rain ', 'fell.'], delayMs: 50, onReceive: () => leaver.abort() });
    const turn = await (await post('/api/stories/s1/turn', { mode: 'coldStart' })).text();
    expect(turn).toContain('event: unit_ready');
    expect(turn).not.toContain('event: state_changed');

    for (const sub of [a, b]) {
      await waitFor(() => sub.events().some((e) => e.event === 'status' && e.data.status === 'complete'), 'completion');
      expect(sub.names()).toEqual(expect.arrayContaining(['status', 'token', 'unit_ready', 'signals', 'state_changed']));
      expect(sub.events().find((e) => e.event === 'state_changed')?.data).toEqual({ reason: 'unit_committed' });
    }
    await waitFor(() => captured.hub!.subscriberCount('s1') === 2, 'leaver cleanup');
    a.abort();
    b.abort();
    await waitFor(() => captured.hub!.subscriberCount('s1') === 0, 'full cleanup');
  });

  test('emits state_changed for profile, taste, deferral and pin mutations', async () => {
    initStoryRepo(path.join(storiesRoot, 's2'));
    fs.writeFileSync(path.join(storiesRoot, 's2', 'debts.yaml'), 'debts:\n  - debt_id: d1\n    type: UNEXPLAINED_DEBT\n    summary: A bell.\n    entities: []\n    status: OPEN\n    created_unit: 0\n');
    const { url, post } = harness();
    const sub = await listen(url('/api/stories/s2/events'));
    expect((await fetch(url('/api/stories/s2/profile'), { method: 'PATCH', body: JSON.stringify({ agency_lock: true }) })).status).toBe(200);
    expect((await post('/api/stories/s2/steering/taste', { instruction: 'No rain.' })).status).toBe(200);
    expect((await post('/api/stories/s2/steering/defer', { summary: 'The bell', earliestUnit: 4 })).status).toBe(200);
    expect((await post('/api/stories/s2/debts/d1/pin', {})).status).toBe(200);
    const reasons = () => sub.events().filter((e) => e.event === 'state_changed').map((e) => e.data.reason);
    await waitFor(() => reasons().length === 4, 'mutations');
    expect(reasons()).toEqual(['profile', 'taste', 'defer', 'defer']);
  });

  test.each([['a plain', {}], ['a streaming', { Accept: 'text/event-stream' }]])('fans out Genesis for %s create request', async (_label, headers) => {
    mock.enqueueChat(2, { content: '# Author Intent\n\nA lighthouse keeper waits.' });
    const { url, post } = harness();
    const sub = await listen(url('/api/stories/g1/events'));
    const res = await post('/api/stories', { id: 'g1', premise: 'A lighthouse.' }, { headers });
    await res.text();
    await waitFor(() => sub.names().includes('state_changed'), 'created');
    expect(sub.names()).toEqual(expect.arrayContaining(['phase', 'token', 'ready']));
    expect(sub.events().find((e) => e.event === 'state_changed')?.data).toEqual({ reason: 'created' });
  });

  test('reports a failed plain Genesis to subscribers', async () => {
    const { url, post } = harness({ baseUrl: 'http://127.0.0.1:1' });
    const sub = await listen(url('/api/stories/g2/events'));
    expect((await post('/api/stories', { id: 'g2', premise: 'x' })).status).toBe(502);
    await waitFor(() => sub.names().includes('error'), 'error');
    expect(sub.events().find((e) => e.event === 'error')?.data.status).toBe('failed');
  });
});

/** llama-server stand-in whose chat stream stays open until the client aborts or `finish()` runs. */
function startUpstream() {
  const seen: Array<Record<string, unknown>> = [];
  const state = { aborted: 0, finish: () => {} };
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === '/v1/models') return Response.json({ data: [{ id: 'mock-model' }] });
    if (pathname !== '/v1/chat/completions') return new Response('Not found', { status: 404 });
    const body = await req.json() as Record<string, unknown>;
    seen.push(body);
    if (body.max_tokens === 13) return Response.json({ error: { message: 'too long' } }, { status: 400 });
    if (!body.stream) return Response.json({ choices: [{ message: { content: 'hi' } }] });
    req.signal.addEventListener('abort', () => { state.aborted++; });
    return new Response(new ReadableStream<Uint8Array>({ start(sink) {
      sink.enqueue(new TextEncoder().encode('data: {"n":1}\n\n'));
      state.finish = () => { sink.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); sink.close(); };
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  cleanups.push(() => server.stop(true));
  return { baseUrl: `http://127.0.0.1:${server.port}`, seen, state };
}

const messages = [{ role: 'user', content: 'hello' }];

describe('OpenAI proxy', () => {
  test.each([[3, 2], [4, 3]])('with %i slots pins chat to slot %i and forwards only the allowed fields', async (totalSlots, slot) => {
    const upstream = startUpstream();
    const scheduler = new SlotScheduler({ totalSlots });
    const { post } = harness({ baseUrl: upstream.baseUrl, scheduler });
    const fields = { messages, tools: [], tool_choice: 'auto', stream: false, temperature: 0.4, top_p: 0.9, top_k: 40, min_p: 0.05, repeat_penalty: 1.1, max_tokens: 20, chat_template_kwargs: { enable_thinking: false } };
    const res = await post('/v1/chat/completions', { ...fields, id_slot: 0, cache_prompt: false, model: 'ignored' });
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ choices: [{ message: { content: 'hi' } }] });
    expect(upstream.seen[0]).toEqual({ ...fields, id_slot: slot, cache_prompt: true });
    expect(scheduler.getActiveCount()).toBe(0);
  });

  test('schedules under role chat', async () => {
    const upstream = startUpstream();
    const scheduler = new SlotScheduler();
    const roles: unknown[] = [];
    const run = scheduler.run.bind(scheduler);
    scheduler.run = (opts, fn) => { roles.push(opts.role); return run(opts, fn); };
    const { post } = harness({ baseUrl: upstream.baseUrl, scheduler });
    await (await post('/v1/chat/completions', { messages })).text();
    expect(roles).toEqual(['chat']);
  });

  test('holds the slot for the whole stream and releases it on completion', async () => {
    const upstream = startUpstream();
    const scheduler = new SlotScheduler();
    const { post } = harness({ baseUrl: upstream.baseUrl, scheduler });
    const res = await post('/v1/chat/completions', { messages, stream: true });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(scheduler.getActiveSlots()).toEqual([2]);
    upstream.state.finish();
    expect(await res.text()).toBe('data: {"n":1}\n\ndata: [DONE]\n\n');
    await waitFor(() => scheduler.getActiveCount() === 0, 'release');
  });

  test('aborts upstream and releases the slot when the client goes away', async () => {
    const upstream = startUpstream();
    const scheduler = new SlotScheduler();
    const { post } = harness({ baseUrl: upstream.baseUrl, scheduler });
    const holder = new AbortController();
    const res = await post('/v1/chat/completions', { messages, stream: true }, { signal: holder.signal });
    await res.body!.getReader().read();
    // A second request queues behind the first and is abandoned before it gets the slot.
    const waiter = new AbortController();
    const queued = post('/v1/chat/completions', { messages, stream: true }, { signal: waiter.signal }).catch(() => 'aborted');
    await waitFor(() => scheduler.getQueueLength() === 1, 'queued');
    waiter.abort();
    await waitFor(() => scheduler.getQueueLength() === 0, 'dequeued');
    holder.abort();
    await waitFor(() => scheduler.getActiveCount() === 0 && upstream.state.aborted === 1, 'release');
    expect(await queued).toBe('aborted');
    expect(upstream.seen).toHaveLength(1);
  });

  test('passes upstream errors through, releases the slot, and serves /v1/models', async () => {
    const upstream = startUpstream();
    const scheduler = new SlotScheduler();
    const { url, post } = harness({ baseUrl: upstream.baseUrl, scheduler });
    const res = await post('/v1/chat/completions', { messages, max_tokens: 13 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { message: 'too long' } });
    expect(scheduler.getActiveCount()).toBe(0);
    expect((await post('/v1/chat/completions', { messages: [] })).status).toBe(400);
    expect(await (await fetch(url('/v1/models'))).json()).toEqual({ data: [{ id: 'mock-model' }] });
  });
});

describe('POST /api/stories pre-seeding', () => {
  const files = (id: string) => ({
    profile: YAML.parse(readTextNormalized(path.join(storiesRoot, id, 'narrative_profile.yaml'))) as Record<string, unknown>,
    taste: readTextNormalized(path.join(storiesRoot, id, 'reader_taste.md')),
  });

  test('writes reader taste and profile overrides before the first model call', async () => {
    let atFirstCall: ReturnType<typeof files> | undefined;
    mock.enqueueChat(2, { content: '# Author Intent\n\nA lighthouse keeper waits.', onReceive: () => { atFirstCall = files('p1'); } });
    const { post } = harness();
    const res = await post('/api/stories', {
      id: 'p1', premise: 'A lighthouse.', readerTaste: 'Short sentences.',
      narrativeProfile: { presetId: 'long_form_novel', title: 'Salt Harbor', cycle: 'B', deliveryScope: 'One scene', agencyLock: true, strictEngine: true, beatQueueMax: 3, chapterMarkers: false },
    });
    expect(res.status).toBe(201);
    const expected = { title: 'Salt Harbor', preferred_cycle: 'B', delivery_scope: 'One scene', agency_lock: true, strict_engine_authority: true, beat_queue_max: 3, chapter_markers: false };
    expect(atFirstCall?.profile).toMatchObject(expected);
    expect(atFirstCall?.taste).toBe('# Reader Taste\n\nShort sentences.\n');
    expect(files('p1').profile).toMatchObject(expected);
    expect(files('p1').taste).toContain('Short sentences.');
  });

  test('applies a preset alone and rejects bad overrides without creating anything', async () => {
    mock.enqueueChat(2, { content: '# Author Intent\n\nA lighthouse keeper waits.' });
    const { post } = harness();
    expect((await post('/api/stories', { id: 'p2', premise: 'x', narrativeProfile: { presetId: 'long_form_novel' } })).status).toBe(201);
    expect(files('p2').profile).toMatchObject({ preferred_cycle: 'A', beat_queue_max: 6, chapter_markers: true });
    for (const bad of [{ narrativeProfile: { presetId: 'nope' } }, { narrativeProfile: { beatQueueMax: 99 } }, { narrativeProfile: { agency_lock: true } }, { readerTaste: 5 }]) {
      expect((await post('/api/stories', { id: 'p3', premise: 'x', ...bad })).status).toBe(400);
    }
    expect(fs.existsSync(path.join(storiesRoot, 'p3'))).toBe(false);
  });
});

describe('POST /api/stories/:id/consult', () => {
  test('returns a brief from Slot 2', async () => {
    initStoryRepo(path.join(storiesRoot, 'c1'));
    mock.enqueueChat(2, { content: 'The bell is bronze.' });
    const { post } = harness();
    const res = await post('/api/stories/c1/consult', { question: 'What is the bell?', verbatim: true });
    expect(await res.json()).toEqual({ brief: 'The bell is bronze.' });
    const sent = JSON.stringify(mock.requests.at(-1)?.body?.messages);
    expect(sent).toContain('What is the bell?');
    expect(sent).toContain('Verbatim quotes required: yes');
    expect((await post('/api/stories/c1/consult', {})).status).toBe(400);
    expect((await post('/api/stories/missing/consult', { question: 'x' })).status).toBe(404);
  });

  test('waits for the turn in flight before starting', async () => {
    initStoryRepo(path.join(storiesRoot, 'c2'), { profile: { preferred_cycle: 'A' } });
    mock.enqueueChat(1, beats);
    mock.enqueueChat(2, audit);
    const order: string[] = [];
    let consulted: Promise<Response> | undefined;
    const { post } = harness();
    mock.enqueueCompletion({ tokens: ['Rain.'], delayMs: 100, onReceive: () => {
      consulted = post('/api/stories/c2/consult', { question: 'order-probe' }).then((r) => { order.push('consult'); return r; });
    } });
    const turn = await (await post('/api/stories/c2/turn', { mode: 'coldStart' })).text();
    expect(turn).toContain('event: unit_ready');
    order.push('turn');
    expect((await consulted!).status).toBe(200);
    expect(order).toEqual(['turn', 'consult']);
  });
});
