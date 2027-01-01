import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler, truncateToolOutput } from '@story-harness/llm';
import { initStoryRepo, lintRepo } from '@story-harness/repo';
import { EntityFrontmatterSchema, ModelProfileSchema, resolveThinkingBudget } from '@story-harness/shared';
import { loadPrompt } from '../src/prompts.ts';
import { createHarnessServer, deriveStoryEngineOptions } from '../src/server.ts';
import { Slot0Writer } from '../src/slot0Writer.ts';
import { Slot1Session } from '../src/slot1Session.ts';
import { Slot2Service } from '../src/slot2Service.ts';
import { startMockCycleServer, type MockCycleServer } from './mockCycleServer.ts';

const QUEUE = JSON.stringify({ ordering: 'linear', beats: [{ beat_id: 'b1', summary: 'Answer her.' }], canon_locks: [] });
const VERDICT = JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: [], hooks_kept: [] });
const MESSAGE = '\n\nI have enough to act now.\n';

let mock: MockCycleServer;
let root: string;
let repo: string;
beforeEach(() => {
  mock = startMockCycleServer();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-continuity-'));
  repo = path.join(root, 'repo');
  initStoryRepo(repo);
});
afterEach(() => {
  mock.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const client = () => new LlamaClient({ baseUrl: mock.baseUrl });
const chatBodies = () => mock.requests.filter((r) => r.pathname === '/v1/chat/completions').map((r) => r.body!);
const session = (extra: Partial<ConstructorParameters<typeof Slot1Session>[0]> = {}) => {
  const c = client();
  const scheduler = new SlotScheduler();
  return new Slot1Session({ client: c, scheduler, slot2Service: new Slot2Service({ client: c, scheduler }), repoDir: repo, ...extra });
};

describe('source backlinks and desk_stage leaks', () => {
  const entity = (source: string) => `---\nkind: person\nsource: "[[${source}]]"\n---\n## Invariants\n- Left-handed.\n\n## Epoch: main\n### Showrunner\n- Hides a debt.\n### Stage\n- Grey coat.\n`;

  test('a source: link into archives/ is kept by the schema and resolves', () => {
    expect(EntityFrontmatterSchema.parse({ kind: 'person', source: '[[archives/b/sections/cast.md]]' }).source).toBe('[[archives/b/sections/cast.md]]');
    write('archives/b/sections/cast.md', '# Cast\n\nMara.\n');
    write('entities/mara.md', entity('archives/b/sections/cast.md'));
    const result = lintRepo(repo);
    expect(result.errors).toEqual([]);
    expect(result.warnings.map((w) => w.code)).not.toContain('ENTITY_UNKNOWN_FRONTMATTER');
  });

  test('a source: link to a missing file is a BROKEN_WIKILINK', () => {
    write('entities/mara.md', entity('archives/b/sections/missing.md'));
    expect(lintRepo(repo).errors.map((e) => e.code)).toContain('BROKEN_WIKILINK');
  });

  test('#<epoch>/Showrunner on desk_stage.md warns without blocking', () => {
    write('entities/mara.md', '---\nkind: person\n---\n## Invariants\n- Left-handed.\n\n## Epoch: main\n### Showrunner\n- Hides a debt.\n### Stage\n- Grey coat.\n');
    write('desk_stage.md', '- [[entities/mara.md#main/Stage]]\n');
    write('desk_showrunner.md', '- [[entities/mara.md#main/Showrunner]]\n');
    expect(lintRepo(repo).warnings.map((w) => w.code)).not.toContain('DESK_STAGE_SHOWRUNNER_LEAK');
    write('desk_stage.md', '- [[entities/mara.md#main/Showrunner]] | sticky: watch\n');
    const result = lintRepo(repo);
    expect(result.ok).toBe(true);
    expect(result.warnings.map((w) => w.code)).toContain('DESK_STAGE_SHOWRUNNER_LEAK');
  });
});

test('the truncation footer names combined output for line and char limits', () => {
  for (const text of [Array(100).fill('x').join('\n'), 'y'.repeat(3000)]) {
    expect(truncateToolOutput(text)).toContain('combined command output');
  }
  expect(truncateToolOutput('short')).not.toContain('combined command output');
});

describe('Slot 1 cliffhanger continuity', () => {
  test('the draft sees only the latest tail, which does not stay in history', async () => {
    write('units/unit_01.md', '---\nmeaning: a\n---\nOLDEST_MARKER line.\n');
    write('units/unit_02.md', '---\nmeaning: b\n---\nMIDDLE_MARKER line.\n');
    const slot1 = session();
    write('units/unit_03.md', `---\nmeaning: c\n---\nHEAD_MARKER ${'filler '.repeat(400)}\n\n"Who sent you?" $& she asked.\n`);
    mock.enqueueChat(1, { content: QUEUE });
    await slot1.draftArcBeats();
    const sent = (chatBodies()[0]!.messages as Array<{ role: string; content: string }>).filter((m) => m.role === 'user').at(-1)!.content;
    expect(sent).toContain('"Who sent you?" $& she asked.');
    expect(sent).not.toContain('HEAD_MARKER');
    expect(sent).not.toContain('MIDDLE_MARKER');
    const history = slot1.getMessages().map((m) => m.content).join('\n');
    expect(history).not.toContain('Who sent you?');
    expect(history).toContain('Draft the next 1 to 3 unit Beat Queue');
  });
});

describe('thinking budgets', () => {
  const chat = async (budget: number) => {
    mock.enqueueChat(2, { content: 'ok' });
    await client().chatCompletions({ id_slot: 2, messages: [{ role: 'user', content: 'hi' }], reasoning_budget_tokens: budget, reasoning_budget_message: MESSAGE });
    return chatBodies().at(-1)!;
  };

  test('schema accepts -1 and rejects anything lower', () => {
    for (const key of ['slot0_thinking_budget_tokens', 'slot1_tool_budget_tokens', 'slot1_non_tool_thinking_budget_tokens', 'slot2_tool_budget_tokens']) {
      expect(ModelProfileSchema.safeParse({ reasoning: { [key]: -1 } }).success).toBe(true);
      expect(ModelProfileSchema.safeParse({ reasoning: { [key]: -2 } }).success).toBe(false);
    }
    expect(resolveThinkingBudget(true)).toBe(-1);
    expect(resolveThinkingBudget(false, 500)).toBe(0);
    expect(resolveThinkingBudget(true, 500)).toBe(500);
  });

  test('LlamaClient maps -1, 0 and a cap onto the request', async () => {
    const open = await chat(-1);
    expect(open).not.toHaveProperty('reasoning_budget');
    expect(open).not.toHaveProperty('reasoning_budget_message');
    expect(open).not.toHaveProperty('chat_template_kwargs');
    const off = await chat(0);
    expect(off.reasoning_budget).toBe(0);
    expect(off).not.toHaveProperty('reasoning_budget_tokens');
    expect(off).not.toHaveProperty('reasoning_budget_message');
    expect(off.chat_template_kwargs).toEqual({ enable_thinking: false });
    const capped = await chat(64);
    expect(capped.reasoning_budget).toBe(64);
    expect(capped).not.toHaveProperty('reasoning_budget_tokens');
    expect(capped.reasoning_budget_message).toBe(MESSAGE);
    expect(capped.chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  test('Slot0Writer sends off, unrestricted and capped settings', async () => {
    const run = async (enableThinking: boolean, thinkingBudgetTokens?: number) => {
      mock.requests.length = 0;
      await new Slot0Writer({ client: client(), scheduler: new SlotScheduler(), enableThinking, thinkingBudgetTokens, budgetMessage: MESSAGE })
        .generateUnit({ repoDir: repo, activeBeats: [] });
      return {
        template: mock.requests.find((r) => r.pathname === '/apply-template')!.body!,
        completion: mock.requests.find((r) => r.pathname === '/completion')!.body!,
      };
    };
    const off = await run(false, 300);
    expect(off.template.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(off.completion).not.toHaveProperty('reasoning_budget');
    const open = await run(true);
    expect(open.template).not.toHaveProperty('chat_template_kwargs');
    expect(open.completion).not.toHaveProperty('reasoning_budget');
    const capped = await run(true, 300);
    expect(capped.template.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(capped.completion.reasoning_budget).toBe(300);
    expect(capped.completion).not.toHaveProperty('reasoning_budget_tokens');
    expect(capped.completion.reasoning_budget_start_tag).toBe('<think>');
  });

  test('Slot 1 non-tool calls follow the configured budget', async () => {
    mock.enqueueChat(2, { content: VERDICT });
    await session().auditAndHarvest('unit_01', 'Rain.', []);
    expect(chatBodies().at(-1)!.chat_template_kwargs).toEqual({ enable_thinking: false });
    mock.enqueueChat(2, { content: VERDICT });
    await session({ nonToolBudgetTokens: -1 }).auditAndHarvest('unit_01', 'Rain.', []);
    expect(chatBodies().at(-1)!).not.toHaveProperty('chat_template_kwargs');
    expect(chatBodies().at(-1)!).not.toHaveProperty('reasoning_budget');
    expect(chatBodies().at(-1)!).not.toHaveProperty('reasoning_budget_message');
  });

  test('server forwards Slot 2 and Slot 1 non-tool settings', async () => {
    const profile = ModelProfileSchema.parse({ reasoning: { slot1_non_tool_enable_thinking: true, slot2_tool_budget_tokens: 321 } });
    const options = deriveStoryEngineOptions(profile);
    expect(options.slot1.nonToolBudgetTokens).toBe(-1);
    expect(options.slot2.reasoningBudget).toBe(321);

    const storiesRoot = path.join(root, 'stories');
    initStoryRepo(path.join(storiesRoot, 'wired'), { profile: { preferred_cycle: 'A' } });
    mock.enqueueChat(1, { content: QUEUE });
    mock.enqueueChat(2, { content: VERDICT });
    const server = createHarnessServer({ port: 0, storiesRoot, stateDir: path.join(root, 'state'), baseUrl: mock.baseUrl, modelProfile: profile });
    try {
      await (await fetch(new URL('/api/stories/wired/turn', server.url), { method: 'POST', body: JSON.stringify({ mode: 'coldStart' }) })).text();
    } finally {
      server.stop(true);
    }
    const slot2 = chatBodies().filter((b) => b.id_slot === 2);
    const audit = slot2.find((b) => b.response_format !== undefined)!;
    expect(audit).not.toHaveProperty('chat_template_kwargs');
    expect(audit).not.toHaveProperty('reasoning_budget');
    expect(audit).not.toHaveProperty('reasoning_budget_message');
    const reconcile = slot2.find((b) => b.tools !== undefined)!;
    expect(reconcile.reasoning_budget).toBe(321);
  });
});

test('prompts state the canon, backlink, debt and desk rules', () => {
  const assistant = loadPrompt('slot2_assistant');
  for (const phrase of [
    'committed `units/` (events already enacted in prose) > Story Bible (`archives/`) > `entities/*.md`',
    "follow the entity's `source:` link with `rg` / `sed -n`",
    'Never edit `units/TIMELINE.md` or `entities/INDEX.md`',
    'active binding contracts, bonds and legal obligations that constrain future scenes',
    'Never put bare `[[entities/slug.md]]` or `#<epoch>/Showrunner` on `desk_stage.md`',
  ]) expect(assistant).toContain(phrase);
  const ingest = loadPrompt('genesis_bible_policy');
  expect(ingest).toContain('source: "[[archives/<name>/sections/<file>.md]]"');
  expect(ingest).toContain('concrete invariants');
});
