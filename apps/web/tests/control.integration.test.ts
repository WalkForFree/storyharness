import { afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '../../../packages/llm/src/index';
import { expandDesk, initStoryRepo, rebuildEntityIndex, rebuildTimeline, runGit, writeTextNormalized } from '../../../packages/repo/src/index';
import { createHarnessServer } from '../../harness/src/server';
import { loadModelProfile } from '../../harness/src/profile';
import { deriveContextBudgets } from '../../../packages/shared/src/index';
import { startMockCycleServer, type MockCycleServer } from '../../harness/tests/mockCycleServer';

let mock: MockCycleServer | undefined;
let server: ReturnType<typeof createHarnessServer> | undefined;
let tempRoot: string | undefined;
afterEach(() => { server?.stop(true); server = undefined; mock?.stop(); mock = undefined; if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true }); tempRoot = undefined; });

it('serves control-room state and completes defer, pin, taste, profile, and entity flows against the harness', async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'story-control-room-'));
  mock = startMockCycleServer();
  const storiesRoot = path.join(tempRoot, 'stories'); const repoDir = path.join(storiesRoot, 'control');
  initStoryRepo(repoDir, { profile: { preferred_cycle: 'A' } });
  writeTextNormalized(path.join(repoDir, 'entities', 'elena.md'), `---\nkind: person\nstatus: active\naliases: [The Courier]\n---\n## Invariants\n- Never abandons a promise.\n\n## Epoch: main\n### Showrunner\n- Elena carries the sealed letter.\n### Stage\n- Rain beads on her coat.\n`);
  writeTextNormalized(path.join(repoDir, 'desk_showrunner.md'), '- [[entities/elena.md#main/Showrunner]]\n');
  writeTextNormalized(path.join(repoDir, 'desk_stage.md'), '- [[entities/elena.md#main/Stage]]\n');
  writeTextNormalized(path.join(repoDir, 'debts.yaml'), `debts:\n  - debt_id: letter_origin\n    type: UNEXPLAINED_DEBT\n    summary: Who sent the sealed letter?\n    entities: [elena]\n    status: OPEN\n    created_unit: unit_01\n    candidate_explanations: [A dock clerk, An old friend]\n`);
  writeTextNormalized(path.join(repoDir, 'units', 'unit_01.md'), `---\nstrand: harbor\ntime_label: Rainy night\nmeaning: Elena finds a sealed letter.\n---\nElena found the letter.\n`);
  rebuildEntityIndex(repoDir); rebuildTimeline(repoDir);
  fs.appendFileSync(path.join(repoDir, '.git', 'config'), '\n[user]\n\tname = Control Test\n\temail = control@example.test\n', 'utf8');
  runGit(repoDir, ['add', '-A']); runGit(repoDir, ['commit', '-m', 'control room fixture']); runGit(repoDir, ['tag', 'unit_00']);
  writeTextNormalized(path.join(repoDir, 'staged', 'unit_02.md'), `---\nstrand: harbor\nrelation: after unit_01\nmeaning: Elena hides the letter.\n---\nElena keeps the letter beneath her coat.\n`);
  server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot, stateDir: path.join(tempRoot, 'state'), client: new LlamaClient({ baseUrl: mock.baseUrl }), scheduler: new SlotScheduler({ maxConcurrentActive: 2 }) });
  const base = `http://127.0.0.1:${server.port}/api/stories/control`;
  const request = (route: string, init?: RequestInit) => fetch(`${base}${route}`, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });

  let response = await request('/state'); let state = await response.json() as { deskStats: { showrunnerTokens: number; stageTokens: number; showrunnerMax: number; stageMax: number }; timeline: string; debts: Array<{ debt_id: string; status: string }>; entitiesIndex: string; staged: Array<{ unitId: string; body: string }> };
  // The mock has no /props, so the profile's fallback context over three slots applies.
  const profile = loadModelProfile(path.resolve(import.meta.dir, '../../../profiles/gemma4_26b.yaml'));
  const { deskShowrunnerTokens, deskStageTokens } = deriveContextBudgets(profile, profile.safety.fallback_n_ctx, 3);
  expect(state.deskStats).toEqual({ showrunnerTokens: expandDesk(repoDir, 'desk_showrunner.md').totalTokens, showrunnerMax: deskShowrunnerTokens, stageTokens: expandDesk(repoDir, 'desk_stage.md').totalTokens, stageMax: deskStageTokens });
  expect(state.timeline).toContain('## Strand: harbor'); expect(state.entitiesIndex).toContain('elena (person | active)');
  const entityResponse = await request('/entities/elena'); expect(await entityResponse.text()).toContain('## Invariants');

  response = await request('/debts/letter_origin/pin', { method: 'POST' }); expect(response.status).toBe(200);
  response = await request('/state'); state = await response.json() as typeof state; expect((await fs.promises.readFile(path.join(repoDir, 'desk_showrunner.md'), 'utf8'))).toContain('debts.yaml#letter_origin');
  mock.enqueueChat(1, { content: '## Macro Compass\nLet the sender remain uncertain until the next harbor visit.' });
  response = await request('/steering/defer', { method: 'POST', body: JSON.stringify({ debtId: 'letter_origin', summary: 'Who sent the sealed letter?', earliestUnit: 4, rule: 'Wait for the harbor visit.' }) }); expect(response.status).toBe(200);
  response = await request('/state'); state = await response.json() as typeof state; expect(state.debts.find((debt) => debt.debt_id === 'letter_origin')?.status).toBe('DEFERRED');

  mock.enqueueCompletion({ tokens: ['Elena keeps the letter beneath her coat, listening for footsteps.'] });
  mock.enqueueChat(2, { content: JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: [], hooks_kept: [] }) });
  response = await request('/steering/taste', { method: 'POST', body: JSON.stringify({ instruction: 'Keep the prose restrained.' }) }); expect(response.status).toBe(200);
  response = await request('/state'); state = await response.json() as typeof state;
  expect(state.staged[0]?.body).toContain('listening for footsteps');
  expect(await (await request('/profile', { method: 'PATCH', body: JSON.stringify({ agency_lock: false, delivery_scope: 'chapter' }) })).status).toBe(200);
  response = await request('/state'); const profileState = await response.json() as { narrative_profile: { agency_lock: boolean; delivery_scope: string } };
  expect(profileState.narrative_profile).toMatchObject({ agency_lock: false, delivery_scope: 'chapter' });
});
