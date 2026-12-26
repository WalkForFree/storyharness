/** Passive per-story SSE fan-out. Nothing here may throw into engine code. */

/** A subscriber this many frames behind is dropped instead of buffering without bound. */
const MAX_QUEUED_FRAMES = 10_000;

interface Subscriber {
  send(chunk: Uint8Array): void;
  close(): void;
}

export type StateChangeReason = 'taste' | 'defer' | 'pivot' | 'unit_committed' | 'profile' | 'created';

const encoder = new TextEncoder();

function frame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export class StoryEventHub {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly runs = new Map<string, number>();

  constructor(private readonly keepaliveMs: number) {}

  subscriberCount(storyId: string): number {
    return this.subscribers.get(storyId)?.size ?? 0;
  }

  /** Marks a turn or Genesis run as in flight until the returned function is called. */
  beginRun(storyId: string): () => void {
    this.runs.set(storyId, (this.runs.get(storyId) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.runs.get(storyId) ?? 1) - 1;
      if (left > 0) this.runs.set(storyId, left);
      else this.runs.delete(storyId);
    };
  }

  publish(storyId: string, event: string, data: unknown): void {
    const set = this.subscribers.get(storyId);
    if (!set?.size) return;
    let chunk: Uint8Array;
    try { chunk = frame(event, data); } catch { return; }
    for (const subscriber of set) subscriber.send(chunk);
  }

  stateChanged(storyId: string, reason: StateChangeReason): void {
    this.publish(storyId, 'state_changed', { reason });
  }

  closeStory(storyId: string): void {
    for (const subscriber of this.subscribers.get(storyId) ?? []) subscriber.close();
  }

  subscribe(storyId: string, signal: AbortSignal, headers: Record<string, string>): Response {
    let remove = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start: (sink) => {
        let timer: ReturnType<typeof setInterval> | undefined;
        const subscriber: Subscriber = {
          send: (chunk) => {
            try {
              if ((sink.desiredSize ?? 0) < -MAX_QUEUED_FRAMES) return subscriber.close();
              sink.enqueue(chunk);
            } catch {
              remove();
            }
          },
          close: () => {
            remove();
            try { sink.close(); } catch { /* already closed or cancelled */ }
          },
        };
        remove = () => {
          clearInterval(timer);
          signal.removeEventListener('abort', subscriber.close);
          const set = this.subscribers.get(storyId);
          set?.delete(subscriber);
          if (set && set.size === 0) this.subscribers.delete(storyId);
        };
        if (signal.aborted) return subscriber.close();
        const set = this.subscribers.get(storyId) ?? new Set<Subscriber>();
        set.add(subscriber);
        this.subscribers.set(storyId, set);
        signal.addEventListener('abort', subscriber.close, { once: true });
        timer = setInterval(() => subscriber.send(encoder.encode(': keepalive\n\n')), this.keepaliveMs);
        subscriber.send(frame('connected', { storyId, activeRun: this.runs.has(storyId) }));
      },
      cancel: () => remove(),
    });
    return new Response(stream, { headers: { ...headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' } });
  }
}
