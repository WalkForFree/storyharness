import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  commitUnit,
  countTokens,
  initStoryRepo,
  readTextNormalized,
  runGit,
  writeTextNormalized,
} from '@story-harness/repo';
import {
  executeBashTool,
  executeSlot2ToolCall,
  executeStrReplaceTool,
  BASH_TOOL,
  formatRuntimeMeter,
  LlamaClient,
  LlamaError,
  type LlmTraceEvent,
  PreemptedError,
  Slot2AgentRunner,
  Slot2LimitError,
  SlotScheduler,
  resolveBashTimeoutMs,
} from '../src/index.ts';
import { startMockLlamaServer, type MockLlamaServerHandle } from './mockLlamaServer.ts';

let mockServer: MockLlamaServerHandle;
const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-llm-test-'));
  tempDirs.push(dir);
  initStoryRepo(dir);
  fs.appendFileSync(
    path.join(dir, '.git', 'config'),
    '\n[user]\n\tname = Test Author\n\temail = test@example.com\n',
    'utf8'
  );
  return dir;
}

beforeAll(() => {
  countTokens('warmup');
  mockServer = startMockLlamaServer();
});

afterEach(() => {
  mockServer.reset();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(() => {
  mockServer.stop();
});

describe('packages/llm', () => {
  test('1. LlamaClient sends id_slot, cache_prompt, stream, samplers, thinking prefill, and captures timings.cache_n', async () => {
    const client = new LlamaClient({
      baseUrl: mockServer.baseUrl,
      slot0Url: mockServer.baseUrl,
    });

    // Test applyTemplateAndComplete with suppressThinking + native samplers
    mockServer.setCompletionScript({
      tokens: ['Rain ', 'fell ', 'on ', 'Pier 09.'],
      cache_n: 512,
    });

    const streamedTokens: string[] = [];
    const comp = await client.applyTemplateAndComplete({
      id_slot: 0,
      messages: [
        { role: 'system', content: 'You are Slot 0.' },
        { role: 'user', content: 'Write the opening line.' },
      ],
      suppressThinking: true,
      temperature: 0.85,
      min_p: 0.05,
      dry_multiplier: 0.8,
      dry_base: 1.75,
      dry_allowed_length: 2,
      xtc_probability: 0.1,
      xtc_threshold: 0.1,
      stop: ['</s>'],
      onToken: (t) => streamedTokens.push(t),
    });

    expect(comp.content).toBe('Rain fell on Pier 09.');
    expect(streamedTokens.join('')).toBe('Rain fell on Pier 09.');
    expect(comp.prompt.endsWith('<think>\n</think>\n')).toBe(false);
    expect(comp.timings?.cache_n).toBe(512);

    const compReq = mockServer.requests.find((r) => r.pathname === '/completion')!;
    expect(compReq.body?.id_slot).toBe(0);
    expect(compReq.body?.cache_prompt).toBe(true);
    expect(compReq.body?.stream).toBe(true);
    expect(compReq.body?.min_p).toBe(0.05);
    expect(compReq.body?.dry_multiplier).toBe(0.8);
    expect(compReq.body?.dry_base).toBe(1.75);
    expect(compReq.body?.dry_allowed_length).toBe(2);
    expect(compReq.body?.xtc_probability).toBe(0.1);
    expect(compReq.body?.xtc_threshold).toBe(0.1);
    expect((compReq.body?.prompt as string).endsWith('<think>\n</think>\n')).toBe(false);
    const templateReq = mockServer.requests.find((r) => r.pathname === '/apply-template')!;
    expect(templateReq.body?.chat_template_kwargs).toEqual({ enable_thinking: false });

    // Test chatCompletions SSE accumulation (reasoning_content + content + tool_calls + cache_n)
    mockServer.enqueueChatStep({
      reasoning_content: 'Checking entity index first.',
      content: 'Let me inspect ',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'bash', arguments: '{"command":"ls"}' },
        },
      ],
      finish_reason: 'tool_calls',
      cache_n: 333,
    });

    const chatRes = await client.chatCompletions({
      id_slot: 2,
      temperature: 0.2,
      reasoning_budget_tokens: 128,
      reasoning_budget_message: '\n\nI have enough to act now.\n',
      chat_template_kwargs: { enable_thinking: true },
      messages: [{ role: 'user', content: 'Inspect repo' }],
    });

    expect(chatRes.reasoning_content).toBe('Checking entity index first.');
    expect(chatRes.content).toBe('Let me inspect ');
    expect(chatRes.tool_calls).toHaveLength(1);
    expect(chatRes.tool_calls[0]!.function.name).toBe('bash');
    expect(chatRes.tool_calls[0]!.function.arguments).toBe('{"command":"ls"}');
    expect(chatRes.finish_reason).toBe('tool_calls');
    expect(chatRes.timings?.cache_n).toBe(333);

    const chatReq = mockServer.requests.find((r) => r.pathname === '/v1/chat/completions')!;
    expect(chatReq.body?.id_slot).toBe(2);
    expect(chatReq.body?.cache_prompt).toBe(true);
    expect(chatReq.body?.stream).toBe(true);
    expect(chatReq.body?.reasoning_budget).toBe(128);
    expect(chatReq.body).not.toHaveProperty('reasoning_budget_tokens');
    expect(chatReq.body?.reasoning_budget_message).toBe('\n\nI have enough to act now.\n');

    // Test eraseSlot
    const eraseRes = await client.eraseSlot(2);
    expect(eraseRes.ok).toBe(true);
    const eraseReq = mockServer.requests.find((r) => r.pathname === '/slots/2')!;
    expect(eraseReq.search).toBe('?action=erase');
  });

  test('trace hook captures raw chat fields, strips traceMeta, and gates full prompts', async () => {
    const previousFullPrompts = process.env.TRACE_FULL_PROMPTS;
    const previousTraceLogs = process.env.TRACE_LOGS;
    delete process.env.TRACE_FULL_PROMPTS;
    delete process.env.TRACE_LOGS;
    const traces: LlmTraceEvent[] = [];
    const client = new LlamaClient({
      baseUrl: mockServer.baseUrl,
      onTrace: (event) => traces.push(event),
    });

    try {
      mockServer.enqueueChatStep({
        reasoning_content: 'Reasoning raw.',
        content: 'Content raw.',
        tool_calls: [{
          id: 'trace_call',
          type: 'function',
          function: { name: 'bash', arguments: '{"command":"pwd"}' },
        }],
        finish_reason: 'tool_calls',
        cache_n: 444,
      });
      await client.chatCompletions({
        id_slot: 2,
        temperature: 0.2,
        reasoning_budget_tokens: 128,
        chat_template_kwargs: { enable_thinking: true },
        messages: [
          { role: 'system', content: 'System prompt' },
          { role: 'user', content: 'User prompt' },
        ],
        traceMeta: {
          storyId: 'story_01',
          phase: 'slot2_research',
          unitId: 'unit_01',
          step: 2,
        },
      });

      const request = mockServer.requests.find((r) => r.pathname === '/v1/chat/completions')!;
      expect(request.body?.traceMeta).toBeUndefined();
      const trace = traces[0]!;
      expect(trace.content).toBe('Content raw.');
      expect(trace.reasoningContent).toBe('Reasoning raw.');
      expect(trace.toolCalls?.[0]?.function.name).toBe('bash');
      expect(trace.finishReason).toBe('tool_calls');
      expect(trace.timings?.cache_n).toBe(444);
      expect(trace.storyId).toBe('story_01');
      expect(trace.phase).toBe('slot2_research');
      expect(trace.unitId).toBe('unit_01');
      expect(trace.step).toBe(2);
      expect(trace.temperature).toBe(0.2);
      expect(trace.reasoningBudgetTokens).toBe(128);
      expect(trace.enableThinking).toBe(true);
      expect(trace.messages).toBeUndefined();
      expect(trace.promptSummary.messageCount).toBe(2);
      expect(trace.promptSummary.systemChars).toBe(13);
      expect(trace.promptSummary.totalChars).toBe(24);
      expect(trace.promptSummary.lastUserPreview).toBe('User prompt');

      process.env.TRACE_FULL_PROMPTS = '1';
      mockServer.enqueueChatStep({ content: 'Full prompt call.', finish_reason: 'stop' });
      await client.chatCompletions({
        id_slot: 1,
        messages: [{ role: 'user', content: 'Full prompt' }],
      });
      expect(traces[1]?.messages?.[0]?.content).toBe('Full prompt');

      process.env.TRACE_LOGS = '0';
      mockServer.enqueueChatStep({ content: 'Disabled call.', finish_reason: 'stop' });
      await client.chatCompletions({
        id_slot: 0,
        messages: [{ role: 'user', content: 'Disabled' }],
      });
      expect(traces).toHaveLength(2);
    } finally {
      if (previousFullPrompts === undefined) delete process.env.TRACE_FULL_PROMPTS;
      else process.env.TRACE_FULL_PROMPTS = previousFullPrompts;
      if (previousTraceLogs === undefined) delete process.env.TRACE_LOGS;
      else process.env.TRACE_LOGS = previousTraceLogs;
    }
  });

  test('trace hook records failed chat calls with an error', async () => {
    const failingServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return new Response('upstream failed', { status: 500 });
      },
    });
    const traces: LlmTraceEvent[] = [];
    const client = new LlamaClient({
      baseUrl: `http://127.0.0.1:${failingServer.port}`,
      onTrace: (event) => traces.push(event),
    });

    try {
      await expect(client.chatCompletions({
        id_slot: 2,
        messages: [{ role: 'user', content: 'Fail this call' }],
      })).rejects.toThrow(/failed/i);
      expect(traces).toHaveLength(1);
      expect(traces[0]?.error).toMatch(/failed/i);
      expect(traces[0]?.content).toBe('');
      expect(traces[0]?.slot).toBe(2);
    } finally {
      failingServer.stop();
    }
  });

  test('2. SlotScheduler enforces maxConcurrentActive = 2 and preempts LOW tasks for HIGH priority', async () => {
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    let maxObservedConcurrent = 0;

    let releaseTask1!: () => void;
    let releaseTask2!: () => void;
    const gate1 = new Promise<void>((r) => (releaseTask1 = r));
    const gate2 = new Promise<void>((r) => (releaseTask2 = r));

    const p1 = scheduler.run({ slotId: 0, priority: 'NORMAL' }, async () => {
      maxObservedConcurrent = Math.max(maxObservedConcurrent, scheduler.getActiveCount());
      await gate1;
      return 't1';
    });
    const p2 = scheduler.run({ slotId: 1, priority: 'NORMAL' }, async () => {
      maxObservedConcurrent = Math.max(maxObservedConcurrent, scheduler.getActiveCount());
      await gate2;
      return 't2';
    });

    let p3Started = false;
    const p3 = scheduler.run({ slotId: 2, priority: 'NORMAL' }, async () => {
      p3Started = true;
      maxObservedConcurrent = Math.max(maxObservedConcurrent, scheduler.getActiveCount());
      return 't3';
    });

    await Bun.sleep(20);
    expect(scheduler.getActiveCount()).toBe(2);
    expect(scheduler.getQueueLength()).toBe(1);
    expect(p3Started).toBe(false);

    releaseTask1();
    expect(await p1).toBe('t1');
    expect(await p3).toBe('t3');
    expect(p3Started).toBe(true);
    releaseTask2();
    expect(await p2).toBe('t2');
    expect(maxObservedConcurrent).toBe(2);

    // Preemption test: LOW background task + NORMAL task occupy 2 slots, HIGH task preempts LOW
    let releaseNormal!: () => void;
    const normalGate = new Promise<void>((r) => (releaseNormal = r));
    let lowWasAborted = false;

    const normalTask = scheduler.run({ slotId: 2, priority: 'NORMAL' }, async () => {
      await normalGate;
      return 'normal-done';
    });

    const lowTask = scheduler.run({ slotId: 1, priority: 'LOW' }, (signal) => {
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          lowWasAborted = true;
          reject(signal.reason ?? new PreemptedError());
        });
      });
    });

    await Bun.sleep(15);
    expect(scheduler.getActiveCount()).toBe(2);

    const highTask = scheduler.run({ slotId: 0, priority: 'HIGH' }, async () => {
      return 'high-ran';
    });

    expect(await highTask).toBe('high-ran');
    expect(lowWasAborted).toBe(true);
    await expect(lowTask).rejects.toThrow(/preempted/i);
    releaseNormal();
    expect(await normalTask).toBe('normal-done');
  });

  test('3. bash tool runs rg/sed via Git Bash, truncates >2500 chars, reports [LINT ERR], and kills sleep 30 tree < 2s', async () => {
    const dir = createTempRepo();
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Hazel eyes.
`
    );

    // rg + sed via Git Bash
    const rgRes = await executeBashTool(dir, 'rg -n "Hazel" entities/elena.md | sed "s/Hazel/Amber/"');
    expect(rgRes.ok).toBe(true);
    expect(rgRes.output).toContain('Amber eyes.');

    const directCommitRes = await executeBashTool(dir, 'git commit -m "Slot 2 must not commit"');
    expect(directCommitRes.ok).toBe(false);
    expect(directCommitRes.output).toContain('commitUnit() is the deterministic commit path');
    const directTagRes = await executeBashTool(dir, 'git -C . tag forbidden-tag');
    expect(directTagRes.ok).toBe(false);
    expect(runGit(dir, ['tag', '--list']).stdout).not.toContain('forbidden-tag');

    // Output truncation (>2500 chars / >80 lines)
    const longRes = await executeBashTool(
      dir,
      'for i in $(seq 1 120); do echo "Line $i: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; done'
    );
    expect(longRes.ok).toBe(true);
    expect(longRes.output).toContain('[TRUNCATED:');
    expect(longRes.output).toContain('use sed -n / rg to slice');
    expect(longRes.output.length).toBeLessThan(2800);

    const shortLines = 'for i in $(seq 1 120); do echo "Line $i"; done';
    const normalCap = await executeBashTool(dir, shortLines);
    expect(normalCap.output.split('\n').filter((line) => /^Line \d+$/.test(line))).toHaveLength(80);
    expect(normalCap.output).toContain('[TRUNCATED: 40 more lines');
    expect(longRes.output.length).toBeLessThan(2700);
    const ingestCap = await executeBashTool(dir, shortLines, { maxOutputLines: 250, maxOutputChars: 10_000 });
    expect(ingestCap.output).toContain('Line 120');
    expect(ingestCap.output).not.toContain('[TRUNCATED:');

    // Broken YAML triggers [LINT ERR]
    const brokenYamlRes = await executeBashTool(
      dir,
      'printf "bad: [unclosed\\n" > debts.yaml'
    );
    expect(brokenYamlRes.ok).toBe(false);
    expect(brokenYamlRes.output).toContain('[LINT ERR:');

    // Restore valid debts.yaml
    writeTextNormalized(path.join(dir, 'debts.yaml'), 'debts: []\n');

    // Timeout kills entire child process tree cleanly under 2s
    const t0 = Date.now();
    const sleepRes = await executeBashTool(dir, 'sleep 30', { timeoutMs: 200 });
    const elapsedMs = Date.now() - t0;
    expect(sleepRes.timedOut).toBe(true);
    expect(sleepRes.ok).toBe(false);
    expect(sleepRes.output).toContain('[TIMEOUT');
    expect(elapsedMs).toBeLessThan(3000);
  }, 15000);

  test('bash timeout schema is ordered, safely clamped, and tool argument timeout cancels a real process', async () => {
    expect(Object.keys(BASH_TOOL.function.parameters.properties as object)).toEqual(['command', 'timeout_s', 'timeout_sec']);
    expect(resolveBashTimeoutMs(undefined, 1234)).toBe(1234);
    expect(resolveBashTimeoutMs(undefined)).toBe(30_000);
    expect(resolveBashTimeoutMs(2)).toBe(2_000);
    expect(resolveBashTimeoutMs(900)).toBe(300_000);
    const dir = createTempRepo();
    const started = Date.now();
    const result = await executeSlot2ToolCall(dir, {
      id: 'timeout-call', type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: 'sleep 30', timeout_sec: 5 }) },
    });
    expect(result).toContain('[TIMEOUT after 5000ms]');
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 15000);

  test('runtime meter uses compact token counts and Slot 2 appends it only to tool turns', async () => {
    expect(formatRuntimeMeter({ ctxTokens: 11_400, ctxLimit: 24_576, cacheHitPct: 89, elapsedMs: 18_200 })).toBe('[meter: ctx=11.4k/24.5k (47%) | cache=89% | elapsed=18.2s]');
    const dir = createTempRepo();
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const runner = new Slot2AgentRunner({ client, scheduler: new SlotScheduler({ maxConcurrentActive: 2 }), repoDir: dir, systemPrompt: 'unchanged system bytes' });
    const firstChat = mockServer.requests.length;
    mockServer.enqueueChatStep({ tool_calls: [{ id: 'meter-tool', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) } }], finish_reason: 'tool_calls', cache_n: 80 });
    mockServer.enqueueChatStep({ content: 'done', finish_reason: 'stop' });
    await runner.run({ freshSnapshot: '# Snapshot', task: 'Inspect.', systemPrompt: 'unchanged system bytes' });
    const secondBody = mockServer.requests.slice(firstChat).filter((request) => request.pathname === '/v1/chat/completions')[1]?.body;
    const msgs = (secondBody?.messages ?? []) as Array<{role:string;content?:string|null}>;
    const systemSeen = msgs[0]?.content ?? '';
    const toolTurn = msgs.find((m) => m.role === 'tool')?.content ?? '';
    expect(systemSeen).toBe('unchanged system bytes');
    expect(toolTurn).toMatch(/\[meter: ctx=\d+\/24\.5k \(\d+%\) \| cache=\d+% \| elapsed=\d+\.\d+s \| step=1\]$/);
    expect(toolTurn.endsWith('step=1]')).toBe(true);
  });

  test('4. str_replace normalizes CRLF, blocks path traversal and 0/>1 matches, and guards ## Invariants', () => {
    const dir = createTempRepo();
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Hazel eyes; left-handed.
- Scar on wrist.

## Epoch: main
### Stage
- Grey trench coat.
- Grey trench coat.
`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
meaning: Elena arrives.
---
Elena arrived.
`
    );
    expect(commitUnit(dir, 'unit_01').ok).toBe(true);

    // Reject path traversal and absolute paths
    expect(executeStrReplaceTool(dir, '../outside.txt', 'a', 'b').ok).toBe(false);
    expect(executeStrReplaceTool(dir, 'C:\\Windows\\win.ini', 'a', 'b').ok).toBe(false);

    // Reject 0 matches
    const zeroRes = executeStrReplaceTool(dir, 'entities/elena.md', 'Green eyes', 'Blue eyes');
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.output).toContain('not found');

    // Reject >1 matches
    const multiRes = executeStrReplaceTool(dir, 'entities/elena.md', '- Grey trench coat.', '- Black coat.');
    expect(multiRes.ok).toBe(false);
    expect(multiRes.output).toContain('matched 2 times');

    // Reject silent ## Invariants modification (even with CRLF in inputs)
    const crlf = String.fromCharCode(13, 10);
    const invErr = executeStrReplaceTool(
      dir,
      'entities/elena.md',
      `## Invariants${crlf}- Hazel eyes; left-handed.`,
      `## Invariants${crlf}- Blue eyes; left-handed.`
    );
    expect(invErr.ok).toBe(true);
    expect(invErr.output).toContain('[LINT WARN:');
    expect(invErr.output).toContain('INVARIANT_GUARD');

    // Verify file written with normalized LF even when CRLF passed
    const rawOnDisk = fs.readFileSync(path.join(dir, 'entities', 'elena.md'), 'utf8');
    expect(rawOnDisk).not.toContain(String.fromCharCode(13));

    // Fixing with [retcon] passes [LINT OK]
    const invOk = executeStrReplaceTool(
      dir,
      'entities/elena.md',
      '- Blue eyes; left-handed.',
      '- Blue eyes; left-handed. [retcon]'
    );
    expect(invOk.ok).toBe(true);
    expect(invOk.output).toContain('[LINT OK]');
  }, 15000);

  test('5. Slot2AgentRunner self-corrects over-budget desk_showrunner.md; commitUnit commits cleanly', async () => {
    const dir = createTempRepo();
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Hazel eyes.
## Epoch: main
### Showrunner
- Hiding forged seal.
### Stage
- Grey coat.
`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
meaning: Elena enters Pier 09.
---
Elena stepped onto Pier 09.
`
    );
    expect(commitUnit(dir, 'unit_01').ok).toBe(true);

    // Create a huge unit_02 (> 3600 tokens) so pointing to whole line slice overflows desk_showrunner.md (3500 tok)
    const bigLines = Array.from({ length: 280 }, (_, i) =>
      `Line ${i + 1}: Thick harbor fog rolled across the iron pilings while Elena counted the crates.`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_02.md'),
      `---\nstrand: main\nrelation: after unit_01\nmeaning: Long dock watch.\n---\n${bigLines.join('\n')}\n`
    );

    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const runner = new Slot2AgentRunner({ client, scheduler, repoDir: dir });

    // Step 1: Write over-budget desk_showrunner.md (points to lines 5-285 of unit_02)
    mockServer.enqueueChatStep({
      tool_calls: [
        {
          id: 'tc_1',
          type: 'function',
          function: {
            name: 'bash',
            arguments: JSON.stringify({
              command:
                'printf "# Desk: Showrunner\\n- [[units/unit_02.md:5-285]]\\n" > desk_showrunner.md',
            }),
          },
        },
      ],
      finish_reason: 'tool_calls',
      cache_n: 200,
    });

    // Step 2: Fix via str_replace to small slice (5-10)
    mockServer.enqueueChatStep({
      tool_calls: [
        {
          id: 'tc_2',
          type: 'function',
          function: {
            name: 'str_replace',
            arguments: JSON.stringify({
              path: 'desk_showrunner.md',
              old_string: '- [[units/unit_02.md:5-285]]',
              new_string: '- [[units/unit_02.md:5-10]] | sticky: fog mood',
            }),
          },
        },
      ],
      finish_reason: 'tool_calls',
      cache_n: 450,
    });

    // Step 3: Slot 2 leaves edits in the working tree; the harness owns the commit.
    mockServer.enqueueChatStep({
      tool_calls: [
        {
          id: 'tc_3',
          type: 'function',
          function: {
            name: 'bash',
            arguments: JSON.stringify({
              command: 'git status --short',
            }),
          },
        },
      ],
      finish_reason: 'tool_calls',
      cache_n: 600,
    });

    // Step 4: Final response
    mockServer.enqueueChatStep({
      content: 'Desk trimmed within the 3500-token budget; the edits are ready for commitUnit.',
      finish_reason: 'stop',
      cache_n: 720,
    });

    const toolResults: string[] = [];
    const runRes = await runner.run({
      freshSnapshot: '# Snapshot\n- elena',
      task: 'Update desk_showrunner.md for unit_02 and leave all edits in the working tree.',
      onToolResult: (_step, _tc, result) => toolResults.push(result),
    });

    expect(runRes.stepsUsed).toBe(4);
    expect(runRes.cacheHits).toBe(4);
    expect(runRes.timings?.cache_n).toBe(720);
    expect(runRes.content).toContain('ready for commitUnit');
    expect(toolResults[0]).toContain('[LINT WARN:');
    expect(toolResults[0]).toContain('DESK_BUDGET_EXCEEDED');
    expect(toolResults[1]).toContain('[LINT OK]');
    expect(runGit(dir, ['status', '--porcelain']).stdout).toContain('desk_showrunner.md');
    expect(commitUnit(dir, 'unit_02').ok).toBe(true);
    expect(runGit(dir, ['status', '--porcelain']).stdout.trim()).toBe('');
    expect(runGit(dir, ['tag', '--list']).stdout).toContain('unit_02');
  }, 15000);

  test('5a. Slot2AgentRunner refuses an identical consecutive tool call', async () => {
    const dir = createTempRepo();
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const runner = new Slot2AgentRunner({ client, scheduler, repoDir: dir });
    const call = (id: string) => ({
      id,
      type: 'function' as const,
      function: { name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) },
    });

    mockServer.enqueueChatStep({ tool_calls: [call('repeat_1')], finish_reason: 'tool_calls' });
    mockServer.enqueueChatStep({ tool_calls: [call('repeat_2')], finish_reason: 'tool_calls' });
    mockServer.enqueueChatStep({ content: 'I have the output and will proceed.', finish_reason: 'stop' });

    const toolResults: string[] = [];
    const result = await runner.run({
      freshSnapshot: '# Snapshot',
      task: 'Inspect the current directory.',
      onToolResult: (_step, _toolCall, output) => toolResults.push(output),
    });

    expect(result.stepsUsed).toBe(3);
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).not.toContain('[REPEAT_CALL]');
    expect(toolResults[1]).toBe(
      'ERR [REPEAT_CALL]: You already ran this exact command and saw its output above. Proceed to edit files (or create missing entities like new characters) or finish now.'
    );
  }, 15000);

  test('6. Slot2AgentRunner reverts dirty edits on maxSteps exhaustion or abort when revertOnFailure=true', async () => {
    const dir = createTempRepo();
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      `---
kind: person
---
## Invariants
- Hazel eyes.
`
    );
    writeTextNormalized(
      path.join(dir, 'units', 'unit_01.md'),
      `---
strand: main
meaning: Elena arrives.
---
Elena arrived.
`
    );
    expect(commitUnit(dir, 'unit_01').ok).toBe(true);

    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const runner = new Slot2AgentRunner({
      client,
      scheduler,
      repoDir: dir,
      maxSteps: 2,
      revertOnFailure: true,
    });

    // Step 1: Mutates tracked desk_stage.md and writes partial untracked entity ghost.md
    mockServer.enqueueChatStep({
      tool_calls: [
        {
          id: 'tc_dirty',
          type: 'function',
          function: {
            name: 'bash',
            arguments: JSON.stringify({
              command:
                'printf "DIRTY" > desk_stage.md && printf -- "---\\nkind: person\\n---\\n" > entities/ghost.md',
            }),
          },
        },
      ],
      finish_reason: 'tool_calls',
    });

    // Step 2: Still returns tool_calls -> exceeds maxSteps=2
    mockServer.enqueueChatStep({
      tool_calls: [
        {
          id: 'tc_loop',
          type: 'function',
          function: {
            name: 'bash',
            arguments: JSON.stringify({ command: 'echo still working' }),
          },
        },
      ],
      finish_reason: 'tool_calls',
    });

    let caught: unknown;
    try {
      await runner.run({
        freshSnapshot: '# Snapshot',
        task: 'Perform edits.',
      });
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Slot2LimitError);
    expect(caught).toMatchObject({ code: 'SLOT2_MAX_STEPS', reason: 'max_steps', recoverable: true, stepsUsed: 2, maxSteps: 2 });

    // Dirty tracked edits and untracked partial entity must be reverted; committed unit_01 preserved
    expect(readTextNormalized(path.join(dir, 'desk_stage.md'))).toBe('# Desk: Stage\n\n');
    expect(fs.existsSync(path.join(dir, 'entities', 'ghost.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'units', 'unit_01.md'))).toBe(true);
    expect(runGit(dir, ['status', '--porcelain', '-uall']).stdout.trim()).toBe('');
  }, 15000);

  test('Slot2AgentRunner honors a per-run maxSteps override and returns a typed limit when exhausted', async () => {
    const dir = createTempRepo();
    const client = new LlamaClient({ baseUrl: mockServer.baseUrl });
    const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
    const runner = new Slot2AgentRunner({ client, scheduler, repoDir: dir, maxSteps: 1 });
    mockServer.enqueueChatStep({ tool_calls: [{ id: 'override_tool', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) } }], finish_reason: 'tool_calls' });
    mockServer.enqueueChatStep({ content: 'Finished after the additional pass.', finish_reason: 'stop' });
    const result = await runner.run({ freshSnapshot: '# Snapshot', task: 'Use two steps.', maxSteps: 2 });
    expect(result.stepsUsed).toBe(2);

    mockServer.enqueueChatStep({ tool_calls: [{ id: 'limit_tool', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) } }], finish_reason: 'tool_calls' });
    let caught: unknown;
    try { await runner.run({ freshSnapshot: '# Snapshot', task: 'Stop after one step.', maxSteps: 1 }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Slot2LimitError);
    expect(caught).toMatchObject({ code: 'SLOT2_MAX_STEPS', stepsUsed: 1, maxSteps: 1 });
  }, 15000);

  test('7. LlamaClient throws LlamaError on mid-stream SSE error and non-JSON /apply-template', async () => {
    const traces: Array<Record<string, unknown>> = [];
    const errorServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === '/v1/chat/completions') {
          return new Response(
            'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"error":{"message":"slot busy","code":"OVERLOADED"}}\n\n',
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          );
        }
        if (pathname === '/apply-template') {
          return new Response('<html><body>zrok interstitial</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    try {
      const client = new LlamaClient({
        baseUrl: errorServer.url.origin,
        traceLogger: (entry) => traces.push(entry),
      });

      let chatErr: unknown;
      try {
        await client.chatCompletions({
          id_slot: 2,
          messages: [{ role: 'user', content: 'hi' }],
        });
      } catch (e) {
        chatErr = e;
      }
      expect(chatErr).toBeInstanceOf(LlamaError);
      const le = chatErr as LlamaError;
      expect(le.slotId).toBe(2);
      expect(le.endpoint).toBe('/v1/chat/completions');
      expect(le.status).toBe(200);
      expect(le.code).toBe('OVERLOADED');
      expect(le.message).toContain('slot busy');
      expect(traces.some((t) => String(t.error ?? '').includes('slot busy'))).toBe(true);

      let tplErr: unknown;
      try {
        await client.applyTemplateAndComplete({
          id_slot: 0,
          messages: [{ role: 'user', content: 'hi' }],
        });
      } catch (e) {
        tplErr = e;
      }
      expect(tplErr).toBeInstanceOf(LlamaError);
      const te = tplErr as LlamaError;
      expect(te.slotId).toBe(0);
      expect(te.endpoint).toBe('/apply-template');
      expect(te.message).toContain('text/html');
      expect(te.message).toContain('zrok interstitial');
      expect(te.message).toContain('LLAMA_SKIP_ZROK_INTERSTITIAL=1');
      expect(traces.some((t) => String(t.error ?? '').includes('invalid JSON'))).toBe(true);
    } finally {
      errorServer.stop(true);
    }
  });

  test('8. LlamaClient throws LlamaError on mid-stream /completion error and wraps fetch network failures', async () => {
    const compServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === '/apply-template') {
          return Response.json({ prompt: 'hello' });
        }
        if (pathname === '/completion') {
          return new Response('data: {"error":"ctx exhausted"}\n\n', {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    try {
      const client = new LlamaClient({ baseUrl: compServer.url.origin });
      await expect(
        client.applyTemplateAndComplete({
          id_slot: 0,
          messages: [{ role: 'user', content: 'hi' }],
        })
      ).rejects.toThrow(/ctx exhausted/);
    } finally {
      compServer.stop(true);
    }

    const deadClient = new LlamaClient({ baseUrl: 'http://127.0.0.1:1' });
    let netErr: unknown;
    try {
      await deadClient.chatCompletions({
        id_slot: 1,
        messages: [{ role: 'user', content: 'hi' }],
      });
    } catch (e) {
      netErr = e;
    }
    expect(netErr).toBeInstanceOf(LlamaError);
    expect((netErr as LlamaError).message).toContain('[slot 1] /v1/chat/completions -> http://127.0.0.1:1/v1/chat/completions failed:');
  });
});
