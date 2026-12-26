/** HTTP + SSE access to apps/harness. */
export class HarnessError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = 'HarnessError';
  }
}

export interface SseFrame { event: string; data: any }

export class Harness {
  constructor(readonly baseUrl: string) {}

  private async request(pathname: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      // Bun's default fetch timeout would cut off long generations.
      res = await fetch(`${this.baseUrl}${pathname}`, { ...init, timeout: false } as RequestInit);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new HarnessError(`Cannot reach the harness at ${this.baseUrl} (${(error as Error).message}). Is it running? (bun run dev:harness)`);
    }
    if (res.ok) return res;
    const text = await res.text();
    let info: { code?: string; message?: string } | undefined;
    try { info = (JSON.parse(text) as { error?: { code?: string; message?: string } }).error; } catch { /* not JSON */ }
    const detail = info?.message ?? (text.slice(0, 300) || res.statusText);
    throw new HarnessError(`Harness HTTP ${res.status}${info?.code ? ` ${info.code}` : ''}: ${detail}`, res.status, info?.code);
  }

  async json<T>(pathname: string, signal?: AbortSignal): Promise<T> {
    return (await this.request(pathname, { signal })).json() as Promise<T>;
  }

  async text(pathname: string, signal?: AbortSignal): Promise<string> {
    return (await this.request(pathname, { signal })).text();
  }

  async post<T>(pathname: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return (await this.request(pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal })).json() as Promise<T>;
  }

  /** POSTs and reads the SSE response to its end. */
  async stream(pathname: string, body: unknown, onFrame: (frame: SseFrame) => void, signal?: AbortSignal): Promise<void> {
    const res = await this.request(pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body!) {
      buffer += decoder.decode(chunk, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop()!;
      for (const block of blocks) {
        let event = 'message';
        const data: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        if (data.length) onFrame({ event, data: JSON.parse(data.join('\n')) });
      }
    }
  }
}
