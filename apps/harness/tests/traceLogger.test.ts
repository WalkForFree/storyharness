import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LlmTraceEvent } from '@story-harness/llm';
import { createTraceLogger } from '../src/traceLogger.ts';

const tempDirs: string[] = [];

function event(storyId?: string): LlmTraceEvent {
  return {
    ts: '2026-12-24T14:50:15.540Z',
    slot: 2,
    ...(storyId !== undefined ? { storyId } : {}),
    elapsedMs: 12,
    content: 'raw output',
    promptSummary: {
      messageCount: 1,
      systemChars: 0,
      totalChars: 4,
      toolCount: 0,
      lastUserPreview: 'test',
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  delete process.env.TRACE_LOGS;
  delete process.env.TRACE_FULL_PROMPTS;
});

describe('traceLogger', () => {
  test('writes valid JSONL under the story log directory', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-trace-test-'));
    tempDirs.push(stateDir);
    const logger = createTraceLogger(stateDir);

    logger.record(event('story_01'));

    const file = path.join(stateDir, 'story_01', 'logs', 'traces.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      storyId: 'story_01',
      slot: 2,
      content: 'raw output',
    });
  });

  test('rejects path traversal and routes invalid storyIds to fallback logs', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-trace-test-'));
    tempDirs.push(stateDir);
    const logger = createTraceLogger(stateDir);

    logger.record(event('../escape'));

    expect(fs.existsSync(path.join(stateDir, 'escape', 'logs', 'traces.jsonl'))).toBe(false);
    const fallback = path.join(stateDir, 'logs', 'traces.jsonl');
    expect(fs.existsSync(fallback)).toBe(true);
    expect(JSON.parse(fs.readFileSync(fallback, 'utf8').trim()).storyId).toBe('../escape');
  });

  test('never throws on unwritable paths and warns once', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-trace-test-'));
    tempDirs.push(tempDir);
    const blocked = path.join(tempDir, 'not-a-directory');
    fs.writeFileSync(blocked, 'blocked', 'utf8');
    const warn = spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const logger = createTraceLogger(blocked);
      expect(() => logger.record(event('story_01'))).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test('TRACE_LOGS=0 disables writing', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-trace-test-'));
    tempDirs.push(stateDir);
    process.env.TRACE_LOGS = '0';

    createTraceLogger(stateDir).record(event('story_01'));

    expect(fs.existsSync(path.join(stateDir, 'story_01', 'logs', 'traces.jsonl'))).toBe(false);
  });

  test('TRACE_FULL_PROMPTS=1 also writes traces.short.jsonl without messages', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-trace-test-'));
    tempDirs.push(stateDir);
    process.env.TRACE_FULL_PROMPTS = '1';

    createTraceLogger(stateDir).record({
      ...event('story_01'),
      messages: [
        { role: 'system', content: 'Very long system prompt.' },
        { role: 'user', content: 'Very long user prompt.' },
      ],
    });

    const fullPath = path.join(stateDir, 'story_01', 'logs', 'traces.jsonl');
    const shortPath = path.join(stateDir, 'story_01', 'logs', 'traces.short.jsonl');
    expect(fs.existsSync(fullPath)).toBe(true);
    expect(fs.existsSync(shortPath)).toBe(true);

    const full = JSON.parse(fs.readFileSync(fullPath, 'utf8').trim());
    const short = JSON.parse(fs.readFileSync(shortPath, 'utf8').trim());
    expect(full.messages).toHaveLength(2);
    expect(short).not.toHaveProperty('messages');
    expect(short).toMatchObject({
      storyId: 'story_01',
      slot: 2,
      content: 'raw output',
      promptSummary: full.promptSummary,
    });
  });

  test('does not write traces.short.jsonl when TRACE_FULL_PROMPTS is unset', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-trace-test-'));
    tempDirs.push(stateDir);

    createTraceLogger(stateDir).record(event('story_01'));

    expect(fs.existsSync(path.join(stateDir, 'story_01', 'logs', 'traces.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'story_01', 'logs', 'traces.short.jsonl'))).toBe(false);
  });
});
