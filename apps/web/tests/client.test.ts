import { afterEach, describe, expect, it } from 'bun:test';
import { ApiError, api, parseErrorResponse } from '../src/api/client';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('web api client error parsing', () => {
  it('parses nested structured error JSON into ApiError', async () => {
    const res = new Response(
      JSON.stringify({
        error: {
          code: 'UPSTREAM_LLM_ERROR',
          phase: 'synthesizing_intent',
          message: '[slot 2] upstream failed',
          details: { upstreamStatus: 503 },
        },
      }),
      { status: 502, headers: { 'Content-Type': 'application/json' } }
    );
    const err = await parseErrorResponse(res);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(502);
    expect(err.code).toBe('UPSTREAM_LLM_ERROR');
    expect(err.phase).toBe('synthesizing_intent');
    expect(err.message).toBe('[slot 2] upstream failed');
    expect(err.details).toEqual({ upstreamStatus: 503 });
  });

  it('preserves plain-text 502 proxy errors', async () => {
    const res = new Response('Bad Gateway: connection refused by 127.0.0.1:3000', {
      status: 502,
      headers: { 'Content-Type': 'text/plain' },
    });
    const err = await parseErrorResponse(res);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(502);
    expect(err.message).toContain('Bad Gateway: connection refused by 127.0.0.1:3000');
  });

  it('surfaces error bodies for unit() and entity()', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'unit_99 not found' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    await expect(api.unit('demo', 'unit_99')).rejects.toThrow('unit_99 not found');
    await expect(api.entity('demo', 'ghost')).rejects.toThrow('unit_99 not found');
  });
});
