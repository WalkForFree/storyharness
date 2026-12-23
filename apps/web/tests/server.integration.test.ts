import { afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient } from '../../../packages/llm/src/client';
import { createHarnessServer } from '../../harness/src/server';

const servers: ReturnType<typeof createHarnessServer>[] = [];
const dirs: string[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

it('serves the harness health route on an ephemeral port', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-web-test-')); dirs.push(root);
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot: path.join(root, 'stories'), stateDir: path.join(root, 'state') }); servers.push(server);
  const response = await fetch(new URL('/api/health', server.url));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
});

it('returns 502 on upstream LlamaError and 400 with formatted ZodError', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-err-test-')); dirs.push(root);
  const deadClient = new LlamaClient({ baseUrl: 'http://127.0.0.1:1' });
  const server = createHarnessServer({
    port: 0,
    hostname: '127.0.0.1',
    storiesRoot: path.join(root, 'stories'),
    stateDir: path.join(root, 'state'),
    client: deadClient,
  });
  servers.push(server);

  // 400 with formatted ZodError field path
  const badRes = await fetch(new URL('/api/stories', server.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'bad_zod', narrative_profile: { preferred_cycle: 'Z' } }),
  });
  expect(badRes.status).toBe(400);
  const badJson = await badRes.json() as { error: { code: string; message: string; details: unknown[] } };
  expect(badJson.error.code).toBe('VALIDATION_ERROR');
  expect(badJson.error.message).toContain('preferred_cycle');
  expect(Array.isArray(badJson.error.details)).toBe(true);

  // 502 on upstream LlamaError
  const llmRes = await fetch(new URL('/api/stories/demo/brainstorm', server.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'pitch a story' }),
  });
  expect(llmRes.status).toBe(502);
  const llmJson = await llmRes.json() as { error: { code: string; message: string; slot?: number } };
  expect(llmJson.error.code).toBe('UPSTREAM_LLM_ERROR');
  expect(llmJson.error.slot).toBe(1);
  expect(llmJson.error.message).toContain('[slot 1]');
});

it('emits SSE : keepalive comments during long ignition streams', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-sse-test-')); dirs.push(root);
  const slowServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch() {
      await Bun.sleep(120);
      return new Response('data: {"error":"slow fail"}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  try {
    const server = createHarnessServer({
      port: 0,
      hostname: '127.0.0.1',
      storiesRoot: path.join(root, 'stories'),
      stateDir: path.join(root, 'state'),
      client: new LlamaClient({ baseUrl: slowServer.url.origin }),
      sseKeepaliveMs: 25,
    });
    servers.push(server);

    const res = await fetch(new URL('/api/stories?stream=1', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ id: 'keepalive_story', premise: 'test keepalive' }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(': keepalive\n\n');
    expect(body).toContain('event: error');
    expect(body).toContain('"phase":"synthesizing_intent"');
    expect(body).toContain('slow fail');
  } finally {
    slowServer.stop(true);
  }
});
