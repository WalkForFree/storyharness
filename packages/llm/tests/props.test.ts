import { expect, test } from 'bun:test';
import { LlamaClient } from '../src/index.ts';

test('fetchProps caches real responses only, not aborts or HTTP errors', async () => {
  let status = 500;
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      calls++;
      return status === 200
        ? Response.json({ total_slots: 3, default_generation_settings: { n_ctx: 40960 } })
        : new Response('no', { status });
    },
  });
  const saved = [process.env.FALLBACK_N_CTX, process.env.LLAMA_CTX_LIMIT];
  delete process.env.FALLBACK_N_CTX;
  delete process.env.LLAMA_CTX_LIMIT;
  try {
    const client = new LlamaClient({ baseUrl: `http://127.0.0.1:${server.port}` });
    expect(await client.fetchProps(8000, AbortSignal.abort())).toMatchObject({ nCtx: 8000, source: 'fallback' });
    expect(await client.fetchProps(8000)).toMatchObject({ nCtx: 8000, source: 'fallback' });
    status = 200;
    expect(await client.fetchProps(8000)).toMatchObject({ nCtx: 40960, totalSlots: 3, source: 'props' });
    const after = calls;
    await client.fetchProps(8000);
    expect(calls).toBe(after);
  } finally {
    [process.env.FALLBACK_N_CTX, process.env.LLAMA_CTX_LIMIT].forEach((_, i) => {
      const key = i === 0 ? 'FALLBACK_N_CTX' : 'LLAMA_CTX_LIMIT';
      if (saved[i] !== undefined) process.env[key] = saved[i];
    });
    server.stop(true);
  }
});
