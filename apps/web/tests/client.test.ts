import { afterEach, describe, expect, it } from 'bun:test';
import { ApiError, api, parseErrorResponse } from '../src/api/client';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('web api client error parsing', () => {
  it('lists, saves, and switches model profiles with encoded filenames', async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (calls.length === 1) return Response.json({ active: 'active.yaml', profiles: [] });
      if (calls.length === 2) return Response.json({ file: 'new profile.yaml', profile: {}, rawYaml: '{}\n', isActive: false, requiresReload: false });
      return Response.json({ active: 'new profile.yaml', profile: {}, loadedStoriesCount: 0 });
    }) as typeof fetch;
    expect(await api.listProfiles()).toEqual({ active: 'active.yaml', profiles: [] });
    await api.saveProfile('new profile.yaml', { rawYaml: 'name: new\n' });
    await api.setActiveProfile('new profile.yaml');
    expect(calls.map((call) => [call.url, call.method])).toEqual([['/api/profiles', undefined], ['/api/profiles/new%20profile.yaml', 'PUT'], ['/api/profiles/active', 'POST']]);
  });
  it('patchProfile sends an encoded story id and typed profile patch', async () => {
    let requested = '';
    let requestBody = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requested = String(input);
      requestBody = String(init?.body ?? '');
      return Response.json({ narrative_profile: { preferred_cycle: 'B', delivery_scope: 'chapter', agency_lock: true, strict_engine_authority: false } });
    }) as typeof fetch;
    const result = await api.patchProfile('harbor & rain', { preferred_cycle: 'B' });
    expect(requested).toBe('/api/stories/harbor%20%26%20rain/profile');
    expect(JSON.parse(requestBody)).toEqual({ preferred_cycle: 'B' });
    expect(result.narrative_profile.preferred_cycle).toBe('B');
  });

  it('deleteStory calls the encoded draft endpoint', async () => {
    let requested = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => { requested = String(input); return Response.json({ ok: true, id: 'draft & one' }); }) as typeof fetch;
    await expect(api.deleteStory('draft & one')).resolves.toEqual({ ok: true, id: 'draft & one' });
    expect(requested).toBe('/api/stories/draft%20%26%20one');
  });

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
