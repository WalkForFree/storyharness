import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStoryRepo, writeTextNormalized } from '@story-harness/repo';
import {
  executeSlot2ToolCallDetailed,
  LlamaClient,
  Slot2AgentRunner,
  SlotScheduler,
  truncateToolOutput,
  type Slot2ProgressEvent,
} from '../src/index.ts';
import { startMockLlamaServer, type MockLlamaServerHandle } from './mockLlamaServer.ts';

let mock: MockLlamaServerHandle;
const tempDirs: string[] = [];
beforeAll(() => { mock = startMockLlamaServer(); });
afterEach(() => { mock.reset(); while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); });
afterAll(() => mock.stop());

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-obs-'));
  tempDirs.push(dir);
  initStoryRepo(dir);
  return dir;
}
const bash = (command: string) => ({ id: 'c', type: 'function' as const, function: { name: 'bash', arguments: JSON.stringify({ command }) } });
const broken = 'mkdir -p entities && printf "no frontmatter [[entities/missing.md]]\\n" > entities/bad.md';

describe('executeSlot2ToolCallDetailed', () => {
  test('reports sizes and truncation', async () => {
    const res = await executeSlot2ToolCallDetailed(repo(), bash('seq 1 200'), { maxOutputLines: 10 });
    expect(res.meta.truncated).toBe(true);
    expect(res.meta.rawChars).toBe(Array.from({ length: 200 }, (_, i) => `${i + 1}`).join('\n').length);
    expect(res.meta.returnedChars).toBe(res.output.length);
    expect(res.meta.bashMs).toBeGreaterThanOrEqual(0);
  });

  test('lints only when the command changed an archive file, even in a dirty tree', async () => {
    const dir = repo();
    writeTextNormalized(path.join(dir, 'archives', 'b', 'bible.md'), '# Untracked bible\n');
    const read = await executeSlot2ToolCallDetailed(dir, bash('cat archives/b/bible.md && ls'));
    expect(read.meta.lintMs).toBeUndefined();
    expect(read.meta.lintOk).toBeUndefined();
    expect(read.output).not.toContain('[LINT');

    // Rewriting an already-untracked file keeps its git status but must still lint.
    for (const command of ['echo more >> archives/b/bible.md', 'rm archives/b/bible.md']) {
      const changed = await executeSlot2ToolCallDetailed(dir, bash(command));
      expect(changed.meta.lintMs).toBeGreaterThanOrEqual(0);
    }

    const bad = await executeSlot2ToolCallDetailed(dir, bash(broken));
    expect(bad.meta.lintOk).toBe(false);
    expect(bad.meta.lintErrors!.length).toBeGreaterThan(0);
    for (const line of bad.meta.lintErrors!) {
      expect(line).toMatch(/^\[[A-Z_]+\] /);
      expect(line).not.toContain('\n');
    }
  });

  test('suggests one-file-at-a-time only for multi-file reads', async () => {
    const dir = repo();
    writeTextNormalized(path.join(dir, 'a.md'), 'x\n'.repeat(50));
    writeTextNormalized(path.join(dir, 'b.md'), 'x\n'.repeat(50));
    const one = await executeSlot2ToolCallDetailed(dir, bash('cat a.md'), { maxOutputLines: 5 });
    expect(one.output).not.toContain('one file at a time');
    expect(one.output).toContain("sed -n 'X,Yp' <file> or rg -n -C 3");
    const two = await executeSlot2ToolCallDetailed(dir, bash('cat a.md b.md'), { maxOutputLines: 5 });
    expect(two.output).toContain('one file at a time');
    expect(truncateToolOutput('x\n'.repeat(50), 2500, 5)).toContain('[TRUNCATED:');
  });
});

describe('Slot2AgentRunner tracing', () => {
  const run = async (options: { fail?: boolean } = {}) => {
    const entries: Array<Record<string, any>> = [];
    const progress: Slot2ProgressEvent[] = [];
    mock.enqueueChatStep({ tool_calls: [bash(broken)], finish_reason: 'tool_calls' });
    if (!options.fail) mock.enqueueChatStep({ content: 'done' });
    const runner = new Slot2AgentRunner({
      client: new LlamaClient({ baseUrl: mock.baseUrl }),
      scheduler: new SlotScheduler({ maxConcurrentActive: 2 }),
      repoDir: repo(),
      traceLogger: (entry) => entries.push(entry),
    });
    const done = runner.run({
      freshSnapshot: '',
      task: 't',
      ...(options.fail ? { maxSteps: 1 } : {}),
      traceMeta: { storyId: 'story_a', phase: 'slot2_ingest' },
      onProgress: (ev) => progress.push(ev),
    });
    if (options.fail) await expect(done).rejects.toThrow('maxSteps');
    else await done;
    return { entries, progress };
  };

  test('emits run_start, step_timing, tool and run_end, each tagged with the story', async () => {
    const { entries, progress } = await run();
    expect(entries.map((e) => e.endpoint)).toEqual(['run_start', 'step_timing', 'tool', 'step_timing', 'run_end']);
    for (const e of entries) {
      expect(e.storyId).toBe('story_a');
      expect(e.phase).toBe('slot2_ingest');
      expect(e.runId).toBe(entries[0]!.runId);
      expect(e.ts).toBeString();
    }
    expect(entries[1]!.llmMs).toBeGreaterThanOrEqual(0);
    expect(entries[1]!.waitMs).toBeGreaterThanOrEqual(0);
    const tool = entries[2]!;
    expect(tool.lintOk).toBe(false);
    expect(tool.lintErrors.join('\n')).toContain('entities/missing');
    expect(progress.find((p) => p.type === 'tool_result')).toMatchObject({ lintStatus: 'ERR' });
    expect(entries.at(-1)).toMatchObject({ status: 'completed', stepsUsed: 2, reverted: false });
  });

  test('logs run_end with the revert outcome when the run fails', async () => {
    const { entries } = await run({ fail: true });
    expect(entries.at(-1)).toMatchObject({ endpoint: 'run_end', status: 'max_steps', stepsUsed: 1, reverted: true });
    expect(entries.at(-1)!.error).toContain('maxSteps');
  });
});

describe('LlamaClient thinking tags and sampling', () => {
  const messages = [{ role: 'user' as const, content: 'hi' }];
  const completionBody = () => mock.requests.filter((r) => r.pathname === '/completion').at(-1)!.body!;

  test('defaults to <think> tags and honors client and per-call overrides', async () => {
    const gemma = { start: '<|channel>thought', end: '<channel|>' };
    await new LlamaClient({ baseUrl: mock.baseUrl }).applyTemplateAndComplete({ messages, reasoning_budget_tokens: 64 });
    expect(completionBody()).toMatchObject({ reasoning_budget_start_tag: '<think>', reasoning_budget_end_tags: ['</think>'] });
    await new LlamaClient({ baseUrl: mock.baseUrl, thinkingTags: gemma }).applyTemplateAndComplete({ messages, reasoning_budget_tokens: 64 });
    expect(completionBody()).toMatchObject({ reasoning_budget_start_tag: gemma.start, reasoning_budget_end_tags: [gemma.end] });
    await new LlamaClient({ baseUrl: mock.baseUrl }).applyTemplateAndComplete({ messages, reasoning_budget_tokens: 64, thinkingTags: gemma });
    expect(completionBody()).toMatchObject({ reasoning_budget_start_tag: gemma.start });
  });

  test('forwards top_p, top_k and min_p on chat completions', async () => {
    mock.enqueueChatStep({ content: 'ok' });
    await new LlamaClient({ baseUrl: mock.baseUrl }).chatCompletions({ id_slot: 2, messages, top_p: 0.9, top_k: 40, min_p: 0.05 });
    expect(mock.requests.at(-1)!.body).toMatchObject({ top_p: 0.9, top_k: 40, min_p: 0.05 });
  });
});
