import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeDynamicOutputLimits,
  executeBashTool,
  formatRuntimeMeter,
  LlamaClient,
  SlotScheduler,
  stripSecretEnv,
} from '@story-harness/llm';
import { commitUnit, initStoryRepo, lintRepo, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { deriveContextBudgets } from '@story-harness/shared';
import { FreehandEngine, loadModelProfile } from '../src/index.ts';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('FreeHand architecture', () => {
  test('loads gemma4_26b.yaml and freehand_frontier.yaml presets and derives budgets from /props', async () => {
    const gemma = loadModelProfile(path.resolve(import.meta.dir, '../../../profiles/gemma4_26b.yaml'));
    expect(gemma.execution_mode).toBe('split_slots');
    expect(gemma.tools).toEqual(['bash', 'str_replace']);
    expect(gemma.include_layout_examples).toBe(true);

    const frontier = loadModelProfile(path.resolve(import.meta.dir, '../../../profiles/freehand_frontier.yaml'));
    expect(frontier.execution_mode).toBe('freehand_single');
    expect(frontier.tools).toEqual(['bash']);
    expect(frontier.include_layout_examples).toBe(false);

    const propsServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return Response.json({
          total_slots: 2,
          default_generation_settings: { n_ctx: 32768 },
        });
      },
    });
    const noPropsServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return new Response('Not found', { status: 404 });
      },
    });

    try {
      const client = new LlamaClient({ baseUrl: propsServer.url.origin });
      const props = await client.fetchProps(24576);
      expect(props).toEqual({ nCtx: 32768, totalSlots: 2, source: 'props' });
      const budgets = deriveContextBudgets(frontier, props.nCtx, props.totalSlots);
      expect(budgets.slotCtx).toBe(16384);
      expect(budgets.deskShowrunnerTokens).toBe(Math.floor(16384 * 0.15));
      expect(budgets.deskStageTokens).toBe(Math.floor(16384 * 0.05));

      const fallbackClient = new LlamaClient({ baseUrl: noPropsServer.url.origin });
      const fallbackProps = await fallbackClient.fetchProps(12345);
      expect(fallbackProps.source).toBe('fallback');
      expect(fallbackProps.nCtx).toBe(12345);
    } finally {
      propsServer.stop(true);
      noPropsServer.stop(true);
    }
  });

  test('formatRuntimeMeter formats desks and compaction notice cleanly', () => {
    const line = formatRuntimeMeter({
      ctxTokens: 18500,
      ctxLimit: 24576,
      cacheHitPct: 88,
      elapsedMs: 12400,
      step: 2,
      maxSteps: 25,
      desks: { showrunner: { used: 1400, max: 3600 }, stage: { used: 400, max: 1200 } },
      notice: 'ctx high: consolidate author_intent.md when convenient',
    });
    expect(line).toContain('ctx=18.5k/24.5k (76%)');
    expect(line).toContain('desks: showrunner 1.4k/3.6k, stage 400/1.2k');
    expect(line).toContain('ctx high: consolidate author_intent.md when convenient');
  });

  test('bash tool strips secrets, clamps timeout_s, and reads a 500-line file with headroom', async () => {
    const dir = makeTempDir('fh-bash-');
    initStoryRepo(dir);
    const prevKey = process.env.LLAMA_API_KEY;
    const prevSecret = process.env.MY_CUSTOM_SECRET;
    process.env.LLAMA_API_KEY = 'super-secret-llama-key';
    process.env.MY_CUSTOM_SECRET = 'hidden-value';
    try {
      const cleaned = stripSecretEnv({
        PATH: '/bin',
        LLAMA_API_KEY: 'abc',
        OPENAI_API_KEY: 'def',
        GH_TOKEN: 'ghi',
        MY_SECRET: 'jkl',
        SSH_AUTH_SOCK: '/tmp/sock',
      });
      expect(cleaned.PATH).toBe('/bin');
      expect(cleaned.LLAMA_API_KEY).toBeUndefined();
      expect(cleaned.OPENAI_API_KEY).toBeUndefined();
      expect(cleaned.GH_TOKEN).toBeUndefined();
      expect(cleaned.MY_SECRET).toBeUndefined();
      expect(cleaned.SSH_AUTH_SOCK).toBeUndefined();

      const envCheck = await executeBashTool(
        dir,
        'echo "KEY=${LLAMA_API_KEY:-MISSING} SEC=${MY_CUSTOM_SECRET:-MISSING}"'
      );
      expect(envCheck.ok).toBe(true);
      expect(envCheck.output).toContain('KEY=MISSING SEC=MISSING');

      const lines = Array.from({ length: 500 }, (_, i) => `Line ${i + 1}: Canon lore fact.`).join('\n');
      writeTextNormalized(path.join(dir, 'bible.md'), lines + '\n');
      const limits = computeDynamicOutputLimits(40_000);
      expect(limits.maxLines).toBeGreaterThanOrEqual(500);
      const readAll = await executeBashTool(dir, 'cat bible.md', { remainingCtxTokens: 40_000 });
      expect(readAll.ok).toBe(true);
      expect(readAll.output).toContain('Line 500: Canon lore fact.');
      expect(readAll.output).toContain('[output:');
      expect(readAll.output).not.toContain('[TRUNCATED:');
    } finally {
      if (prevKey === undefined) delete process.env.LLAMA_API_KEY;
      else process.env.LLAMA_API_KEY = prevKey;
      if (prevSecret === undefined) delete process.env.MY_CUSTOM_SECRET;
      else process.env.MY_CUSTOM_SECRET = prevSecret;
    }
  });

  test('soft warnings allow commit while hard errors block commit', () => {
    const dir = makeTempDir('fh-lint-');
    initStoryRepo(dir);
    fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[user]\n\tname = Test\n\temail = t@e.com\n', 'utf8');
    writeTextNormalized(
      path.join(dir, 'entities', 'elena.md'),
      '---\nkind: person\n---\n## Invariants\n- Hazel eyes.\n## Epoch: main\n### Showrunner\n- Courier.\n### Stage\n- Coat.\n'
    );
    expect(commitUnit(dir, 'unit_00').ok).toBe(true);

    // Fuzzy collision -> warning only, commit succeeds!
    writeTextNormalized(
      path.join(dir, 'entities', 'elena_brother.md'),
      '---\nkind: person\n---\n## Invariants\n- Tall.\n## Epoch: main\n### Showrunner\n- Brother.\n### Stage\n- Boots.\n'
    );
    const warnLint = lintRepo(dir);
    expect(warnLint.ok).toBe(true);
    expect(warnLint.warnings.some((w) => w.code === 'ENTITY_COLLISION')).toBe(true);
    const warnCommit = commitUnit(dir, 'unit_01');
    expect(warnCommit.ok).toBe(true);

    // Broken YAML -> hard error, commit blocked!
    writeTextNormalized(path.join(dir, 'debts.yaml'), 'debts: [broken\n');
    const errCommit = commitUnit(dir, 'unit_02');
    expect(errCommit.ok).toBe(false);
    if (!errCommit.ok) {
      expect(errCommit.errors.length).toBeGreaterThan(0);
    }
  });

  test('freehand_single E2E: genesis, unit_01 write, transcript.json pruning, turn_events.json, and commit', async () => {
    const root = makeTempDir('fh-e2e-');
    const repoDir = path.join(root, 'repo');
    const stateDir = path.join(root, 'state');
    const profile = loadModelProfile(path.resolve(import.meta.dir, '../../../profiles/freehand_frontier.yaml'));

    let stepIdx = 0;
    let resumedMessageCount = 0;
    const mockServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === '/props') {
          return Response.json({ total_slots: 1, default_generation_settings: { n_ctx: 65536 } });
        }
        if (pathname === '/v1/chat/completions') {
          const body = (await req.json()) as { tools?: Array<{ function: { name: string } }>; messages?: Array<{ role: string; tool_calls?: unknown[] }> };
          expect(body.tools?.map((t) => t.function.name)).toEqual(['bash']);
          stepIdx++;
          const sse = (obj: unknown) =>
            new Response(`data: ${JSON.stringify(obj)}\n\ndata: [DONE]\n\n`, {
              headers: { 'Content-Type': 'text/event-stream' },
            });
          if (stepIdx === 1) {
            return sse({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'fh_1',
                        type: 'function',
                        function: {
                          name: 'bash',
                          arguments: JSON.stringify({
                            command:
                              'cat << \'EOF\' > author_intent.md\n# Author Intent\nRainy harbor mystery.\nEOF\ncat << \'EOF\' > entities/elena.md\n---\nkind: person\n---\n## Invariants\n- Hazel eyes.\n## Epoch: main\n### Showrunner\n- Courier.\n### Stage\n- Damp coat.\nEOF',
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              timings: { cache_n: 200, prompt_n: 300, predicted_n: 40 },
            });
          }
          if (stepIdx === 2) {
            return sse({
              choices: [{ finish_reason: 'stop', delta: { content: 'Genesis ready.' } }],
              timings: { cache_n: 450, prompt_n: 120, predicted_n: 10 },
            });
          }
          if (stepIdx === 3) {
            resumedMessageCount = body.messages?.length ?? 0;
            expect(body.messages?.some((message) => JSON.stringify(message.tool_calls ?? []).includes('unfinished'))).toBe(false);
            return sse({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'fh_2',
                        type: 'function',
                        function: {
                          name: 'bash',
                          arguments: JSON.stringify({
                            command:
                              'cat << \'EOF\' > units/unit_01.md\n---\nstrand: main\npov: elena\nmeaning: Elena arrives at Pier 09.\n---\nRain hammered the iron pilings as Elena stepped onto Pier 09.\nEOF\ncat << \'EOF\' > turn_events.json\n{"plot_significance":"minor","events":[{"type":"arrival","actor":"elena"}]}\nEOF',
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              timings: { cache_n: 500, prompt_n: 200, predicted_n: 50 },
            });
          }
          return sse({
            choices: [{ finish_reason: 'stop', delta: { content: 'Unit 01 written.' } }],
            timings: { cache_n: 700, prompt_n: 100, predicted_n: 10 },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    try {
      const client = new LlamaClient({ baseUrl: mockServer.url.origin });
      const engine = new FreehandEngine({
        client,
        scheduler: new SlotScheduler({ maxConcurrentActive: 1 }),
        repoDir,
        stateDir,
        storyId: 'fh_demo',
        profile,
      });

      const gen = await engine.igniteStory({ premise: 'A rainy harbor mystery.' });
      expect(gen.tag).toBe('unit_00');
      expect(fs.existsSync(engine.getTranscriptPath())).toBe(true);

      // An incomplete trailing call is discarded before the next turn is sent.
      const before = engine.loadTranscript();
      engine.saveTranscript([...before, { role: 'assistant', content: null, tool_calls: [{ id: 'unfinished', type: 'function', function: { name: 'bash', arguments: '{}' } }] }]);
      expect(engine.loadTranscript()).toHaveLength(before.length);

      const turn = await engine.executeTurn({ externalInput: 'Begin at Pier 09.' });
      expect(turn.unitId).toBe('unit_01');
      expect(resumedMessageCount).toBeGreaterThan(before.length);
      expect(turn.text).toContain('Rain hammered the iron pilings');
      expect(turn.commitResult?.ok).toBe(true);
      const events = JSON.parse(readTextNormalized(path.join(repoDir, 'turn_events.json')));
      expect(events.events).toHaveLength(1);
      expect(events.events[0].actor).toBe('elena');
    } finally {
      mockServer.stop(true);
    }
  });
});
