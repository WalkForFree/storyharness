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
  route: (user: string) => string | Promise<string>;
  distill: (user: string) => string | Promise<string>;
  project: (user: string) => string;
  sort: (user: string) => string | Promise<string>;
  slugs: (user: string) => string;
  dedupe: (user: string) => string;
}

/** Files every block of every section under each of `slugs`. */
export function routeAll(user: string, ...slugs: string[]): string {
  const sections = user.split(/^=== SECTION \d+ ===$/m);
  const reply = (text: string) => {
    const ids = [...text.matchAll(/^\[(B\d+)\]/gm)].map((m) => m[1]).join(', ');
    return (ids ? slugs.map((slug) => `${slug}: ${ids}`) : []).join('\n') || 'none';
  };
  return sections.length === 1 ? reply(user)
    : sections.slice(1).map((text, i) => `=== SECTION ${i + 1} ===\n${reply(text)}`).join('\n');
}

/** An obedient distiller: each passage line is a bullet, FACT unless it already carries a kind. */
export function echoDistill(user: string): string {
  const passages = user.slice(user.indexOf('### Source:')).split('\n')
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => line.replace(/^(?:\[(?:open|override)\]\s*)*/, '').replace(/^\s*[-*+]\s+/, ''));
  return passages.map((line) => /^(FACT|BELIEF|SECRET|CRAFT|OPEN)\b[^|]*\|/.test(line) ? line : `FACT|${line}`).join('\n') || 'NONE';
}

export const sortBullets = (user: string) =>
  [...user.matchAll(/^(\d+)\. (FACT|BELIEF|SECRET)[^|\n]*\|(.*)$/gm)].map((m) => ({ id: Number(m[1]), tag: m[2]!, text: m[3]! }));

/** FACT goes to INV ("Now:" lines to STAGE, "[P7]" lines to SHOW), the rest to SHOW. */
export function echoSort(user: string): string {
  const lines: Record<string, number[]> = { INV: [], STAGE: [], SHOW: [] };
  for (const { id, tag, text } of sortBullets(user)) {
    const place = tag === 'SECRET' || tag === 'BELIEF' || text.includes('[P7]') ? 'SHOW' : text.startsWith('Now:') ? 'STAGE' : 'INV';
    lines[place]!.push(id);
  }
  return ['KIND: character', ...Object.entries(lines).filter(([, ids]) => ids.length > 0).map(([k, ids]) => `${k}: ${ids.join(', ')}`)].join('\n');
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
  route: (user) => routeAll(user, 'mara'),
  distill: echoDistill,
  project: () => JSON.stringify({ t0_state: 'The story opens now.', established_prior: [], active_now: [], deferred_after_t0: [], excluded_by_premise: [], projection_notes: '' }),
  sort: echoSort,
  slugs: () => '',
  dedupe: () => 'NONE',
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
                  : system.startsWith('Route numbered paragraph blocks') ? 'route'
                  : system.startsWith('Extract what the source passages') ? 'distill'
                    : system.startsWith('Project the User Premise') ? 'project'
                      : system.startsWith("Sort one entity's numbered bullets") ? 'sort'
                        : system.startsWith('Tidy the new bucket names') ? 'slugs'
                          : system.startsWith('Find repeated statements') ? 'dedupe' : undefined;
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
