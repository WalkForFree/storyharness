import fs from 'node:fs';
import path from 'node:path';
import { ensureRepoId, readTextNormalized, writeTextNormalized } from '@story-harness/repo';

/** Resume inputs written before the repo exists; on their own they carry no session state. */
const GENESIS_DRAFT_FILES = new Set(['genesis_state.json', 'genesis_bible.md']);

/** Removes everything kept outside the repo for a story: runtime state, Slot 0 tape, logs and drafts. */
export function wipeStoryState(stateDir: string, id: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid story id.');
  for (const name of [`${id}.json`, `${id}.slot0.json`, id]) fs.rmSync(path.join(stateDir, name), { recursive: true, force: true });
}

/**
 * Call before reading a story's state. Wipes state that has no repo, or that is not stamped with this
 * repo's identity, and leaves <id>.json stamped whenever a repo exists.
 */
export function reconcileStoryState(stateDir: string, id: string, repoDir: string): void {
  const repoId = ensureRepoId(repoDir);
  if (!repoId) return wipeStoryState(stateDir, id);
  const main = path.join(stateDir, `${id}.json`);
  const stamped = [main, path.join(stateDir, `${id}.slot0.json`)].filter((file) => fs.existsSync(file));
  const matches = (file: string) => {
    try { return (JSON.parse(readTextNormalized(file)) as { repoId?: unknown }).repoId === repoId; }
    catch { return false; }
  };
  const dir = path.join(stateDir, id);
  const unowned = stamped.length === 0 && fs.existsSync(dir) && fs.readdirSync(dir).some((name) => !GENESIS_DRAFT_FILES.has(name));
  if (unowned || !stamped.every(matches)) wipeStoryState(stateDir, id);
  if (!fs.existsSync(main)) {
    fs.mkdirSync(stateDir, { recursive: true });
    writeTextNormalized(main, JSON.stringify({ repoId }, null, 2) + '\n');
  }
}

/** Filesystem boundary for per-story Markdown repositories. Runtime state stays outside this root. */
export class StoryManager {
  readonly storiesRoot: string;
  constructor(root = process.env.STORIES_ROOT ?? './stories') {
    this.storiesRoot = path.resolve(root);
    fs.mkdirSync(this.storiesRoot, { recursive: true });
  }
  storyDir(id: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid story id.');
    return path.join(this.storiesRoot, id);
  }
  list(): Array<{ id: string }> {
    return fs.readdirSync(this.storiesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(this.storiesRoot, entry.name, '.git')))
      .map((entry) => ({ id: entry.name }));
  }
  exists(id: string): boolean { return fs.existsSync(path.join(this.storyDir(id), '.git')); }
}
