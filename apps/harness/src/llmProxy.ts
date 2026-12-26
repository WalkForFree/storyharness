/** OpenAI-compatible pass-through to llama-server that goes through the slot scheduler. */
import type { LlamaClient, SlotScheduler } from '@story-harness/llm';

/** Client fields forwarded upstream. `id_slot` and `cache_prompt` are always set by the harness. */
const FORWARDED_FIELDS = [
  'messages', 'tools', 'tool_choice', 'stream', 'temperature', 'top_p', 'top_k', 'min_p',
  'repeat_penalty', 'max_tokens', 'chat_template_kwargs',
] as const;

function passThrough(upstream: Response, body: ConstructorParameters<typeof Response>[0], headers: Record<string, string>): Response {
  const contentType = upstream.headers.get('content-type') ?? 'application/json';
  return new Response(body, {
    status: upstream.status,
    headers: { ...headers, 'Content-Type': contentType, ...(contentType.includes('text/event-stream') ? { 'Cache-Control': 'no-cache' } : {}) },
  });
}

/** Re-streams `body` and calls `done` once, when it ends, fails or is abandoned. */
function relay(body: ReadableStream<Uint8Array>, signal: AbortSignal, done: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let finished = false;
  let abort = () => {};
  const finish = () => {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', abort);
    done();
  };
  const cancel = () => {
    void reader.cancel().catch(() => {});
    finish();
  };
  return new ReadableStream<Uint8Array>({
    start(sink) {
      abort = () => {
        try { sink.error(signal.reason); } catch { /* already closed */ }
        cancel();
      };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    async pull(sink) {
      try {
        const chunk = await reader.read();
        if (finished) return;
        if (chunk.done) {
          sink.close();
          finish();
        } else sink.enqueue(chunk.value);
      } catch (error) {
        try { sink.error(error); } catch { /* already closed */ }
        finish();
      }
    },
    cancel,
  });
}

/**
 * Resolves as soon as the upstream response can be returned. The `chat` slot stays locked
 * until the upstream body has been fully relayed, has failed, or the client has gone.
 */
export function proxyChatCompletions(
  body: Record<string, unknown>,
  signal: AbortSignal,
  client: LlamaClient,
  scheduler: SlotScheduler,
  headers: Record<string, string>
): Promise<Response> {
  const payload: Record<string, unknown> = {};
  for (const field of FORWARDED_FIELDS) if (body[field] !== undefined) payload[field] = body[field];

  return new Promise<Response>((respond, fail) => {
    scheduler.run({ role: 'chat', priority: 'HIGH', signal }, async (slotSignal, physicalSlotId) => {
      const upstream = await client.forward('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ ...payload, cache_prompt: true, id_slot: physicalSlotId }),
        signal: slotSignal,
      }, physicalSlotId);
      const stream = upstream.body;
      if (!stream || !upstream.headers.get('content-type')?.includes('text/event-stream')) {
        respond(passThrough(upstream, await upstream.arrayBuffer(), headers));
        return;
      }
      await new Promise<void>((done) => respond(passThrough(upstream, relay(stream, slotSignal, done), headers)));
    }).catch(fail);
  });
}

export async function proxyModels(signal: AbortSignal, client: LlamaClient, headers: Record<string, string>): Promise<Response> {
  const upstream = await client.forward('/v1/models', { method: 'GET', signal });
  return passThrough(upstream, await upstream.arrayBuffer(), headers);
}
