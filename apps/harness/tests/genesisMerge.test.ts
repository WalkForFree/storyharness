import { afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStoryRepo, lintRepo, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { deriveBudgetsFromProps, ModelProfileSchema } from '@story-harness/shared';
import YAML from 'yaml';
import { mergeEntities, renderDesks, type SeededEntity } from '../src/genesisSeeding.ts';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-test-'));
  dirs.push(dir);
  initStoryRepo(dir);
  return dir;
}

const entity = (over: Partial<SeededEntity> = {}): SeededEntity => ({
  slug: 'syllara', kind: 'character', status: 'active', invariants: ['- Role: Scout'], showrunner: [], stage: [], ...over,
});
const read = (dir: string) => readTextNormalized(path.join(dir, 'entities', 'syllara.md'));

it('drops rules, ignores bold when deduplicating, and keeps later source and status', () => {
  const dir = repo();
  const mergeable = new Set<string>();
  mergeEntities(dir, [entity()], mergeable);
  mergeEntities(dir, [entity({
    status: 'inactive', source: '[[archives/b/a.md]]', invariants: ['- **Role:** Scout', '- __Role:__ Scout', '***', '- - -', '___'],
  })], mergeable);
  const text = read(dir);
  expect(text).toContain('status: inactive');
  expect(text).toContain('source: "[[archives/b/a.md]]"');
  expect(text.match(/Scout/g)).toHaveLength(1);
  expect(text).not.toMatch(/\*\*\*|___|- - -/);
  // A later default status and source never replace stated ones.
  mergeEntities(dir, [entity({ source: '[[archives/b/z.md]]' })], mergeable);
  expect(read(dir)).toBe(text);
});

it('writes the opening epoch a source names', () => {
  const dir = repo();
  mergeEntities(dir, [entity({ epoch: 'first_watch', stage: ['- On the wall.'] })], new Set());
  expect(read(dir)).toContain('## Epoch: first_watch');
  expect(renderDesks(dir, { lod0: ['syllara'], lod1: [] }).stage).toContain('#first_watch/Stage');
});

it('keeps index-only entities off the showrunner desk', () => {
  const dir = repo();
  mergeEntities(dir, [entity()], new Set());
  expect(renderDesks(dir, { lod0: [], lod1: [] }).showrunner).not.toContain('syllara');
  expect(renderDesks(dir, { lod0: [], lod1: ['syllara'] }).showrunner).toContain('[[entities/syllara.md#Invariants]]');
});

it('the shipped profile caps a four-slot server at three budget slots, and lint uses those limits', () => {
  const file = path.resolve(import.meta.dir, '../../../profiles/gemma4_26b.yaml');
  const profile = ModelProfileSchema.parse(YAML.parse(fs.readFileSync(file, 'utf8')));
  const budgets = deriveBudgetsFromProps(profile, { nCtx: 24576, totalSlots: 4, source: 'props' });
  expect([budgets.slotCtx, budgets.deskShowrunnerTokens, budgets.deskStageTokens]).toEqual([8192, 1228, 409]);

  const dir = repo();
  writeTextNormalized(path.join(dir, 'desk_stage.md'), `- ${'harbor '.repeat(500)}\n`);
  const codes = (limit?: number) => lintRepo(dir, limit ? { deskBudgets: { 'desk_stage.md': limit } } : {}).warnings.map((w) => w.code);
  expect(codes()).not.toContain('DESK_BUDGET_EXCEEDED');
  expect(codes(budgets.deskStageTokens)).toContain('DESK_BUDGET_EXCEEDED');
});
