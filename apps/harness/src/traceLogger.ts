import fs from 'node:fs';
import path from 'node:path';
import type { LlmTraceEvent } from '@story-harness/llm';

export interface TraceLogger {
  record: (event: LlmTraceEvent) => void;
  /** Sink for LlamaClient.writeTrace() entries: harness lifecycle and diagnostic events. */
  recordEntry: (entry: Record<string, unknown>) => void;
}

function safeStoryId(storyId?: string): string | undefined {
  return storyId && /^[a-zA-Z0-9_-]+$/.test(storyId) ? storyId : undefined;
}

export function createTraceLogger(stateDir: string): TraceLogger {
  const resolvedStateDir = path.resolve(stateDir);

  const logger: TraceLogger = {
    record(event: LlmTraceEvent): void {
      if (process.env.TRACE_LOGS === '0') return;

      const storyId = safeStoryId(event.storyId);
      const logDir = storyId
        ? path.join(resolvedStateDir, storyId, 'logs')
        : path.join(resolvedStateDir, 'logs');

      try {
        fs.mkdirSync(logDir, { recursive: true });
        fs.appendFileSync(
          path.join(logDir, 'traces.jsonl'),
          `${JSON.stringify(event)}\n`,
          'utf8'
        );
        if (process.env.TRACE_FULL_PROMPTS === '1') {
          const { messages: _omitted, ...shortEvent } = event;
          fs.appendFileSync(
            path.join(logDir, 'traces.short.jsonl'),
            `${JSON.stringify(shortEvent)}\n`,
            'utf8'
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[traceLogger] failed to write trace: ${message}`);
      }
    },
    recordEntry(entry: Record<string, unknown>): void {
      // Successful completions already arrive through record() with the same content.
      const isCompletion = entry.endpoint === '/v1/chat/completions' || entry.endpoint === '/completion';
      if (isCompletion && !entry.error) return;
      logger.record(entry as unknown as LlmTraceEvent);
    },
  };
  return logger;
}
