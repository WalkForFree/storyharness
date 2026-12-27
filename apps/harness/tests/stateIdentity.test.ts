import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, readRepoId, writeTextNormalized } from '@story-harness/repo';
import { createHarnessServer } from '../src/server.ts';
import { Slot0Writer } from '../src/slot0Writer.ts';
import { Slot1Session } from '../src/slot1Session.ts';
import { reconcileStoryState } from '../src/storyManager.ts';
import { startMockCycleServer } from './mockCycleServer.ts';

let root: string;
let stories: string;
let state: string;
let repo: string;
const STALE = 'STALE HISTORY FROM ANOTHER REPO';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-identity-'));
  stories = path.join(root, 'stories');
  state = path.join(root, 'state');
  repo = path.join(stories, 'story');
  fs.mkdirSync(state, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** State as left behind by some other repo with the same slug. */
function seed(repoId?: string): void {
  const stamp = repoId ? { repoId } : {};
  const messages = [{ role: 'system', content: STALE }, { role: 'user', content: STALE }, { role: 'assistant', content: STALE }];
  writeTextNormalized(path.join(state, 'story.json'), JSON.stringify({ ...stamp, slot1Messages: messages, checkpoints: { unit_00: { messages } } }));
  writeTextNormalized(path.join(state, 'story.slot0.json'), JSON.stringify({ ...stamp, setId: 'old', signature: 'x', messages, deskSnapshot: [] }));
  writeTextNormalized(path.join(state, 'story', 'logs', 'traces.jsonl'), '{}\n');
}
const has = (name: string) => fs.existsSync(path.join(state, name));
const read = (name: string) => fs.readFileSync(path.join(state, name), 'utf8');

describe('repo identity', () => {
  test('is minted once and differs between repos at the same path', () => {
    initStoryRepo(repo);
    const first = readRepoId(repo);
    initStoryRepo(repo);
    expect(readRepoId(repo)).toBe(first!);
    fs.rmSync(repo, { recursive: true, force: true });
    initStoryRepo(repo);
    expect(readRepoId(repo)).not.toBe(first);
  });

  test('wipes orphaned state', () => {
    seed('gone');
    reconcileStoryState(state, 'story', repo);
    expect([has('story.json'), has('story.slot0.json'), has('story')]).toEqual([false, false, false]);
  });

  test.each([['mismatched', 'other'], ['unstamped', undefined]])('wipes %s state', (_, stamp) => {
    initStoryRepo(repo);
    seed(stamp);
    reconcileStoryState(state, 'story', repo);
    expect([has('story.slot0.json'), has('story')]).toEqual([false, false]);
    expect(JSON.parse(read('story.json'))).toEqual({ repoId: readRepoId(repo) });
  });

  test('keeps matching state', () => {
    initStoryRepo(repo);
    seed(readRepoId(repo));
    reconcileStoryState(state, 'story', repo);
    expect(read('story.json')).toContain(STALE);
    expect(has('story/logs/traces.jsonl')).toBe(true);
  });

  test('Slot 1 and Slot 0 never resume another repo, and a retired session cannot write back', () => {
    initStoryRepo(repo);
    seed('other');
    const client = new LlamaClient({ baseUrl: 'http://127.0.0.1:1' });
    const scheduler = new SlotScheduler();
    const slot0 = new Slot0Writer({ client, scheduler, stateDir: state, repoDir: repo });
    expect(slot0.getStandingSet('story')!.messages).toEqual([]);
    const slot1 = new Slot1Session({ client, scheduler, slot2Service: {} as never, repoDir: repo, stateDir: state });
    expect(JSON.stringify(slot1.getMessages())).not.toContain(STALE);
    expect(JSON.parse(read('story.json')).repoId).toBe(readRepoId(repo));

    fs.rmSync(repo, { recursive: true, force: true });
    initStoryRepo(repo);
    reconcileStoryState(state, 'story', repo);
    slot1.appendSteering('late note');
    expect(read('story.json')).not.toContain('late note');
  });
});

describe('POST /api/stories with a taken id', () => {
  async function withServer(run: (post: (body: object) => Promise<Response>) => Promise<void>): Promise<void> {
    const mock = startMockCycleServer();
    const server = createHarnessServer({ port: 0, storiesRoot: stories, stateDir: state, baseUrl: mock.baseUrl });
    try {
      await run((body) => fetch(new URL('/api/stories', server.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    } finally {
      server.stop(true);
      mock.stop();
    }
  }

  test('returns 409 and changes nothing, even for an unfinished draft', async () => {
    initStoryRepo(repo);
    seed(readRepoId(repo));
    writeTextNormalized(path.join(state, 'story.json'), JSON.stringify({ repoId: readRepoId(repo), ignition: {} }));
    const before = readRepoId(repo);
    await withServer(async (post) => {
      const res = await post({ id: 'story', premise: 'A new tale.' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: 'STORY_EXISTS', details: { storyId: 'story', status: 'incomplete', options: ['rename', 'replace'] } } });
    });
    expect(readRepoId(repo)).toBe(before!);
    expect(has('story.slot0.json')).toBe(true);
  });

  test('does not delete anything for a replacement that could not start', async () => {
    initStoryRepo(repo);
    const before = readRepoId(repo);
    await withServer(async (post) => {
      expect((await post({ id: 'story', onConflict: 'replace' })).status).toBe(400);
      expect((await post({ id: 'story', premise: 'x', onConflict: 'replace', seedArchive: { sourceName: 'story_bible', type: 'md', sourcePathOrUrl: path.join(root, 'missing.md') } })).status).toBe(400);
      expect((await post({ id: 'story', premise: 'x', onConflict: 'overwrite' })).status).toBe(400);
    });
    expect(readRepoId(repo)).toBe(before!);
  });

  test("onConflict: 'replace' builds a new repo with none of the old state", async () => {
    initStoryRepo(repo);
    seed(readRepoId(repo));
    const before = readRepoId(repo);
    writeTextNormalized(path.join(repo, 'units', 'unit_07.md'), 'old');
    await withServer(async (post) => {
      expect((await post({ id: 'story', premise: 'A new tale.', onConflict: 'replace' })).status).toBe(201);
    });
    expect(readRepoId(repo)).not.toBe(before);
    expect(fs.existsSync(path.join(repo, 'units', 'unit_07.md'))).toBe(false);
    expect(read('story.json')).not.toContain(STALE);
    expect(JSON.parse(read('story.json')).repoId).toBe(readRepoId(repo));
  });
});
