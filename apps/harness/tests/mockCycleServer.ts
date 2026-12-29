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

/**
 * Replies for the single-job genesis calls. They are recognised by prompt, so they never
 * consume a test's scripted chat queue.
 */
export interface GenesisScript {
  entities: (user: string) => string | Promise<string>;
  threads: (user: string) => string;
  desks: (user: string) => string;
  select: (user: string) => string;
  brief: (user: string) => string;
  map: (user: string) => string | Promise<string>;
  project: (user: string) => string;
  project_claims: (user: string) => string;
  reduce: (user: string) => string | Promise<string>;
}

export type MockClaim = [entities: string[], claim: string, tag?: string];

export function mapReply(claims: MockClaim[], summary = 'Watch keeping and the ferry.'): string {
  return JSON.stringify({ summary, claims: claims.map(([entities, claim, tag = 'FACT']) => ({ entities, claim, tag })) });
}

/** An obedient reducer: every claim it was given becomes a bullet of the requested section. */
export function echoReduce(user: string): string {
  const slug = user.match(/^entity_slug: (.+)$/m)![1]!;
  const claims = [...user.matchAll(/^- \[[A-Z]+\] (.+)$/gm)].map((m) => m[1]!);
  return /^Sections: Showrunner$/m.test(user)
    ? JSON.stringify({ showrunner: claims })
    : JSON.stringify({ kind: 'character', invariants: claims, stage: [`${slug} stands watch in a weathered coat.`] });
}

export function entityBlock(slug: string, kind = 'character', invariant = `${slug} keeps the watch.`): string {
  return `=== FILE: entities/${slug}.md ===
---
kind: ${kind}
status: active
source: "[[archives/wrong/path.md]]"
---
## Invariants
- ${invariant}
## Epoch: main
### Showrunner
- ${slug} hides a letter.
### Stage
- ${slug} stands watch in a weathered coat.`;
}

const DEFAULT_GENESIS: GenesisScript = {
  entities: () => entityBlock('mara'),
  threads: () => JSON.stringify({ debts: [], extracted_reader_taste: '' }),
  // Everyone in the entity index is on stage.
  desks: (user) => JSON.stringify({ lod0_full: [...user.matchAll(/^- ([a-z0-9_]+) \(/gm)].map((m) => m[1]), lod1_invariants: [], lod2_index_only: [] }),
  select: () => JSON.stringify({ sections: [] }),
  brief: () => JSON.stringify({ entity_kinds: ['character'], time_scheme: '', epistemic_cues: '', seed_entities: [] }),
  map: () => mapReply([[['mara'], 'mara keeps the watch.'], [['mara'], 'mara hides a letter.', 'SECRET']]),
  project: () => JSON.stringify({ t0_state: 'The story opens now.', established_prior_and_now: [], deferred_after_t0: [], excluded_by_premise: [], projection_notes: '' }),
  project_claims: (user) => {
    const ids = [...user.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
    return JSON.stringify({ active_ids: ids, deferred_ids: [], excluded_ids: [] });
  },
  reduce: echoReduce,
};

export interface MockCycleServer {
  genesis: GenesisScript;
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
  const genesis: GenesisScript = { ...DEFAULT_GENESIS };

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
        const messages = (body?.messages ?? []) as Array<{ content?: string }>;
        const system = String(messages[0]?.content ?? '');
        const user = String(messages[1]?.content ?? '');
        const job: keyof GenesisScript | undefined = system.startsWith('Extract story entities') ? 'entities'
          : system.includes('"extracted_reader_taste"') ? 'threads'
            : system.startsWith("Sort the story's entities") ? 'desks'
              : system.startsWith('Choose the archive sections') ? 'select'
                : system.startsWith('Read the work') ? 'brief'
                  : system.startsWith('Compile one archive chunk') ? 'map'
                    : system.startsWith('Project the User Premise') ? 'project'
                      : system.startsWith('Partition numbered claims') ? 'project_claims'
                        : system.startsWith('Synthesize one entity') ? 'reduce' : undefined;
        const step: ScriptedChatResponse = job ? { content: await genesis[job](user) } : queue.shift() ?? {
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
    genesis,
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
      Object.assign(genesis, DEFAULT_GENESIS);
      completionQueue.length = 0;
    },
    stop: () => {
      server.stop(true);
    },
  };
}
