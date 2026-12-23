import { parseErrorResponse } from './client';

export type HarnessEvent = 'token' | 'unit_ready' | 'signals' | 'status' | 'phase' | 'progress' | 'ready' | 'error';
export type GenesisStep = 'repo' | 'archives' | 'entities' | 'intent' | 'unit_00';
export type GenesisStepStatus = 'pending' | 'skipped' | 'running' | 'done' | 'failed' | 'paused';
export interface GenesisCheckpointEvent { phase?: string; message?: string; step?: GenesisStep; status?: GenesisStepStatus }
export interface GenesisSseError {
  code?: string;
  message?: string;
  phase?: string;
  recoverable?: boolean;
  reason?: 'max_steps' | 'max_duration';
  stepsUsed?: number;
  maxSteps?: number;
  elapsedMs?: number;
  maxDurationMs?: number;
}
export interface SseFrame { event: HarnessEvent | string; data: unknown }
export interface ReadSseOptions { expectTerminalEvents?: string[] }

/** Decode a POST response body as SSE, safely preserving frames split across arbitrary byte chunks. */
export async function readSse(
  response: Response,
  onEvent: (frame: SseFrame) => void,
  signal?: AbortSignal,
  options?: ReadSseOptions
): Promise<void> {
  if (!response.ok) throw await parseErrorResponse(response);
  if (!response.body) throw new Error('Streaming response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const terminalSet = options?.expectTerminalEvents?.length ? new Set(options.expectTerminalEvents) : null;
  let sawTerminal = false;
  const dispatch = (block: string) => {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (!data.length) return;
    if (terminalSet?.has(event)) sawTerminal = true;
    const raw = data.join('\n');
    let parsed: unknown = raw;
    try { parsed = JSON.parse(raw); } catch { /* SSE permits plain text data. */ }
    onEvent({ event, data: parsed });
  };
  try {
    while (true) {
      if (signal?.aborted) { await reader.cancel(); throw new DOMException('Aborted', 'AbortError'); }
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        dispatch(block);
      }
      if (done) { if (buffer.trim()) dispatch(buffer); break; }
    }
  } finally { reader.releaseLock(); }

  if (terminalSet && !sawTerminal) {
    throw new Error('Stream ended unexpectedly before completion (possible proxy or timeout disconnect).');
  }
}

export async function postSse(
  url: string,
  body: unknown,
  onEvent: (frame: SseFrame) => void,
  signal?: AbortSignal,
  options?: ReadSseOptions,
  keepDraft = false
): Promise<void> {
  const target = keepDraft ? `${url}${url.includes('?') ? '&' : '?'}keep=1` : url;
  const response = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(body), signal });
  await readSse(response, onEvent, signal, options);
}
