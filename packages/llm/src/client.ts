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
  predicted_per_second?: number;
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

export interface LlmTraceEvent {
  ts: string;
  slot: number;
  phase?: string;
  storyId?: string;
  unitId?: string;
  step?: number;
  temperature?: number;
  reasoningBudgetTokens?: number;
  enableThinking?: boolean;
  elapsedMs: number;
  finishReason?: string | null;
  usage?: unknown;
  timings?: LlamaTimings;
  content: string;
  reasoningContent?: string;
  toolCalls?: ToolCall[];
  error?: string;
  promptSummary: {
    messageCount: number;
    systemChars: number;
    totalChars: number;
    toolCount: number;
    lastUserPreview: string;
  };
  messages?: ChatMessage[];
}

export interface ThinkingTags {
  start: string;
  end: string;
}

export interface LlamaClientOptions {
  baseUrl?: string;
  apiKey?: string;
  skipZrokInterstitial?: boolean;
  slot0Url?: string;
  slot1Url?: string;
  slot2Url?: string;
  defaultThinkingPrefill?: string;
  /** Reasoning tags for raw /completion; defaults to <think> / </think>. */
  thinkingTags?: ThinkingTags;
  onTelemetry?: (event: LlamaTelemetryEvent) => void;
  onTrace?: (event: LlmTraceEvent) => void;
  traceLogger?: (entry: Record<string, unknown>) => void;
  traceFile?: string;
}

export interface ChatCompletionsOptions {
  /** Omitted to let the server or provider choose. */
  id_slot?: SlotId | number;
  messages: ChatMessage[];
  temperature?: number;
  repeat_penalty?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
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
  traceMeta?: {
    storyId?: string;
    phase?: string;
    unitId?: string;
    step?: number;
  };
}

export interface ChatCompletionResult {
  content: string;
  reasoning_content: string;
  tool_calls: ToolCall[];
  finish_reason: string | null;
  usage?: unknown;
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
  /** Thinking budget when not suppressed: -1 unrestricted, > 0 capped (<think>-tag models only). */
  reasoning_budget_tokens?: number;
  reasoning_budget_message?: string;
  thinkingTags?: ThinkingTags;
  signal?: AbortSignal;
  onToken?: (token: string) => void;
  traceMeta?: {
    storyId?: string;
    phase?: string;
    unitId?: string;
    step?: number;
  };
}

export interface CompletionResult {
  prompt: string;
  content: string;
  usage?: unknown;
  timings?: LlamaTimings;
  stop_type?: string;
  stopping_word?: string;
}

export interface EraseSlotResult {
  ok: true;
  slotId: number;
  data?: unknown;
}

export interface ServerPropsResult {
  nCtx: number;
  totalSlots: number;
  source: 'props' | 'fallback';
  /** `model_alias`, else the model file name, when the server reports one. */
  modelId?: string;
}

const DEFAULT_THINKING_PREFILL = '';

/**
 * Maps a reasoning budget onto llama-server request fields.
 * -1 (unrestricted / native default): send no harness overrides (no budget, message, or enable_thinking).
 *  0 (off): disable thinking explicitly.
 * >0 (capped): send budget, optional message, and enable_thinking: true.
 */
export function resolveReasoningParams(input: {
  reasoning_budget_tokens?: number;
  reasoning_budget_message?: string;
  chat_template_kwargs?: Record<string, unknown>;
}): typeof input {
  const { reasoning_budget_tokens: budget, chat_template_kwargs: kwargs } = input;
  if (budget === -1) return {};
  if (budget === 0) return { reasoning_budget_tokens: 0, chat_template_kwargs: { ...kwargs, enable_thinking: false } };
  if (budget !== undefined && budget > 0) {
    return {
      reasoning_budget_tokens: budget,
      ...(input.reasoning_budget_message !== undefined
        ? { reasoning_budget_message: input.reasoning_budget_message }
        : {}),
      chat_template_kwargs: { ...kwargs, enable_thinking: true },
    };
  }
  return {
    ...(input.reasoning_budget_message !== undefined
      ? { reasoning_budget_message: input.reasoning_budget_message }
      : {}),
    ...(kwargs !== undefined ? { chat_template_kwargs: kwargs } : {}),
  };
}

/** llama-server only caps raw /completion reasoning when the request names the thinking tags. */
const RAW_THINKING_TAGS: ThinkingTags = { start: '<think>', end: '</think>' };

export interface LlamaErrorInfo {
  slotId?: number;
  endpoint: string;
  url: string;
  status?: number;
  code?: string;
  bodySnippet?: string;
  cause?: unknown;
}

export class LlamaError extends Error {
  readonly slotId?: number;
  readonly endpoint: string;
  readonly url: string;
  readonly status?: number;
  readonly code?: string;
  readonly bodySnippet?: string;

  constructor(message: string, info: LlamaErrorInfo) {
    super(message, info.cause !== undefined ? { cause: info.cause } : undefined);
    this.name = 'LlamaError';
    this.slotId = info.slotId;
    this.endpoint = info.endpoint;
    this.url = info.url;
    this.status = info.status;
    this.code = info.code;
    this.bodySnippet = info.bodySnippet;
  }
}

function isAbortError(err: unknown): boolean {
  return (err instanceof Error && err.name === 'AbortError') || (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError');
}

function extractChunkError(raw: unknown): { message: string; code?: string } {
  if (typeof raw === 'string') return { message: raw };
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const message =
      typeof obj.message === 'string'
        ? obj.message
        : typeof obj.error === 'string'
          ? obj.error
          : JSON.stringify(raw);
    const code =
      typeof obj.code === 'string'
        ? obj.code
        : typeof obj.type === 'string'
          ? obj.type
          : undefined;
    return { message, code };
  }
  return { message: String(raw) };
}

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
  private warnedNoSlotErase = false;
  private readonly apiKey?: string;
  private readonly skipZrokInterstitial: boolean;
  private readonly slotUrls: Record<number, string | undefined>;
  private readonly defaultThinkingPrefill: string;
  private readonly thinkingTags?: ThinkingTags;
  private readonly onTelemetry?: (event: LlamaTelemetryEvent) => void;
  private readonly onTrace?: (event: LlmTraceEvent) => void;
  private readonly traceLogger?: (entry: Record<string, unknown>) => void;
  private readonly traceFile?: string;
  private cachedProps?: ServerPropsResult;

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
    this.thinkingTags = options.thinkingTags;
    this.onTelemetry = options.onTelemetry;
    this.onTrace = options.onTrace;
    this.traceLogger = options.traceLogger;
    this.traceFile = options.traceFile ?? process.env.LLAMA_TRACE_FILE;
  }

  writeTrace(entry: Record<string, unknown>): void {
    const now = new Date().toISOString();
    const record = { ts: now, at: now, ...entry };
    this.traceLogger?.(record);
    if (this.traceFile) fs.appendFileSync(this.traceFile, `${JSON.stringify(record)}\n`, 'utf8');
  }

  private emitTrace(event: LlmTraceEvent): void {
    if (process.env.TRACE_LOGS === '0' || !this.onTrace) return;
    try {
      this.onTrace(event);
    } catch {
      // Trace logging is deliberately best-effort and must never fail an LLM call.
    }
  }

  private promptSummary(messages: ChatMessage[]): LlmTraceEvent['promptSummary'] {
    let systemChars = 0;
    let totalChars = 0;
    let toolCount = 0;
    let lastUserPreview = '';
    for (const message of messages) {
      const chars = message.content?.length ?? 0;
      totalChars += chars;
      if (message.role === 'system') systemChars += chars;
      if (message.role === 'tool') toolCount += 1;
      if (message.role === 'user') lastUserPreview = (message.content ?? '').slice(0, 240);
    }
    return {
      messageCount: messages.length,
      systemChars,
      totalChars,
      toolCount,
      lastUserPreview,
    };
  }

  private emitChatTrace(
    opts: ChatCompletionsOptions,
    startedAt: number,
    state: {
      content: string;
      reasoningContent: string;
      finishReason: string | null;
      usage?: unknown;
      timings?: LlamaTimings;
      toolCallMap: Map<number, ToolCall>;
    },
    error?: unknown
  ): void {
    const toolCalls = Array.from(state.toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => tc);
    const kwargs = resolveReasoningParams(opts).chat_template_kwargs;
    const enableThinking =
      typeof kwargs?.enable_thinking === 'boolean' ? kwargs.enable_thinking : undefined;
    const event: LlmTraceEvent = {
      ts: new Date().toISOString(),
      slot: opts.id_slot ?? -1,
      ...(opts.traceMeta?.phase !== undefined ? { phase: opts.traceMeta.phase } : {}),
      ...(opts.traceMeta?.storyId !== undefined ? { storyId: opts.traceMeta.storyId } : {}),
      ...(opts.traceMeta?.unitId !== undefined ? { unitId: opts.traceMeta.unitId } : {}),
      ...(opts.traceMeta?.step !== undefined ? { step: opts.traceMeta.step } : {}),
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts.reasoning_budget_tokens !== undefined
        ? { reasoningBudgetTokens: opts.reasoning_budget_tokens }
        : {}),
      ...(enableThinking !== undefined ? { enableThinking } : {}),
      elapsedMs: Math.round(performance.now() - startedAt),
      ...(state.finishReason !== null ? { finishReason: state.finishReason } : {}),
      ...(state.usage !== undefined ? { usage: state.usage } : {}),
      ...(state.timings !== undefined ? { timings: state.timings } : {}),
      content: state.content,
      ...(state.reasoningContent.length > 0
        ? { reasoningContent: state.reasoningContent }
        : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(error !== undefined
        ? { error: error instanceof Error ? error.message : String(error) }
        : {}),
      promptSummary: this.promptSummary(opts.messages),
      ...(process.env.TRACE_FULL_PROMPTS === '1' ? { messages: opts.messages } : {}),
    };
    this.emitTrace(event);
  }

  private emitCompletionTrace(
    opts: ApplyTemplateAndCompleteOptions,
    startedAt: number,
    state: {
      content: string;
      usage?: unknown;
      timings?: LlamaTimings;
      stopType?: string;
    },
    error?: unknown
  ): void {
    const enableThinking =
      opts.suppressThinking === true
        ? false
        : opts.reasoning_budget_tokens !== undefined && opts.reasoning_budget_tokens > 0
          ? true
          : undefined;
    const event: LlmTraceEvent = {
      ts: new Date().toISOString(),
      slot: opts.id_slot ?? 0,
      ...(opts.traceMeta?.phase !== undefined ? { phase: opts.traceMeta.phase } : {}),
      ...(opts.traceMeta?.storyId !== undefined ? { storyId: opts.traceMeta.storyId } : {}),
      ...(opts.traceMeta?.unitId !== undefined ? { unitId: opts.traceMeta.unitId } : {}),
      ...(opts.traceMeta?.step !== undefined ? { step: opts.traceMeta.step } : {}),
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(enableThinking !== undefined ? { enableThinking } : {}),
      elapsedMs: Math.round(performance.now() - startedAt),
      ...(state.stopType !== undefined ? { finishReason: state.stopType } : {}),
      ...(state.usage !== undefined ? { usage: state.usage } : {}),
      ...(state.timings !== undefined ? { timings: state.timings } : {}),
      content: state.content,
      ...(error !== undefined
        ? { error: error instanceof Error ? error.message : String(error) }
        : {}),
      promptSummary: this.promptSummary(opts.messages),
      ...(process.env.TRACE_FULL_PROMPTS === '1' ? { messages: opts.messages } : {}),
    };
    this.emitTrace(event);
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

  /** Unparsed request to llama-server with the configured base URL and auth headers. */
  forward(
    pathname: string,
    init: { method: 'GET' | 'POST'; body?: string; signal?: AbortSignal },
    slotId?: number
  ): Promise<Response> {
    const url = `${this.getSlotBaseUrl(slotId)}${pathname}`;
    // Bun's default fetch timeout would cut off long generations.
    const request = { ...init, headers: this.buildHeaders(), timeout: false } as RequestInit;
    return this.fetchWithContext(url, request, pathname, slotId);
  }

  private async fetchWithContext(
    url: string,
    init: RequestInit,
    endpoint: string,
    slotId: number | undefined,
    traceMeta?: ChatCompletionsOptions['traceMeta']
  ): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (err) {
      if (isAbortError(err)) throw err;
      const errMsg = err instanceof Error ? err.message : String(err);
      const message = `[slot ${slotId ?? 'default'}] ${endpoint} -> ${url} failed: ${errMsg}`;
      this.writeTrace({ ...traceMeta, slot: slotId, endpoint, url, error: message, cause: errMsg });
      throw new LlamaError(message, { slotId, endpoint, url, cause: err });
    }
  }

  private async throwHttpError(
    response: Response,
    endpoint: string,
    url: string,
    slotId: number | undefined,
    traceMeta?: ChatCompletionsOptions['traceMeta']
  ): Promise<never> {
    const errBody = await response.text().catch(() => '');
    const snippet = errBody.slice(0, 500);
    const message = `[slot ${slotId ?? 'default'}] llama-server ${endpoint} (${url}) failed (${response.status}): ${snippet}`;
    this.writeTrace({ ...traceMeta, slot: slotId, endpoint, url, status: response.status, error: message, body: snippet });
    throw new LlamaError(message, {
      slotId,
      endpoint,
      url,
      status: response.status,
      bodySnippet: snippet,
    });
  }

  async chatCompletions(opts: ChatCompletionsOptions): Promise<ChatCompletionResult> {
    const t0 = performance.now();
    const state = {
      content: '',
      reasoningContent: '',
      finishReason: null as string | null,
      usage: undefined as unknown,
      timings: undefined as LlamaTimings | undefined,
      toolCallMap: new Map<number, ToolCall>(),
    };
    try {
      const result = await this.chatCompletionsInternal(opts, t0, state);
      this.emitChatTrace(opts, t0, state);
      return result;
    } catch (error) {
      this.emitChatTrace(opts, t0, state, error);
      throw error;
    }
  }

  private async chatCompletionsInternal(
    opts: ChatCompletionsOptions,
    t0: number,
    state: {
      content: string;
      reasoningContent: string;
      finishReason: string | null;
      usage?: unknown;
      timings?: LlamaTimings;
      toolCallMap: Map<number, ToolCall>;
    }
  ): Promise<ChatCompletionResult> {
    const endpoint = '/v1/chat/completions';
    const url = `${this.getSlotBaseUrl(opts.id_slot)}${endpoint}`;
    const payload: Record<string, unknown> = {
      id_slot: opts.id_slot,
      cache_prompt: opts.cache_prompt ?? true,
      stream: true,
      messages: opts.messages,
    };

    if (opts.temperature !== undefined) payload.temperature = opts.temperature;
    if (opts.repeat_penalty !== undefined) payload.repeat_penalty = opts.repeat_penalty;
    if (opts.top_p !== undefined) payload.top_p = opts.top_p;
    if (opts.top_k !== undefined) payload.top_k = opts.top_k;
    if (opts.min_p !== undefined) payload.min_p = opts.min_p;
    if (opts.max_tokens !== undefined) payload.max_tokens = opts.max_tokens;
    if (opts.tools !== undefined) payload.tools = opts.tools;
    if (opts.tool_choice !== undefined) payload.tool_choice = opts.tool_choice;
    if (opts.response_format !== undefined) payload.response_format = opts.response_format;
    const reasoning = resolveReasoningParams(opts);
    if (reasoning.chat_template_kwargs !== undefined) {
      payload.chat_template_kwargs = reasoning.chat_template_kwargs;
    }
    if (opts.stop !== undefined) payload.stop = opts.stop;
    if (reasoning.reasoning_budget_tokens !== undefined) payload.reasoning_budget = reasoning.reasoning_budget_tokens;
    if (reasoning.reasoning_budget_message !== undefined) payload.reasoning_budget_message = reasoning.reasoning_budget_message;

    const response = await this.fetchWithContext(
      url,
      {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(payload),
        signal: opts.signal,
        keepalive: false,
      },
      endpoint,
      opts.id_slot,
      opts.traceMeta
    );

    if (!response.ok) {
      await this.throwHttpError(response, endpoint, url, opts.id_slot, opts.traceMeta);
    }
    if (!response.body) {
      const message = `[slot ${opts.id_slot}] llama-server ${endpoint} (${url}) returned empty response body`;
      this.writeTrace({ ...opts.traceMeta, slot: opts.id_slot, endpoint, url, status: response.status, error: message });
      throw new LlamaError(message, { slotId: opts.id_slot, endpoint, url, status: response.status });
    }

    for await (const chunk of parseSseJsonStream(response.body, opts.signal)) {
      if (chunk.error !== undefined && chunk.error !== null) {
        const { message: errMsg, code } = extractChunkError(chunk.error);
        const message = `[slot ${opts.id_slot}] ${endpoint} -> ${url} stream error: ${errMsg}`;
        this.writeTrace({ ...opts.traceMeta, slot: opts.id_slot, endpoint, url, status: response.status, code, error: message });
        throw new LlamaError(message, {
          slotId: opts.id_slot,
          endpoint,
          url,
          status: response.status,
          code,
          bodySnippet: errMsg.slice(0, 500),
        });
      }

      if (chunk.timings && typeof chunk.timings === 'object') {
        state.timings = chunk.timings as LlamaTimings;
      }
      if (chunk.usage !== undefined) {
        state.usage = chunk.usage;
      }

      const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
      const choice = choices?.[0];
      if (!choice) continue;

      if (typeof choice.finish_reason === 'string') {
        state.finishReason = choice.finish_reason;
      }

      const delta = (choice.delta ?? choice.message) as Record<string, unknown> | undefined;
      if (!delta) continue;

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        state.content += delta.content;
        opts.onToken?.(delta.content, 'content');
      }

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        state.reasoningContent += delta.reasoning_content;
        opts.onToken?.(delta.reasoning_content, 'reasoning_content');
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tcRaw of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = typeof tcRaw.index === 'number' ? tcRaw.index : 0;
          let existing = state.toolCallMap.get(idx);
          if (!existing) {
            existing = {
              id: typeof tcRaw.id === 'string' ? tcRaw.id : `call_${idx}`,
              type: 'function',
              function: { name: '', arguments: '' },
            };
            state.toolCallMap.set(idx, existing);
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

    const toolCalls = Array.from(state.toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => tc);

    this.writeTrace({ ...opts.traceMeta, slot: opts.id_slot, endpoint: '/v1/chat/completions', options: reasoning, timings: state.timings, reasoning_content: state.reasoningContent, content: state.content, tool_calls: toolCalls });

    this.onTelemetry?.({
      endpoint: '/v1/chat/completions',
      slotId: opts.id_slot ?? -1,
      latencyMs: Math.round(performance.now() - t0),
      timings: state.timings,
    });

    return {
      content: state.content,
      reasoning_content: state.reasoningContent,
      tool_calls: toolCalls,
      finish_reason: state.finishReason,
      usage: state.usage,
      timings: state.timings,
    };
  }

  async applyTemplateAndComplete(
    opts: ApplyTemplateAndCompleteOptions
  ): Promise<CompletionResult> {
    const t0 = performance.now();
    const state = {
      content: '',
      usage: undefined as unknown,
      timings: undefined as LlamaTimings | undefined,
      stopType: undefined as string | undefined,
    };
    try {
      const result = await this.applyTemplateAndCompleteInternal(opts, t0, state);
      this.emitCompletionTrace(opts, t0, state);
      return result;
    } catch (error) {
      this.emitCompletionTrace(opts, t0, state, error);
      throw error;
    }
  }

  private async applyTemplateAndCompleteInternal(
    opts: ApplyTemplateAndCompleteOptions,
    t0: number,
    state: {
      content: string;
      usage?: unknown;
      timings?: LlamaTimings;
      stopType?: string;
    }
  ): Promise<CompletionResult> {
    const slotId = opts.id_slot ?? 0;
    const base = this.getSlotBaseUrl(slotId);

    const thinkingBudget = opts.suppressThinking ? undefined : opts.reasoning_budget_tokens;
    const templateKwargs = opts.suppressThinking
      ? { enable_thinking: false }
      : thinkingBudget !== undefined && thinkingBudget > 0
        ? { enable_thinking: true }
        : undefined;

    // 1. Render prompt using /apply-template
    const templateEndpoint = '/apply-template';
    const templateUrl = `${base}${templateEndpoint}`;
    const templateRes = await this.fetchWithContext(
      templateUrl,
      {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({ messages: opts.messages, ...(templateKwargs ? { chat_template_kwargs: templateKwargs } : {}) }),
        signal: opts.signal,
        keepalive: false,
      },
      templateEndpoint,
      slotId,
      opts.traceMeta
    );

    if (!templateRes.ok) {
      await this.throwHttpError(templateRes, templateEndpoint, templateUrl, slotId, opts.traceMeta);
    }

    const templateRaw = await templateRes.text();
    let templateJson: { prompt?: string };
    try {
      templateJson = JSON.parse(templateRaw) as { prompt?: string };
    } catch (err) {
      const contentType = templateRes.headers.get('content-type') ?? 'unknown';
      const snippet = templateRaw.slice(0, 200);
      const message = `[slot ${slotId}] llama-server ${templateEndpoint} (${templateUrl}) returned invalid JSON (status ${templateRes.status}, content-type: ${contentType}): ${snippet} (hint: set LLAMA_SKIP_ZROK_INTERSTITIAL=1 if behind zrok)`;
      this.writeTrace({ ...opts.traceMeta, slot: slotId, endpoint: templateEndpoint, url: templateUrl, status: templateRes.status, contentType, error: message, body: snippet });
      throw new LlamaError(message, {
        slotId,
        endpoint: templateEndpoint,
        url: templateUrl,
        status: templateRes.status,
        code: 'INVALID_JSON',
        bodySnippet: snippet,
        cause: err,
      });
    }
    if (typeof templateJson?.prompt !== 'string') {
      const message = `[slot ${slotId}] llama-server ${templateEndpoint} (${templateUrl}) response missing string "prompt" field`;
      this.writeTrace({ ...opts.traceMeta, slot: slotId, endpoint: templateEndpoint, url: templateUrl, status: templateRes.status, error: message });
      throw new LlamaError(message, {
        slotId,
        endpoint: templateEndpoint,
        url: templateUrl,
        status: templateRes.status,
      });
    }

    this.writeTrace({ ...opts.traceMeta, slot: slotId, endpoint: templateEndpoint, options: { chat_template_kwargs: templateKwargs }, rendered_prompt_tail: templateJson.prompt.slice(-250) });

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

    if (thinkingBudget !== undefined && thinkingBudget > 0) {
      const tags = opts.thinkingTags ?? this.thinkingTags ?? RAW_THINKING_TAGS;
      completionPayload.reasoning_budget = thinkingBudget;
      completionPayload.reasoning_budget_start_tag = tags.start;
      completionPayload.reasoning_budget_end_tags = [tags.end];
      if (opts.reasoning_budget_message !== undefined) {
        completionPayload.reasoning_budget_message = opts.reasoning_budget_message;
      }
    }

    const completionEndpoint = '/completion';
    const completionUrl = `${base}${completionEndpoint}`;
    const completionRes = await this.fetchWithContext(
      completionUrl,
      {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(completionPayload),
        signal: opts.signal,
        keepalive: false,
      },
      completionEndpoint,
      slotId,
      opts.traceMeta
    );

    if (!completionRes.ok) {
      await this.throwHttpError(completionRes, completionEndpoint, completionUrl, slotId, opts.traceMeta);
    }
    if (!completionRes.body) {
      const message = `[slot ${slotId}] llama-server ${completionEndpoint} (${completionUrl}) returned empty response body`;
      this.writeTrace({ ...opts.traceMeta, slot: slotId, endpoint: completionEndpoint, url: completionUrl, status: completionRes.status, error: message });
      throw new LlamaError(message, { slotId, endpoint: completionEndpoint, url: completionUrl, status: completionRes.status });
    }

    let stoppingWord: string | undefined;

    for await (const chunk of parseSseJsonStream(completionRes.body, opts.signal)) {
      if (chunk.error !== undefined && chunk.error !== null) {
        const { message: errMsg, code } = extractChunkError(chunk.error);
        const message = `[slot ${slotId}] ${completionEndpoint} -> ${completionUrl} stream error: ${errMsg}`;
        this.writeTrace({ ...opts.traceMeta, slot: slotId, endpoint: completionEndpoint, url: completionUrl, status: completionRes.status, code, error: message });
        throw new LlamaError(message, {
          slotId,
          endpoint: completionEndpoint,
          url: completionUrl,
          status: completionRes.status,
          code,
          bodySnippet: errMsg.slice(0, 500),
        });
      }
      if (typeof chunk.content === 'string' && chunk.content.length > 0) {
        state.content += chunk.content;
        opts.onToken?.(chunk.content);
      }
      if (chunk.timings && typeof chunk.timings === 'object') {
        state.timings = chunk.timings as LlamaTimings;
      }
      if (typeof chunk.stop_type === 'string') {
        state.stopType = chunk.stop_type;
      }
      if (chunk.usage !== undefined) state.usage = chunk.usage;
      if (typeof chunk.stopping_word === 'string') {
        stoppingWord = chunk.stopping_word;
      }
    }

    this.writeTrace({ ...opts.traceMeta, slot: slotId, endpoint: '/completion', options: { reasoning_budget_tokens: thinkingBudget }, timings: state.timings, reasoning_content: '', content: state.content, tool_calls: [] });
    this.onTelemetry?.({
      endpoint: '/completion',
      slotId,
      latencyMs: Math.round(performance.now() - t0),
      timings: state.timings,
    });

    return {
      prompt,
      content: state.content,
      usage: state.usage,
      timings: state.timings,
      stop_type: state.stopType,
      stopping_word: stoppingWord,
    };
  }

  async eraseSlot(slotId: SlotId | number, signal?: AbortSignal): Promise<EraseSlotResult> {
    const base = this.getSlotBaseUrl(slotId);
    const endpoint = `/slots/${slotId}?action=erase`;
    const url = `${base}${endpoint}`;
    const res = await this.fetchWithContext(
      url,
      {
        method: 'POST',
        headers: this.buildHeaders(),
        signal,
        keepalive: false,
      },
      endpoint,
      slotId
    );

    if (res.status === 501) {
      // llama-server without --slot-save-path: expected, so one warning and no error trace.
      // Still thrown, so callers keep knowing that nothing was erased.
      const body = (await res.text().catch(() => '')).slice(0, 500);
      if (!this.warnedNoSlotErase) {
        this.warnedNoSlotErase = true;
        console.warn('[llm] llama-server cannot erase slots (start it with --slot-save-path); continuing without erase.');
      }
      throw new LlamaError(`[slot ${slotId}] llama-server ${endpoint} (${url}) failed (501): ${body}`,
        { slotId, endpoint, url, status: 501, bodySnippet: body });
    }
    if (!res.ok) {
      await this.throwHttpError(res, endpoint, url, slotId);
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

  /**
   * Queries GET /props once on llama-server (cached) to dynamically derive `n_ctx`
   * and `total_slots`. Gracefully falls back when `/props` is unavailable or disabled.
   */
  /** The /props answer already received, if any. */
  peekProps(): ServerPropsResult | undefined {
    return this.cachedProps ?? undefined;
  }

  async fetchProps(fallbackNCtx?: number, signal?: AbortSignal): Promise<ServerPropsResult> {
    if (this.cachedProps) return this.cachedProps;

    const envFallback = Number(process.env.FALLBACK_N_CTX ?? process.env.LLAMA_CTX_LIMIT ?? fallbackNCtx ?? 24576);
    const safeFallbackNCtx = Number.isFinite(envFallback) && envFallback > 0 ? Math.floor(envFallback) : 24576;
    const fallback: ServerPropsResult = { nCtx: safeFallbackNCtx, totalSlots: 1, source: 'fallback' };

    try {
      const url = `${this.baseUrl}/props`;
      const res = await fetch(url, {
        method: 'GET',
        headers: this.buildHeaders(),
        signal,
      });
      // Errors and aborts are transient: return the fallback without caching it.
      if (!res.ok) return fallback;
const data = (await res.json()) as {
        n_ctx?: unknown;
        total_slots?: unknown;
        model_alias?: unknown;
        model_path?: unknown;
        default_generation_settings?: { n_ctx?: unknown };
      };
      // llama-server reports endpoint_props: false when POST /props is disabled;
      // GET /props still returns real n_ctx and total_slots.
      const rawNCtx =
        typeof data?.default_generation_settings?.n_ctx === 'number'
          ? data.default_generation_settings.n_ctx
          : typeof data?.n_ctx === 'number'
            ? data.n_ctx
            : undefined;
      const rawSlots = typeof data?.total_slots === 'number' ? data.total_slots : undefined;
      const modelId = typeof data?.model_alias === 'string' && data.model_alias ? data.model_alias
        : typeof data?.model_path === 'string' ? data.model_path.split(/[\\/]/).at(-1) : undefined;

      this.cachedProps = {
        nCtx: rawNCtx && rawNCtx > 0 ? Math.floor(rawNCtx) : safeFallbackNCtx,
        totalSlots: rawSlots && rawSlots > 0 ? Math.floor(rawSlots) : 1,
        source: rawNCtx && rawNCtx > 0 ? 'props' : 'fallback',
        ...(modelId ? { modelId } : {}),
      };
      return this.cachedProps;
    } catch {
      return fallback;
    }
  }
}
