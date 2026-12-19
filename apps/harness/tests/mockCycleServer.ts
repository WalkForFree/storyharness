import type { ToolCall } from '@story-harness/llm';

export interface ScriptedChatResponse {
  content?: string;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  finish_reason?: string;
  cache_n?: number;
  prompt_n?: number;
  predicted_n?: number;
  delayMs?: number;
  onReceive?: (body: Record<string, unknown>) => void;
}

export interface ScriptedCompletionResponse {
  tokens: string[];
  cache_n?: number;
  delayMs?: number;
  onReceive?: (body: Record<string, unknown>) => void;
}

export interface RecordedCycleRequest {
  slotId: number | null;
  pathname: string;
  body: Record<string, unknown> | null;
  timestamp: number;
}

function encodeSse(obj: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`);
}

export interface MockCycleServer {
  baseUrl: string;
  requests: RecordedCycleRequest[];
  enqueueChat: (slotId: number, step: ScriptedChatResponse) => void;
  enqueueCompletion: (step: ScriptedCompletionResponse) => void;
  reset: () => void;
  stop: () => void;
}

/**
 * Slot-aware mock llama-server forCycle A and Session Zero integration tests.
 */
export function startMockCycleServer(): MockCycleServer {
  const requests: RecordedCycleRequest[] = [];
  const chatQueues = new Map<number, ScriptedChatResponse[]>();
  const completionQueue: ScriptedCompletionResponse[] = [];

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      let body: Record<string, unknown> | null = null;
      if (req.method === 'POST') {
        const raw = await req.text();
        if (raw.trim().length > 0) {
          body = JSON.parse(raw) as Record<string, unknown>;
        }
      }

      const slotId = typeof body?.id_slot === 'number' ? body.id_slot : null;
      requests.push({
        slotId,
        pathname: url.pathname,
        body,
        timestamp: Date.now(),
      });

      if (req.method === 'POST' && url.pathname === '/apply-template') {
        const messages = (body?.messages ?? []) as Array<{ role: string; content: string }>;
        const prompt =
          messages.map((m) => `<|${m.role}|>\n${m.content}`).join('\n') + '\n<|assistant|>\n';
        return Response.json({ prompt });
      }

      if (req.method === 'POST' && url.pathname === '/completion') {
        const script = completionQueue.shift() ?? {
          tokens: ['Rain fell across the harbor.'],
          cache_n: 200,
        };
        script.onReceive?.(body ?? {});
        if (script.delayMs) await Bun.sleep(script.delayMs);

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const tok of script.tokens) {
              controller.enqueue(encodeSse({ content: tok, stop: false }));
            }
            controller.enqueue(
              encodeSse({
                content: '',
                stop: true,
                stop_type: 'eos',
                timings: {
                  cache_n: script.cache_n ?? 250,
                  prompt_n: 50,
                  predicted_n: script.tokens.length,
                },
              })
            );
            controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      }

      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const queue = chatQueues.get(slotId ?? 1) ?? [];
        const step: ScriptedChatResponse = queue.shift() ?? {
          content: 'Done.',
          finish_reason: 'stop',
          cache_n: 120,
        };
        step.onReceive?.(body ?? {});
        if (step.delayMs) await Bun.sleep(step.delayMs);

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (step.reasoning_content) {
              controller.enqueue(
                encodeSse({
                  choices: [
                    { index: 0, delta: { reasoning_content: step.reasoning_content }, finish_reason: null },
                  ],
                })
              );
            }
            if (step.content) {
              controller.enqueue(
                encodeSse({
                  choices: [{ index: 0, delta: { content: step.content }, finish_reason: null }],
                })
              );
            }
            if (step.tool_calls && step.tool_calls.length > 0) {
              for (let i = 0; i < step.tool_calls.length; i++) {
                const tc = step.tool_calls[i]!;
                controller.enqueue(
                  encodeSse({
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: i,
                              id: tc.id,
                              type: 'function',
                              function: {
                                name: tc.function.name,
                                arguments: tc.function.arguments,
                              },
                            },
                          ],
                        },
                        finish_reason: null,
                      },
                    ],
                  })
                );
              }
            }
            controller.enqueue(
              encodeSse({
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason:
                      step.finish_reason ?? (step.tool_calls?.length ? 'tool_calls' : 'stop'),
                  },
                ],
                timings: {
                  cache_n: step.cache_n ?? 180,
                  prompt_n: step.prompt_n ?? 100,
                  predicted_n: step.predicted_n ?? 40,
                },
              })
            );
            controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      }

      if (req.method === 'POST' && url.pathname.startsWith('/slots/')) {
        return Response.json({ erased: true });
      }

      return new Response('Not found', { status: 404 });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    enqueueChat: (slotId, step) => {
      const list = chatQueues.get(slotId) ?? [];
      list.push(step);
      chatQueues.set(slotId, list);
    },
    enqueueCompletion: (step) => {
      completionQueue.push(step);
    },
    reset: () => {
      requests.length = 0;
      chatQueues.clear();
      completionQueue.length = 0;
    },
    stop: () => {
      server.stop(true);
    },
  };
}
