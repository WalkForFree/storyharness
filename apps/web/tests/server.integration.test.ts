import { afterEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient } from '../../../packages/llm/src/client';
import { initStoryRepo, runGit } from '../../../packages/repo/src/index';
import { createHarnessServer } from '../../harness/src/server';
import { FreehandEngine } from '../../harness/src/freehandEngine';
import { loadModelProfile } from '../../harness/src/profile';
import { startMockCycleServer, type MockCycleServer } from '../../harness/tests/mockCycleServer';

const servers: ReturnType<typeof createHarnessServer>[] = [];
const dirs: string[] = [];
const mockServers: MockCycleServer[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); for (const mock of mockServers.splice(0)) mock.stop(); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

it('serves the harness health route on an ephemeral port', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-web-test-')); dirs.push(root);
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot: path.join(root, 'stories'), stateDir: path.join(root, 'state') }); servers.push(server);
  const response = await fetch(new URL('/api/health', server.url));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
});

it('lists, saves, validates, and switches global model profiles without changing loaded story engines', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-model-profile-')); dirs.push(root);
  const profilesDir = path.join(root, 'profiles'); fs.mkdirSync(profilesDir, { recursive: true });
  const split = 'name: split\nexecution_mode: split_slots\ntools: [bash, str_replace]\n';
  const freehand = 'name: freehand\nexecution_mode: freehand_single\ntools: [bash]\nsamplers: {}\n';
  fs.writeFileSync(path.join(profilesDir, 'split.yaml'), split); fs.writeFileSync(path.join(profilesDir, 'freehand.yaml'), freehand);
  const storiesRoot = path.join(root, 'stories'); initStoryRepo(path.join(storiesRoot, 'loaded'), { profile: { preferred_cycle: 'A', delivery_scope: 'scene', agency_lock: true, strict_engine_authority: false } });
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot, stateDir: path.join(root, 'state'), profilesDir, activeProfileFile: 'split.yaml', modelProfile: { name: 'split', execution_mode: 'split_slots', tools: ['bash', 'str_replace'], include_layout_examples: true, reasoning: { slot0_enable_thinking: false, slot1_tool_budget_tokens: 128, slot1_non_tool_enable_thinking: false, slot2_tool_budget_tokens: 128, budget_message: '' }, samplers: {}, ratios: { desk_showrunner_ratio: .15, desk_stage_ratio: .05, rolling_prose_ratio: .15, compaction_warn_ratio: .75 }, safety: { default_timeout_s: 30, max_timeout_s: 300, safety_max_steps: 25, fallback_n_ctx: 24576 } } }); servers.push(server);
  const list = await (await fetch(new URL('/api/profiles', server.url))).json() as { active: string; profiles: Array<{ file: string }> };
  expect(list.active).toBe('split.yaml'); expect(list.profiles.map((p) => p.file)).toEqual(['freehand.yaml', 'split.yaml']);
  const stateBefore = await fetch(new URL('/api/stories/loaded/state', server.url)).then((r) => r.json()) as { execution_mode: string };
  expect(stateBefore.execution_mode).toBe('split_slots');
  const save = await fetch(new URL('/api/profiles/split.yaml', server.url), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rawYaml: 'name: split\nexecution_mode: freehand_single\ntools: [bash]\n' }) });
  expect(save.status).toBe(200); expect(await save.json()).toMatchObject({ isActive: true, requiresReload: true });
  const invalid = await fetch(new URL('/api/profiles/split.yaml', server.url), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: { tools: [] } }) });
  expect(invalid.status).toBe(400);
  const traversal = await fetch(new URL(`/api/profiles/${encodeURIComponent('../escape.yaml')}`, server.url), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rawYaml: freehand }) });
  expect(traversal.status).toBe(400);
  const stateAfterSave = await fetch(new URL('/api/stories/loaded/state', server.url)).then((r) => r.json()) as { execution_mode: string };
  expect(stateAfterSave.execution_mode).toBe('split_slots');
  const switched = await fetch(new URL('/api/profiles/active', server.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file: 'freehand.yaml' }) });
  expect(switched.status).toBe(200); expect(await switched.json()).toMatchObject({ active: 'freehand.yaml', loadedStoriesCount: 1 });
  const stateAfter = await fetch(new URL('/api/stories/loaded/state', server.url)).then((r) => r.json()) as { execution_mode: string };
  expect(stateAfter.execution_mode).toBe('split_slots');
});

it('routes non-streaming story ignition through FreehandEngine for freehand_single profiles', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-non-stream-freehand-')); dirs.push(root);
  const ignite = spyOn(FreehandEngine.prototype, 'igniteStory').mockImplementation(async () => {
    const repoDir = path.join(root, 'stories', 'nonstream');
    initStoryRepo(repoDir, { profile: { preferred_cycle: 'A', delivery_scope: 'test', agency_lock: false, strict_engine_authority: false } });
    return { repoDir, unitId: 'unit_00', tag: 'unit_00', commitHash: 'test-hash', authorIntent: '# Test\n' };
  });
  try {
    const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot: path.join(root, 'stories'), stateDir: path.join(root, 'state'), modelProfile: loadModelProfile(path.resolve('profiles/freehand_frontier.yaml')) }); servers.push(server);
    const response = await fetch(new URL('/api/stories', server.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'nonstream', premise: 'A short test.' }) });
    expect(response.status).toBe(201);
    expect(ignite).toHaveBeenCalledTimes(1);
    expect(ignite.mock.calls[0]?.[0].premise).toBe('A short test.');
  } finally { ignite.mockRestore(); }
});

it('reports persisted recovery markers, staged lookahead, and FreeHand transcript status safely', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-recovery-state-')); dirs.push(root);
  const storiesRoot = path.join(root, 'stories'); const stateDir = path.join(root, 'state'); const repoDir = path.join(storiesRoot, 'recover');
  initStoryRepo(repoDir, { profile: { preferred_cycle: 'A', delivery_scope: 'recovery test', agency_lock: false, strict_engine_authority: false } });
  fs.mkdirSync(path.join(repoDir, 'staged'), { recursive: true }); fs.writeFileSync(path.join(repoDir, 'staged', 'unit_05.md'), '---\nmeaning: staged\n---\nDraft.\n');
  fs.mkdirSync(stateDir, { recursive: true });
  const runtimeFile = path.join(stateDir, 'recover.json');
  fs.writeFileSync(runtimeFile, JSON.stringify({ pending_reconcile: { unitId: 'unit_04', unitPath: 'units/unit_04.md' } }));
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot, stateDir }); servers.push(server);
  const readRecovery = async (id: string) => (await fetch(new URL(`/api/stories/${id}/state`, server.url)).then((r) => r.json()) as { recovery: Record<string, unknown> }).recovery;
  expect(await readRecovery('recover')).toMatchObject({ hasPendingReconcile: true, pendingReason: 'unit_04', stagedUnit: 'unit_05' });
  fs.writeFileSync(runtimeFile, JSON.stringify({ cycleA: { pendingDeskDelta: 'DeskDelta: updated pointers.' } }));
  expect(await readRecovery('recover')).toMatchObject({ hasPendingReconcile: true, pendingReason: 'A desk update is waiting to be applied to the next unit.', stagedUnit: 'unit_05' });
  fs.rmSync(runtimeFile, { force: true }); fs.rmSync(path.join(repoDir, 'staged', 'unit_05.md'), { force: true });
  expect(await readRecovery('recover')).toEqual({ hasPendingReconcile: false });

  const freehandDir = path.join(storiesRoot, 'freehand-recover');
  initStoryRepo(freehandDir, { profile: { preferred_cycle: 'A', delivery_scope: 'freehand recovery test', agency_lock: false, strict_engine_authority: false } });
  const freehandStateDir = path.join(root, 'freehand-state'); fs.mkdirSync(path.join(freehandStateDir, 'freehand-recover'), { recursive: true });
  fs.writeFileSync(path.join(freehandStateDir, 'freehand-recover.json'), '{corrupt');
  fs.writeFileSync(path.join(freehandStateDir, 'freehand-recover', 'transcript.json'), '{corrupt');
  const freehandServer = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot, stateDir: freehandStateDir, modelProfile: loadModelProfile(path.resolve('profiles/freehand_frontier.yaml')) }); servers.push(freehandServer);
  const freehandUrl = new URL('/api/stories/freehand-recover/state', freehandServer.url);
  expect((await fetch(freehandUrl).then((r) => r.json()) as { recovery: Record<string, unknown> }).recovery).toMatchObject({ hasPendingReconcile: false, hasFreehandTranscript: false, freehandTranscriptMessages: 0 });
  fs.writeFileSync(path.join(freehandStateDir, 'freehand-recover', 'transcript.json'), JSON.stringify([{ role: 'system' }, { role: 'assistant' }]));
  expect((await fetch(freehandUrl).then((r) => r.json()) as { recovery: Record<string, unknown> }).recovery).toMatchObject({ hasPendingReconcile: false, hasFreehandTranscript: true, freehandTranscriptMessages: 2 });
});

it('returns runtime mode and validates/merges per-story narrative profile patches', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-profile-test-')); dirs.push(root);
  const storiesRoot = path.join(root, 'stories');
  const repoDir = path.join(storiesRoot, 'profile_story');
  initStoryRepo(repoDir, { profile: { preferred_cycle: 'A', delivery_scope: 'scene', agency_lock: true, strict_engine_authority: false } });
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot, stateDir: path.join(root, 'state') }); servers.push(server);
  const stateResponse = await fetch(new URL('/api/stories/profile_story/state', server.url));
  const initial = await stateResponse.json() as { execution_mode: string; model_profile_name: string; narrative_profile: Record<string, unknown> };
  expect(initial.execution_mode).toBe('split_slots');
  expect(initial.model_profile_name).toBeString();

  const patchResponse = await fetch(new URL('/api/stories/profile_story/profile', server.url), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delivery_scope: 'chapter', preferred_cycle: 'B' }),
  });
  expect(patchResponse.status).toBe(200);
  const patched = await patchResponse.json() as { narrative_profile: Record<string, unknown> };
  expect(patched.narrative_profile).toMatchObject({ delivery_scope: 'chapter', preferred_cycle: 'B', agency_lock: true, strict_engine_authority: false });
  const persistedResponse = await fetch(new URL('/api/stories/profile_story/state', server.url));
  expect((await persistedResponse.json() as { narrative_profile: Record<string, unknown> }).narrative_profile).toMatchObject({ delivery_scope: 'chapter', preferred_cycle: 'B' });

  const invalidResponse = await fetch(new URL('/api/stories/profile_story/profile', server.url), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ preferred_cycle: 'Z' }),
  });
  expect(invalidResponse.status).toBe(400);
});

it('lists resumable checkpoints and deletes only incomplete drafts by default', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-draft-test-')); dirs.push(root);
  const storiesRoot = path.join(root, 'stories'); const stateDir = path.join(root, 'state');
  const draftDir = path.join(storiesRoot, 'draft_one'); initStoryRepo(draftDir);
  fs.mkdirSync(path.join(draftDir, 'archives'), { recursive: true }); fs.writeFileSync(path.join(draftDir, 'archives', 'INDEX.md'), '# Archive\n');
  fs.mkdirSync(path.join(draftDir, 'entities'), { recursive: true }); fs.writeFileSync(path.join(draftDir, 'entities', 'elena.md'), '# Elena\n');
  fs.mkdirSync(path.join(stateDir, 'draft_one'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'draft_one', 'genesis_state.json'), JSON.stringify({ premise: 'A lost lighthouse letter', lastPhase: 'synthesizing_intent', lastError: 'paused', updatedAt: '2026-01-01T00:00:00Z' }));
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot, stateDir }); servers.push(server);
  const listed = await (await fetch(new URL('/api/stories', server.url))).json() as { stories: string[]; summaries: Array<{ id: string; status: string; checkpoints: Record<string, boolean>; premisePreview?: string }> };
  expect(listed.stories).toContain('draft_one');
  expect(listed.summaries[0]).toMatchObject({ id: 'draft_one', status: 'incomplete', premisePreview: 'A lost lighthouse letter', checkpoints: { repo: true, archives: true, entities: true, authorIntent: true, unit00: false } });
  const removed = await fetch(new URL('/api/stories/draft_one', server.url), { method: 'DELETE' });
  expect(removed.status).toBe(200); expect(await removed.json()).toEqual({ ok: true, id: 'draft_one' });
  expect(fs.existsSync(draftDir)).toBe(false); expect(fs.existsSync(path.join(stateDir, 'draft_one'))).toBe(false);

  const committed = path.join(storiesRoot, 'ready_one'); initStoryRepo(committed);
  const { runGit } = await import('../../../packages/repo/src/index');
  runGit(committed, ['config', 'user.name', 'Test']); runGit(committed, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(committed, 'units', 'unit_00.md'), '---\nmeaning: genesis\n---\n');
  runGit(committed, ['add', '.']); runGit(committed, ['commit', '-m', 'genesis']); runGit(committed, ['tag', 'unit_00']);
  const refused = await fetch(new URL('/api/stories/ready_one', server.url), { method: 'DELETE' });
  expect(refused.status).toBe(409);
});

it('persists failed genesis inputs and resumes when premise is omitted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-resume-test-')); dirs.push(root);
  const stateDir = path.join(root, 'state');
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot: path.join(root, 'stories'), stateDir, client: new LlamaClient({ baseUrl: 'http://127.0.0.1:1' }) }); servers.push(server);
  const start = (body: Record<string, unknown>) => fetch(new URL('/api/stories?stream=1&keep=1', server.url), { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(body) });
  const first = await start({ id: 'resume_me', premise: 'A letter returns every winter', narrative_profile: { delivery_scope: 'novel', agency_lock: true, strict_engine_authority: false, preferred_cycle: 'A' } });
  expect(first.status).toBe(200); await first.text();
  const metadata = path.join(stateDir, 'resume_me', 'genesis_state.json');
  expect(JSON.parse(fs.readFileSync(metadata, 'utf8'))).toMatchObject({ premise: 'A letter returns every winter' });
  const resumed = await start({ id: 'resume_me', resume: true });
  expect(resumed.status).toBe(200); await resumed.text();
  expect(JSON.parse(fs.readFileSync(metadata, 'utf8'))).toMatchObject({ premise: 'A letter returns every winter' });
});

it('maps a genesis Slot 2 max-step failure to a recoverable SSE error and preserves partial canon', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-slot2-limit-')); dirs.push(root);
  const mock = startMockCycleServer(); mockServers.push(mock);
  const profile = loadModelProfile(path.resolve('profiles/gemma4_26b.yaml'));
  const server = createHarnessServer({
    port: 0, hostname: '127.0.0.1', storiesRoot: path.join(root, 'stories'), stateDir: path.join(root, 'state'),
    client: new LlamaClient({ baseUrl: mock.baseUrl }),
    modelProfile: { ...profile, safety: { ...profile.safety, safety_max_steps: 1 } },
  });
  servers.push(server);
  mock.enqueueChat(2, { tool_calls: [{ id: 'write_partial', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: "printf -- '---\\nkind: person\\n---\\n## Invariants\\n- Written before the fuse.\\n' > entities/partial.md" }) } }], finish_reason: 'tool_calls' });
  const response = await fetch(new URL('/api/stories?stream=1&keep=1', server.url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ id: 'slot2_limit', premise: 'A paused canon story.', seedArchive: { sourceName: 'story_bible', type: 'md', bibleText: '# Canon\n\nA lighthouse keeper waits.\n' } }),
  });
  expect(response.status).toBe(200);
  const stream = await response.text();
  const errorFrame = stream.match(/event: error\ndata: (\{[^\n]+\})/);
  expect(errorFrame).not.toBeNull();
  const payload = JSON.parse(errorFrame![1]!) as Record<string, unknown>;
  expect(payload).toMatchObject({ code: 'SLOT2_MAX_STEPS', phase: 'ingesting_canon', recoverable: true, reason: 'max_steps', stepsUsed: 1, maxSteps: 1, step: 'archives', status: 'failed' });
  const repoDir = path.join(root, 'stories', 'slot2_limit');
  expect(fs.readFileSync(path.join(repoDir, 'entities', 'partial.md'), 'utf8')).toContain('Written before the fuse.');
  const metadataPath = path.join(root, 'state', 'slot2_limit', 'genesis_state.json');
  expect(JSON.parse(fs.readFileSync(metadataPath, 'utf8'))).toMatchObject({ lastPhase: 'ingesting_canon', lastCode: 'SLOT2_MAX_STEPS', stepsUsed: 1, ingestCompleted: false });
  const listed = await fetch(new URL('/api/stories', server.url)).then((r) => r.json()) as { summaries: Array<Record<string, unknown>> };
  expect(listed.summaries[0]).toMatchObject({ lastCode: 'SLOT2_MAX_STEPS', ingestCompleted: false });
  mock.enqueueChat(2, { tool_calls: [{ id: 'write_partial_http', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: "printf -- '---\\nkind: person\\n---\\n## Invariants\\n- Preserved by the HTTP path.\\n' > entities/partial.md" }) } }], finish_reason: 'tool_calls' });
  const nonStream = await fetch(new URL('/api/stories', server.url), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'slot2_limit_http', premise: 'A paused canon story.', seedArchive: { sourceName: 'story_bible', type: 'md', bibleText: '# Canon\n\nA lighthouse keeper waits.\n' } }),
  });
  expect(nonStream.status).toBe(409);
  expect(await nonStream.json()).toMatchObject({ error: { code: 'SLOT2_MAX_STEPS', recoverable: true, reason: 'max_steps', stepsUsed: 1, maxSteps: 1, phase: 'ingesting_canon' } });
  expect(fs.existsSync(path.join(root, 'stories', 'slot2_limit_http', 'entities', 'partial.md'))).toBe(true);
});

it('streams structured Skip progress, keeps existing entities, commits unit_00, and removes temporary genesis state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-slot2-skip-')); dirs.push(root);
  const mock = startMockCycleServer(); mockServers.push(mock);
  const storyId = 'slot2_skip';
  const storiesRoot = path.join(root, 'stories');
  const stateDir = path.join(root, 'state');
  const repoDir = path.join(storiesRoot, storyId);
  const draftDir = path.join(stateDir, storyId);
  const biblePath = path.join(draftDir, 'genesis_bible.md');
  initStoryRepo(repoDir);
  fs.mkdirSync(draftDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'entities', 'partial.md'), '---\nkind: person\nstatus: active\n---\n## Invariants\n- Kept on skip.\n\n## Epoch: main\n### Showrunner\n- Waiting at the lighthouse.\n### Stage\n- Salt on the coat.\n');
  fs.writeFileSync(path.join(repoDir, 'desk_stage.md'), '# Desk: Stage\n- [[entities/partial.md#Invariants]]\n- [[entities/partial.md#main/Stage]]\n');
  fs.writeFileSync(biblePath, '# Canon\n\nA lighthouse keeper waits.\n');
  fs.writeFileSync(path.join(stateDir, `${storyId}.json`), JSON.stringify({ ignition: {} }));
  fs.writeFileSync(path.join(draftDir, 'genesis_state.json'), JSON.stringify({ premise: 'Proceed with partial canon.', bibleTempPath: biblePath, ingestCompleted: false }));
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot, stateDir, client: new LlamaClient({ baseUrl: mock.baseUrl }) }); servers.push(server);
  mock.enqueueChat(2, { content: '# Author Intent\n\nProceed from the saved canon.', finish_reason: 'stop' });
  const response = await fetch(new URL('/api/stories?stream=1', server.url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ id: storyId, resume: true, ingestAction: 'skip' }),
  });
  expect(response.status).toBe(200);
  const stream = await response.text();
  expect(stream).toContain('event: progress\ndata: {"step":"entities","status":"skipped","message":"Skipped remaining ingestion; kept existing entities."}');
  expect(stream).toContain('event: ready');
  expect(fs.readFileSync(path.join(repoDir, 'entities', 'partial.md'), 'utf8')).toContain('Kept on skip.');
  expect(runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim()).toBe('unit_00');
  expect(fs.existsSync(path.join(draftDir, 'genesis_state.json'))).toBe(false);
  expect(fs.existsSync(biblePath)).toBe(false);
});

it('returns 502 on upstream LlamaError and 400 with formatted ZodError', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-err-test-')); dirs.push(root);
  const deadClient = new LlamaClient({ baseUrl: 'http://127.0.0.1:1' });
  const server = createHarnessServer({
    port: 0,
    hostname: '127.0.0.1',
    storiesRoot: path.join(root, 'stories'),
    stateDir: path.join(root, 'state'),
    client: deadClient,
  });
  servers.push(server);

  // 400 with formatted ZodError field path
  const badRes = await fetch(new URL('/api/stories', server.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'bad_zod', narrative_profile: { preferred_cycle: 'Z' } }),
  });
  expect(badRes.status).toBe(400);
  const badJson = await badRes.json() as { error: { code: string; message: string; details: unknown[] } };
  expect(badJson.error.code).toBe('VALIDATION_ERROR');
  expect(badJson.error.message).toContain('preferred_cycle');
  expect(Array.isArray(badJson.error.details)).toBe(true);

  // 502 on upstream LlamaError
  const llmRes = await fetch(new URL('/api/stories/demo/brainstorm', server.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'pitch a story' }),
  });
  expect(llmRes.status).toBe(502);
  const llmJson = await llmRes.json() as { error: { code: string; message: string; slot?: number } };
  expect(llmJson.error.code).toBe('UPSTREAM_LLM_ERROR');
  expect(llmJson.error.slot).toBe(1);
  expect(llmJson.error.message).toContain('[slot 1]');
});

it('emits SSE : keepalive comments during long ignition streams', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-sse-test-')); dirs.push(root);
  const slowServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch() {
      await Bun.sleep(120);
      return new Response('data: {"error":"slow fail"}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  try {
    const server = createHarnessServer({
      port: 0,
      hostname: '127.0.0.1',
      storiesRoot: path.join(root, 'stories'),
      stateDir: path.join(root, 'state'),
      client: new LlamaClient({ baseUrl: slowServer.url.origin }),
      sseKeepaliveMs: 25,
    });
    servers.push(server);

    const res = await fetch(new URL('/api/stories?stream=1', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ id: 'keepalive_story', premise: 'test keepalive' }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(': keepalive\n\n');
    expect(body).toContain('event: error');
    expect(body).toContain('"phase":"synthesizing_intent"');
    expect(body).toContain('slow fail');
  } finally {
    slowServer.stop(true);
  }
});
