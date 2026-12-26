import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, writeTextNormalized } from '@story-harness/repo';
import { loadModelProfile } from '../src/profile.ts';
import { createHarnessServer, deriveStoryEngineOptions } from '../src/server.ts';
import { SessionZeroService } from '../src/sessionZero.ts';
import { Slot0Writer } from '../src/slot0Writer.ts';
import { Slot2Service } from '../src/slot2Service.ts';
import { loadPrompt } from '../src/prompts.ts';
import { startMockCycleServer, type MockCycleServer } from './mockCycleServer.ts';

const gemmaFile = path.resolve(import.meta.dir, '../../../profiles/gemma4_26b.yaml');
const envKeys = ['LLAMA_CTX_LIMIT', 'FALLBACK_N_CTX'] as const;
let savedEnv: Array<string | undefined> = [];
let mock: MockCycleServer;
let root: string;

beforeEach(() => {
  savedEnv = envKeys.map((key) => process.env[key]);
  for (const key of envKeys) delete process.env[key];
  mock = startMockCycleServer();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-wiring-'));
});
afterEach(() => {
  envKeys.forEach((key, i) => { if (savedEnv[i] !== undefined) process.env[key] = savedEnv[i]; });
  mock.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('profile wiring', () => {
  test('gemma4_26b yields the expected Slot 0 and Slot 1 settings', () => {
    const profile = loadModelProfile(gemmaFile);
    const options = deriveStoryEngineOptions(profile);
    expect(options.slot0).toEqual({
      samplers: profile.samplers,
      compactionWarnTokens: 6144,
      enableThinking: profile.reasoning.slot0_enable_thinking,
      thinkingBudgetTokens: profile.reasoning.slot0_enable_thinking
        ? (profile.reasoning.slot0_thinking_budget_tokens ?? -1)
        : 0,
      budgetMessage: profile.reasoning.budget_message,
      thinkingTags: { start: '<|channel>thought', end: '<channel|>' },
    });
    expect(options.slot1).toEqual({
      ctxLimit: 8192,
      deskShowrunnerBudget: 1228,
      toolBudgetTokens: profile.reasoning.slot1_tool_budget_tokens,
      nonToolBudgetTokens: profile.reasoning.slot1_non_tool_enable_thinking
        ? (profile.reasoning.slot1_non_tool_thinking_budget_tokens ?? -1)
        : 0,
      budgetMessage: profile.reasoning.budget_message,
      compactionWarnTokens: 6144,
    });
    expect(options.slot2).toEqual({
      reasoningBudget: profile.reasoning.slot2_tool_budget_tokens,
      reasoningBudgetMessage: profile.reasoning.budget_message,
      ...(profile.samplers.repeat_penalty !== undefined
        ? { repeatPenalty: profile.samplers.repeat_penalty }
        : {}),
    });
  });

  test('a turn through the server sends the profile sampler and tool budget', async () => {
    const baseProfile = loadModelProfile(gemmaFile);
    const fixtureProfile = {
      ...baseProfile,
      reasoning: { ...baseProfile.reasoning, slot1_tool_budget_tokens: 896 },
    };
    const storiesRoot = path.join(root, 'stories');
    initStoryRepo(path.join(storiesRoot, 'wired'), { profile: { preferred_cycle: 'A' } });
    mock.enqueueChat(1, { content: JSON.stringify({ ordering: 'linear', beats: [{ beat_id: 'b1', summary: 'Rain falls.' }], canon_locks: [] }) });
    const server = createHarnessServer({ port: 0, storiesRoot, stateDir: path.join(root, 'state'), baseUrl: mock.baseUrl, modelProfile: fixtureProfile });
    try {
      await (await fetch(new URL('/api/stories/wired/turn', server.url), { method: 'POST', body: JSON.stringify({ mode: 'coldStart' }) })).text();
    } finally {
      server.stop(true);
    }
    const planning = mock.requests.find((r) => r.slotId === 1 && r.pathname === '/v1/chat/completions');
    expect(planning?.body?.reasoning_budget_tokens).toBe(896);
    const prose = mock.requests.find((r) => r.slotId === 0 && r.pathname === '/completion');
    expect(prose?.body?.dry_multiplier).toBe(fixtureProfile.samplers.dry_multiplier);
  });

  test('Slot0Writer applies the configured DRY multiplier', async () => {
    const repo = path.join(root, 'repo');
    initStoryRepo(repo);
    const client = new LlamaClient({ baseUrl: mock.baseUrl });
    const scheduler = new SlotScheduler();
    await new Slot0Writer({ client, scheduler, samplers: { dry_multiplier: 0.6 } })
      .generateUnit({ repoDir: repo, activeBeats: [] });
    expect(mock.requests.find((r) => r.pathname === '/completion')?.body?.dry_multiplier).toBe(0.6);
  });

  test('Session Zero sends the intent prompt only as the system message', async () => {
    const intentPrompt = loadPrompt('slot1_author_intent');
    mock.enqueueChat(2, { content: '# Author Intent\n\nMara keeps watch.' });
    const client = new LlamaClient({ baseUrl: mock.baseUrl });
    const scheduler = new SlotScheduler();
    const slot2Service = new Slot2Service({ client, scheduler });
    // The later bootstrap step is not under test and may reject on the mock's default replies.
    await new SessionZeroService({ client, scheduler, slot2Service })
      .igniteStory(path.join(root, 'genesis'), { premise: 'A watch.', gitAuthor: { name: 'Test', email: 'test@example.com' } })
      .catch(() => {});
    const messages = mock.requests.find((r) => r.pathname === '/v1/chat/completions')!.body!.messages as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: 'system', content: intentPrompt });
    expect(messages[1]!.content).toStartWith('Premise:\nA watch.');
    expect(messages[1]!.content).not.toContain(intentPrompt);
  });

  test('Slot 2 prompt carries the stage-curation guardrail', () => {
    const prompt = loadPrompt('slot2_assistant');
    expect(prompt).toContain('keep the opening setting entity');
    expect(prompt).toContain('[OFF-STAGE — not yet met]');
  });
});
