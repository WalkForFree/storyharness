import fs from 'node:fs';

export type SlotId = 0 | 1 | 2;

export interface ToolCallFunction {
  name: string;
  arguments: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: ToolCallFunction;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface OpenAIToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlamaTimings {
  cache_n?: number;
  prompt_n?: number;
  predicted_n?: number;
  prompt_ms?: number;
  predicted_ms?: number;
  [key: string]: unknown;
}

export interface LlamaTelemetryEvent {
  endpoint: '/v1/chat/completions' | '/completion';
  slotId: number;
  latencyMs: number;
  timings?: LlamaTimings;
}

export interface LlamaClientOptions {
  baseUrl?: string;
  apiKey?: string;
  skipZrokInterstitial?: boolean;
  slot0Url?: string;
  slot1Url?: string;
  slot2Url?: string;
  defaultThinkingPrefill?: string;
  onTelemetry?: (event: LlamaTelemetryEvent) => void;
  traceLogger?: (entry: Record<string, unknown>) => void;
  traceFile?: string;
}

export interface ChatCompletionsOptions {
  id_slot: SlotId | number;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  tools?: OpenAIToolDefinition[];
  tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };
  response_format?: Record<string, unknown>;
  chat_template_kwargs?: Record<string, unknown>;
  cache_prompt?: boolean;
  stop?: string[];
  signal?: AbortSignal;
  onToken?: (token: string, kind: 'content' | 'reasoning_content') => void;
  reasoning_budget_tokens?: number;
  reasoning_budget_message?: string;
}

export interface ChatCompletionResult {
  content: string;
  reasoning_content: string;
  tool_calls: ToolCall[];
  finish_reason: string | null;
  timings?: LlamaTimings;
}

export interface ApplyTemplateAndCompleteOptions {
  id_slot?: SlotId | number;
  messages: ChatMessage[];
  suppressThinking?: boolean;
  thinkingPrefill?: string;
  cache_prompt?: boolean;
  temperature?: number;
  min_p?: number;
  top_p?: number;
  top_k?: number;
  dry_multiplier?: number;
  repeat_penalty?: number;
  dry_base?: number;
  dry_allowed_length?: number;
  xtc_probability?: number;
  xtc_threshold?: number;
  n_predict?: number;
  stop?: string[];
  signal?: AbortSignal;
  onToken?: (token: string) => void;
}

export interface CompletionResult {
  prompt: string;
  content: string;
  timings?: LlamaTimings;
  stop_type?: string;
  stopping_word?: string;
}

export interface EraseSlotResult {
  ok: true;
  slotId: number;
  data?: unknown;
}

const DEFAULT_THINKING_PREFILL = '';

/**
 * Parses a Server-Sent Events (SSE) HTTP body incrementally, yielding parsed JSON payloads.
 */
async function* parseSseJsonStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const abortListener = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    signal.addEventListener('abort', abortListener, { once: true });
  }

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, '');
        buffer = buffer.slice(newlineIdx + 1);

        if (!line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') {
          if (dataStr === '[DONE]') return;
          continue;
        }
        yield JSON.parse(dataStr) as Record<string, unknown>;
      }
    }

    buffer += decoder.decode();
    if (buffer.trim().startsWith('data:')) {
      const dataStr = buffer.trim().slice(5).trim();
      if (dataStr && dataStr !== '[DONE]') {
        yield JSON.parse(dataStr) as Record<string, unknown>;
      }
    }
  } finally {
    if (signal) {
      signal.removeEventListener('abort', abortListener);
    }
    reader.releaseLock();
  }
}

/**
 * HTTP/SSE client for llama-server (-np 3 -kvu) supporting:
 * - POST /v1/chat/completions (streaming SSE with tool_calls, reasoning_content, timings.cache_n)
 * - POST /apply-template -> POST /completion (Slot 0 native samplers & thinking prefill)
 * - POST /slots/:id?action=erase
 */
export class LlamaClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly skipZrokInterstitial: boolean;
  private readonly slotUrls: Record<number, string | undefined>;
  private readonly defaultThinkingPrefill: string;
  private readonly onTelemetry?: (event: LlamaTelemetryEvent) => void;
  private readonly traceLogger?: (entry: Record<string, unknown>) => void;
  private readonly traceFile?: string;

  constructor(options: LlamaClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.skipZrokInterstitial = options.skipZrokInterstitial ?? false;
    this.slotUrls = {
      0: options.slot0Url?.replace(/\/+$/, ''),
      1: options.slot1Url?.replace(/\/+$/, ''),
      2: options.slot2Url?.replace(/\/+$/, ''),
    };
    this.defaultThinkingPrefill = options.defaultThinkingPrefill ?? DEFAULT_THINKING_PREFILL;
    this.onTelemetry = options.onTelemetry;
    this.traceLogger = options.traceLogger;
    this.traceFile = options.traceFile ?? process.env.LLAMA_TRACE_FILE;
  }

  writeTrace(entry: Record<string, unknown>): void {
    const record = { at: new Date().toISOString(), ...entry };
    this.traceLogger?.(record);
    if (this.traceFile) fs.appendFileSync(this.traceFile, `${JSON.stringify(record)}\n`, 'utf8');
  }

  getSlotBaseUrl(slotId?: number): string {
    if (slotId !== undefined && this.slotUrls[slotId]) {
      return this.slotUrls[slotId]!;
    }
    return this.baseUrl;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    if (this.skipZrokInterstitial) {
      headers['skip_zrok_interstitial'] = '1';
    }
    return headers;
  }

  async chatCompletions(opts: ChatCompletionsOptions): Promise<ChatCompletionResult> {
    const t0 = performance.now();
    const url = `${this.getSlotBaseUrl(opts.id_slot)}/v1/chat/completions`;
    const payload: Record<string, unknown> = {
      id_slot: opts.id_slot,
      cache_prompt: opts.cache_prompt ?? true,
      stream: true,
      messages: opts.messages,
    };

    if (opts.temperature !== undefined) payload.temperature = opts.temperature;
    if (opts.max_tokens !== undefined) payload.max_tokens = opts.max_tokens;
    if (opts.tools !== undefined) payload.tools = opts.tools;
    if (opts.tool_choice !== undefined) payload.tool_choice = opts.tool_choice;
    if (opts.response_format !== undefined) payload.response_format = opts.response_format;
    if (opts.chat_template_kwargs !== undefined) {
      payload.chat_template_kwargs = opts.chat_template_kwargs;
    }
    if (opts.stop !== undefined) payload.stop = opts.stop;
    if (opts.reasoning_budget_tokens !== undefined) payload.reasoning_budget_tokens = opts.reasoning_budget_tokens;
    if (opts.reasoning_budget_message !== undefined) payload.reasoning_budget_message = opts.reasoning_budget_message;

    const response = await fetch(url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(payload),
      signal: opts.signal,
      keepalive: false,
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(
        `llama-server /v1/chat/completions failed (${response.status}): ${errBody}`
      );
    }
    if (!response.body) {
      throw new Error('llama-server /v1/chat/completions returned empty response body');
    }

    let content = '';
    let reasoningContent = '';
    let finishReason: string | null = null;
    let timings: LlamaTimings | undefined;
    const toolCallMap = new Map<number, ToolCall>();

    for await (const chunk of parseSseJsonStream(response.body, opts.signal)) {
      if (chunk.timings && typeof chunk.timings === 'object') {
        timings = chunk.timings as LlamaTimings;
      }

      const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
      const choice = choices?.[0];
      if (!choice) continue;

      if (typeof choice.finish_reason === 'string') {
        finishReason = choice.finish_reason;
      }

      const delta = (choice.delta ?? choice.message) as Record<string, unknown> | undefined;
      if (!delta) continue;

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        content += delta.content;
        opts.onToken?.(delta.content, 'content');
      }

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        reasoningContent += delta.reasoning_content;
        opts.onToken?.(delta.reasoning_content, 'reasoning_content');
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tcRaw of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = typeof tcRaw.index === 'number' ? tcRaw.index : 0;
          let existing = toolCallMap.get(idx);
          if (!existing) {
            existing = {
              id: typeof tcRaw.id === 'string' ? tcRaw.id : `call_${idx}`,
              type: 'function',
              function: { name: '', arguments: '' },
            };
            toolCallMap.set(idx, existing);
          } else if (typeof tcRaw.id === 'string' && tcRaw.id.length > 0) {
            existing.id = tcRaw.id;
          }

          const fn = tcRaw.function as Record<string, unknown> | undefined;
          if (fn) {
            if (typeof fn.name === 'string' && fn.name.length > 0) {
              existing.function.name += fn.name;
            }
            if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
              existing.function.arguments += fn.arguments;
            }
          }
        }
      }
    }

    const toolCalls = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => tc);

    this.writeTrace({ slot: opts.id_slot, endpoint: '/v1/chat/completions', options: { reasoning_budget_tokens: opts.reasoning_budget_tokens, reasoning_budget_message: opts.reasoning_budget_message, chat_template_kwargs: opts.chat_template_kwargs }, timings, reasoning_content: reasoningContent, content, tool_calls: toolCalls });

    this.onTelemetry?.({
      endpoint: '/v1/chat/completions',
      slotId: opts.id_slot,
      latencyMs: Math.round(performance.now() - t0),
      timings,
    });

    return {
      content,
      reasoning_content: reasoningContent,
      tool_calls: toolCalls,
      finish_reason: finishReason,
      timings,
    };
  }

  async applyTemplateAndComplete(
    opts: ApplyTemplateAndCompleteOptions
  ): Promise<CompletionResult> {
    const t0 = performance.now();
    const slotId = opts.id_slot ?? 0;
    const base = this.getSlotBaseUrl(slotId);

    // 1. Render prompt using /apply-template
    const templateRes = await fetch(`${base}/apply-template`, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({ messages: opts.messages, ...(opts.suppressThinking ? { chat_template_kwargs: { enable_thinking: false } } : {}) }),
      signal: opts.signal,
      keepalive: false,
    });

    if (!templateRes.ok) {
      const errBody = await templateRes.text().catch(() => '');
      throw new Error(`llama-server /apply-template failed (${templateRes.status}): ${errBody}`);
    }

    const templateJson = (await templateRes.json()) as { prompt?: string };
    if (typeof templateJson.prompt !== 'string') {
      throw new Error('llama-server /apply-template response missing string "prompt" field');
    }

    this.writeTrace({ slot: slotId, endpoint: '/apply-template', options: { chat_template_kwargs: opts.suppressThinking ? { enable_thinking: false } : undefined }, rendered_prompt_tail: templateJson.prompt.slice(-250) });

    let prompt = templateJson.prompt;
    if (opts.suppressThinking) {
      const prefill = opts.thinkingPrefill ?? this.defaultThinkingPrefill;
      if (!prompt.endsWith(prefill)) {
        prompt += prefill;
      }
    }

    // 2. Execute raw /completion with stream: true and full native samplers
    const completionPayload: Record<string, unknown> = {
      prompt,
      id_slot: slotId,
      cache_prompt: opts.cache_prompt ?? true,
      stream: true,
    };

    const optionalFields: Array<keyof ApplyTemplateAndCompleteOptions> = [
      'temperature',
      'min_p',
      'top_p',
      'top_k',
      'dry_multiplier',
      'repeat_penalty',
      'dry_base',
      'dry_allowed_length',
      'xtc_probability',
      'xtc_threshold',
      'n_predict',
      'stop',
    ];
    for (const key of optionalFields) {
      if (opts[key] !== undefined) {
        completionPayload[key] = opts[key];
      }
    }

    const completionRes = await fetch(`${base}/completion`, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(completionPayload),
      signal: opts.signal,
      keepalive: false,
    });

    if (!completionRes.ok) {
      const errBody = await completionRes.text().catch(() => '');
      throw new Error(`llama-server /completion failed (${completionRes.status}): ${errBody}`);
    }
    if (!completionRes.body) {
      throw new Error('llama-server /completion returned empty response body');
    }

    let content = '';
    let timings: LlamaTimings | undefined;
    let stopType: string | undefined;
    let stoppingWord: string | undefined;

    for await (const chunk of parseSseJsonStream(completionRes.body, opts.signal)) {
      if (typeof chunk.content === 'string' && chunk.content.length > 0) {
        content += chunk.content;
        opts.onToken?.(chunk.content);
      }
      if (chunk.timings && typeof chunk.timings === 'object') {
        timings = chunk.timings as LlamaTimings;
      }
      if (typeof chunk.stop_type === 'string') {
        stopType = chunk.stop_type;
      }
      if (typeof chunk.stopping_word === 'string') {
        stoppingWord = chunk.stopping_word;
      }
    }

    this.writeTrace({ slot: slotId, endpoint: '/completion', options: { reasoning_budget_tokens: undefined }, timings, reasoning_content: '', content, tool_calls: [] });
    this.onTelemetry?.({
      endpoint: '/completion',
      slotId,
      latencyMs: Math.round(performance.now() - t0),
      timings,
    });

    return {
      prompt,
      content,
      timings,
      stop_type: stopType,
      stopping_word: stoppingWord,
    };
  }

  async eraseSlot(slotId: SlotId | number, signal?: AbortSignal): Promise<EraseSlotResult> {
    const base = this.getSlotBaseUrl(slotId);
    const res = await fetch(`${base}/slots/${slotId}?action=erase`, {
      method: 'POST',
      headers: this.buildHeaders(),
      signal,
      keepalive: false,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`llama-server /slots/${slotId}?action=erase failed (${res.status}): ${errBody}`);
    }

    const text = await res.text().catch(() => '');
    let data: unknown;
    if (text.trim().length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    return { ok: true, slotId, data };
  }
}
