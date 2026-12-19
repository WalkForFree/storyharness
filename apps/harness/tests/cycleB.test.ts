import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, runGit, readTextNormalized } from '@story-harness/repo';
import { createHarnessServer } from '../src/index.ts';
import { startMockCycleServer, type MockCycleServer } from './mockCycleServer.ts';

let mock: MockCycleServer | undefined;
const dirs: string[] = [];
function temp(): string { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-cycle-b-')); dirs.push(dir); return dir; }
afterEach(() => { mock?.stop(); mock = undefined; while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

test('Cycle B HTTP turn streams tokens, commits through Slot 2, emits signals, and steering persists', async () => {
  mock = startMockCycleServer();
  const root = temp(); const storiesRoot = path.join(root, 'stories'); const repoDir = path.join(storiesRoot, 'demo');
  initStoryRepo(repoDir, { profile: { delivery_scope: 'scene', agency_lock: true, strict_engine_authority: false, preferred_cycle: 'B' } });
  fs.writeFileSync(path.join(repoDir, 'turn_events.json'), JSON.stringify({ plot_significance: 'minor', events: [
    { type: 'unauthorized_item_change', details: { item: 'key' } },
    { type: 'authorized_signal', details: { engine_authorized: true } },
  ] }, null, 2));
  fs.appendFileSync(path.join(repoDir, '.git', 'config'), '\n[user]\n\tname = Test Author\n\temail = test@example.com\n', 'utf8');
  runGit(repoDir, ['add', '-A']); runGit(repoDir, ['commit', '-m', 'genesis']); runGit(repoDir, ['tag', 'unit_00']);
  const server = createHarnessServer({ port: 0, storiesRoot, stateDir: path.join(root, 'state'), client: new LlamaClient({ baseUrl: mock.baseUrl }), scheduler: new SlotScheduler({ maxConcurrentActive: 2 }) });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const created = await fetch(`${base}/api/stories`); expect(created.status).toBe(200);
    const genesis = await fetch(`${base}/api/stories`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'new-story', premise: 'A courier returns to the harbor.' }) });
    expect(genesis.status).toBe(201);
    const cycleAGenesis = await fetch(`${base}/api/stories`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'switch-story', premise: 'A courier follows a signal.', narrative_profile: { preferred_cycle: 'A' } }) });
    expect(cycleAGenesis.status).toBe(201);
    mock.enqueueChat(1, { content: JSON.stringify({ ordering: 'linear', beats: [{ beat_id: 'b1', summary: 'Follow the signal.' }], canon_locks: [] }) });
    mock.enqueueChat(2, { content: JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: ['b1'], hooks_kept: [] }) });
    const cycleATurn = await fetch(`${base}/api/stories/switch-story/turn`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ external_input: 'The courier follows the signal.' }) });
    expect((await cycleATurn.text())).toContain('unit_01');
    const switchProfile = await fetch(`${base}/api/stories/switch-story/profile`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ preferred_cycle: 'B' }) });
    expect(switchProfile.status).toBe(200);
    const cycleBTurn = await fetch(`${base}/api/stories/switch-story/turn`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ external_input: 'The signal changes direction.' }) });
    expect((await cycleBTurn.text())).toContain('unit_02');
    const patch = await fetch(`${base}/api/stories/demo/profile`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ preferred_cycle: 'B' }) });
    expect(patch.status).toBe(200);
    mock.enqueueChat(2, { content: '{"valid":true,"reason":""}' });
    mock.enqueueChat(1, { content: '## Macro Compass\nThe ferry signal becomes a major pressure.' });
    const turn = await fetch(`${base}/api/stories/demo/turn`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ external_input: 'Elena asks about the ferry.', world_constraints: { ferry: 'still at the dock' }, narrative_profile: { strict_engine_authority: true }, metadata: { plot_significance: 'major' } }) });
    const stream = await turn.text();
    expect(turn.headers.get('content-type')).toContain('text/event-stream');
    expect(stream).toContain('event: token'); expect(stream).toContain('event: unit_ready'); expect(stream).toContain('event: signals');
    expect(fs.existsSync(path.join(repoDir, 'units', 'unit_01.md'))).toBe(true);
    const events = JSON.parse(readTextNormalized(path.join(repoDir, 'turn_events.json'))) as { events: Array<{ type: string }> };
    expect(events.events.map((event) => event.type)).toEqual(['authorized_signal']);
    const runtimeStatePath = path.join(root, 'state', 'demo.json');
    expect(fs.existsSync(runtimeStatePath)).toBe(true);
    expect(JSON.parse(readTextNormalized(runtimeStatePath)).cycleB).toBeDefined();
    expect(fs.existsSync(path.join(root, 'state', 'demo.runtime.json'))).toBe(false);

    fs.writeFileSync(path.join(repoDir, 'staged', 'unit_02.md'), '---\nstrand: main\nrelation: after unit_01\nmeaning: Continue the ferry exchange.\n---\nThe ferry waits in silence.\n');
    mock.enqueueCompletion({ tokens: ['The ferry waits, rain ticking on the canopy.'] });
    mock.enqueueChat(2, { content: JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: [], hooks_kept: [] }) });
    const taste = await fetch(`${base}/api/stories/demo/steering/taste`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instruction: 'Keep dialogue spare.' }) });
    expect(taste.status).toBe(200); expect(readTextNormalized(path.join(repoDir, 'reader_taste.md'))).toContain('Keep dialogue spare.');
    expect(readTextNormalized(path.join(repoDir, 'staged', 'unit_02.md'))).toContain('rain ticking');
    fs.writeFileSync(path.join(repoDir, 'staged', 'unit_02.md'), '---\nstrand: main\nrelation: after unit_01\nmeaning: Explain the ferry signal.\n---\nExplain the ferry signal to Elena at once.\n');
    mock.enqueueChat(1, { content: '## Macro Compass\nLet the signal wait for the harbor visit.' });
    mock.enqueueCompletion({ tokens: ['The signal can wait until the harbor visit.'] });
    mock.enqueueChat(2, { content: JSON.stringify({ verdict: 'CLEAN', patches: [], completed_beats: [], hooks_kept: [] }) });
    const defer = await fetch(`${base}/api/stories/demo/steering/defer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ summary: 'Explain the ferry signal', earliestUnit: 4, rule: 'Wait until the harbor visit.' }) });
    expect(defer.status).toBe(200); expect(readTextNormalized(path.join(repoDir, 'debts.yaml'))).toContain('DEFERRED');
    expect(readTextNormalized(path.join(repoDir, 'staged', 'unit_02.md'))).toContain('harbor visit');
    const pivot = await fetch(`${base}/api/stories/demo/steering/pivot`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetUnitTag: 'unit_01', pivotInstruction: 'The ferry refuses to leave.' }) });
    expect(pivot.status).toBe(200); expect(fs.existsSync(path.join(repoDir, 'units', 'unit_02.md'))).toBe(true);
    const state = await (await fetch(`${base}/api/stories/demo/state`)).json() as { macroCompass: string; units: unknown[] };
    expect(state.units.length).toBeGreaterThanOrEqual(1);
  } finally { server.stop(true); }
}, 30000);
