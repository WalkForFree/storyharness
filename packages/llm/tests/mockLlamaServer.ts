import type { ToolCall } from '../src/client.ts';

export interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  body: Record<string, unknown> | null;
}

export interface MockChatScriptStep {
  content?: string;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  finish_reason?: string;
  cache_n?: number;
}

export interface MockCompletionScript {
  tokens?: string[];
  cache_n?: number;
}

export interface MockLlamaServerHandle {
  baseUrl: string;
  requests: RecordedRequest[];
  enqueueChatStep: (step: MockChatScriptStep) => void;
  setCompletionScript: (script: MockCompletionScript) => void;
  reset: () => void;
  stop: () => void;
}

function encodeSseChunk(obj: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`);
}

function encodeSseDone(): Uint8Array {
  return new TextEncoder().encode('data: [DONE]\n\n');
}

/**
 * Starts a local Bun.serve() mock llama-server simulating:
 * - POST /v1/chat/completions (SSE stream with reasoning_content, tool_calls[], timings.cache_n)
 * - POST /apply-template
 * - POST /completion (SSE stream with timings.cache_n)
 * - POST /slots/:id?action=erase
 */
export function startMockLlamaServer(): MockLlamaServerHandle {
  const requests: RecordedRequest[] = [];
  const chatQueue: MockChatScriptStep[] = [];
  let completionScript: MockCompletionScript = {
    tokens: ['Hello', ' world.'],
    cache_n: 256,
  };

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      let parsedBody: Record<string, unknown> | null = null;
      if (req.method === 'POST') {
        const text = await req.text();
        if (text.trim().length > 0) {
          parsedBody = JSON.parse(text) as Record<string, unknown>;
        }
      }

      requests.push({
        method: req.method,
        pathname: url.pathname,
        search: url.search,
        body: parsedBody,
      });

      if (req.method === 'POST' && url.pathname === '/apply-template') {
        const messages = (parsedBody?.messages ?? []) as Array<{ role: string; content: string }>;
        const rendered =
          messages.map((m) => `<|${m.role}|>\n${m.content}`).join('\n') + '\n<|assistant|>\n';
        return Response.json({ prompt: rendered });
      }

      if (req.method === 'POST' && url.pathname === '/completion') {
        const script = completionScript;
        const tokens = script.tokens ?? ['Prose output.'];
        const cacheN = script.cache_n ?? 128;

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const tok of tokens) {
              controller.enqueue(encodeSseChunk({ content: tok, stop: false }));
            }
            controller.enqueue(
              encodeSseChunk({
                content: '',
                stop: true,
                stop_type: 'eos',
                timings: { cache_n: cacheN, prompt_n: 64, predicted_n: tokens.length },
              })
            );
            controller.enqueue(encodeSseDone());
            controller.close();
          },
        });

        return new Response(stream, {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }

      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const step: MockChatScriptStep = chatQueue.shift() ?? {
          content: 'Done.',
          finish_reason: 'stop',
          cache_n: 100,
        };

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (step.reasoning_content) {
              controller.enqueue(
                encodeSseChunk({
                  id: 'chatcmpl-mock',
                  choices: [{ index: 0, delta: { reasoning_content: step.reasoning_content }, finish_reason: null }],
                })
              );
            }

            if (step.content) {
              // Emit in two chunks to verify SSE delta accumulation
              const mid = Math.max(1, Math.floor(step.content.length / 2));
              const p1 = step.content.slice(0, mid);
              const p2 = step.content.slice(mid);
              controller.enqueue(
                encodeSseChunk({
                  id: 'chatcmpl-mock',
                  choices: [{ index: 0, delta: { content: p1 }, finish_reason: null }],
                })
              );
              if (p2.length > 0) {
                controller.enqueue(
                  encodeSseChunk({
                    id: 'chatcmpl-mock',
                    choices: [{ index: 0, delta: { content: p2 }, finish_reason: null }],
                  })
                );
              }
            }

            if (step.tool_calls && step.tool_calls.length > 0) {
              for (let idx = 0; idx < step.tool_calls.length; idx++) {
                const tc = step.tool_calls[idx]!;
                const argsStr = tc.function.arguments;
                const argMid = Math.max(1, Math.floor(argsStr.length / 2));
                controller.enqueue(
                  encodeSseChunk({
                    id: 'chatcmpl-mock',
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: idx,
                              id: tc.id,
                              type: 'function',
                              function: {
                                name: tc.function.name,
                                arguments: argsStr.slice(0, argMid),
                              },
                            },
                          ],
                        },
                        finish_reason: null,
                      },
                    ],
                  })
                );
                if (argMid < argsStr.length) {
                  controller.enqueue(
                    encodeSseChunk({
                      id: 'chatcmpl-mock',
                      choices: [
                        {
                          index: 0,
                          delta: {
                            tool_calls: [
                              {
                                index: idx,
                                function: { arguments: argsStr.slice(argMid) },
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
            }

            controller.enqueue(
              encodeSseChunk({
                id: 'chatcmpl-mock',
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason: step.finish_reason ?? (step.tool_calls?.length ? 'tool_calls' : 'stop'),
                  },
                ],
                timings: {
                  cache_n: step.cache_n ?? 128,
                  prompt_n: 32,
                  predicted_n: 16,
                },
              })
            );
            controller.enqueue(encodeSseDone());
            controller.close();
          },
        });

        return new Response(stream, {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }

      if (req.method === 'POST' && url.pathname.startsWith('/slots/')) {
        return Response.json({
          erased: true,
          slot: url.pathname.split('/')[2],
          action: url.searchParams.get('action'),
        });
      }

      return new Response('Not Found', { status: 404 });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    enqueueChatStep: (step) => chatQueue.push(step),
    setCompletionScript: (script) => {
      completionScript = script;
    },
    reset: () => {
      requests.length = 0;
      chatQueue.length = 0;
    },
    stop: () => {
      server.stop(true);
    },
  };
}
