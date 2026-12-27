import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { NarrativeProfileSchema, type NarrativeProfile } from '@story-harness/shared';
import { rebuildEntityIndex, rebuildTimeline } from './indexers.ts';
import { runGit, writeTextNormalized } from './utils.ts';

export interface InitStoryRepoOptions {
  profile?: Partial<NarrativeProfile>;
}

export interface InitStoryRepoResult {
  repoDir: string;
  createdDirs: string[];
  createdFiles: string[];
}

const DEFAULT_PROFILE: NarrativeProfile = {
  delivery_scope: 'scene',
  agency_lock: true,
  strict_engine_authority: false,
  preferred_cycle: 'B',
};

// Inside .git, so it is never committed, survives reset --hard, and dies with the repo.
const repoIdFile = (repoDir: string) => path.join(repoDir, '.git', 'storyharness-id');

export function readRepoId(repoDir: string): string | undefined {
  try { return fs.readFileSync(repoIdFile(repoDir), 'utf8').trim() || undefined; }
  catch { return undefined; }
}

/** The repo's immutable identity, minted on first use; undefined when there is no git repo. */
export function ensureRepoId(repoDir: string): string | undefined {
  if (!fs.existsSync(path.join(repoDir, '.git'))) return undefined;
  const existing = readRepoId(repoDir);
  if (existing) return existing;
  const id = randomUUID();
  writeTextNormalized(repoIdFile(repoDir), `${id}\n`);
  return id;
}

/**
 * Initializes a Story Archive repository on disk with standard directories,
 * starter manifests, empty indexes, and `git init` (no shell git-hooks).
 */
export function initStoryRepo(
  dir: string,
  options: InitStoryRepoOptions = {}
): InitStoryRepoResult {
  const repoDir = path.resolve(dir);
  const dirs = ['entities', 'units', 'staged', 'states', 'archives'];
  const createdDirs: string[] = [];

  fs.mkdirSync(repoDir, { recursive: true });
  for (const d of dirs) {
    const full = path.join(repoDir, d);
    fs.mkdirSync(full, { recursive: true });
    createdDirs.push(d);
  }

  const profile = NarrativeProfileSchema.parse({
    ...DEFAULT_PROFILE,
    ...(options.profile ?? {}),
  });

  const starterFiles: Record<string, string> = {
    'narrative_profile.yaml': YAML.stringify(profile),
    'reader_taste.md': '# Reader Taste\n\n',
    'author_intent.md': '# Author Intent\n\n',
    'macro_compass.md': '## Macro Compass\n(no active macro guidance)\n',
    'desk_showrunner.md': '# Desk: Showrunner\n\n',
    'desk_stage.md': '# Desk: Stage\n\n',
    'debts.yaml': 'debts: []\n',
  };

  const createdFiles: string[] = [];
  for (const [rel, content] of Object.entries(starterFiles)) {
    const target = path.join(repoDir, rel);
    if (!fs.existsSync(target)) {
      writeTextNormalized(target, content);
      createdFiles.push(rel);
    }
  }

  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    const gitRes = runGit(repoDir, ['init']);
    if (gitRes.exitCode !== 0) {
      throw new Error(`git init failed in ${repoDir}: ${gitRes.stderr || gitRes.stdout}`);
    }
  }

  ensureRepoId(repoDir);

  rebuildEntityIndex(repoDir);
  rebuildTimeline(repoDir);
  createdFiles.push('entities/INDEX.md', 'units/TIMELINE.md');

  return {
    repoDir,
    createdDirs,
    createdFiles,
  };
}
