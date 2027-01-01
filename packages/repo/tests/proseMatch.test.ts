import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { initStoryRepo } from '../src/init.ts';
import { rebuildTimeline } from '../src/indexers.ts';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('timeline prose matching', () => {
  it('requires explicit wikilinks for wikilink_only entities', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-prose-match-'));
    tempDirs.push(repoDir);
    initStoryRepo(repoDir);
    fs.writeFileSync(
      path.join(repoDir, 'entities', 'world.md'),
      '---\nkind: setting\nprose_match: wikilink_only\n---\n## Invariants\n',
    );
    fs.writeFileSync(path.join(repoDir, 'units', 'unit_01.md'), '---\nmeaning: Ordinary world prose.\n---\nThe world remains stable.\n');
    fs.writeFileSync(path.join(repoDir, 'units', 'unit_02.md'), '---\nmeaning: Explicit entity link.\n---\n[[entities/world.md]] is named directly.\n');

    const timeline = rebuildTimeline(repoDir).content;
    expect(timeline).toContain('- [unit_01] []');
    expect(timeline).toContain('- [unit_02] [world]');
  });
});
