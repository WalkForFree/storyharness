import fs from 'node:fs';
import path from 'node:path';
import { rebuildEntityIndex, rebuildTimeline, type RebuildTimelineOptions } from './indexers.ts';
import { lintRepo, type LintIssue, type LintRepoOptions } from './linter.ts';
import { parseUnitMarkdown } from './parsers.ts';
import { readTextNormalized, runGit, writeTextNormalized } from './utils.ts';

export interface CommitUnitOptions {
  message?: string;
  deskBudgets?: LintRepoOptions['deskBudgets'];
  stageEntities?: RebuildTimelineOptions['stageEntities'];
}

export type CommitUnitResult =
  | {
      ok: true;
      unitId: string;
      tag: string;
      commitHash: string;
      warnings: LintIssue[];
    }
  | {
      ok: false;
      unitId: string;
      errors: LintIssue[];
      warnings: LintIssue[];
    };

/**
 * Gates a unit commit through the full in-process linter:
 * lintRepo() -> rebuildEntityIndex() -> rebuildTimeline() -> git add -> git commit -> git tag <unit_id>.
 * Fails cleanly without committing or tagging if any lint errors exist.
 */
export function commitUnit(
  repoDir: string,
  unitId: string,
  options: CommitUnitOptions = {}
): CommitUnitResult {
  const lint = lintRepo(repoDir, { deskBudgets: options.deskBudgets });
  if (!lint.ok) {
    return {
      ok: false,
      unitId,
      errors: lint.errors,
      warnings: lint.warnings,
    };
  }

  // Ensure tag doesn't already exist before mutating git history
  const tagCheck = runGit(repoDir, ['rev-parse', '--verify', `refs/tags/${unitId}`]);
  if (tagCheck.exitCode === 0) {
    return {
      ok: false,
      unitId,
      errors: [
        {
          code: 'TAG_EXISTS',
          severity: 'error',
          message: `Git tag "${unitId}" already exists.`,
        },
      ],
      warnings: lint.warnings,
    };
  }

  rebuildEntityIndex(repoDir);
  rebuildTimeline(repoDir, { stageEntities: options.stageEntities });

  const addRes = runGit(repoDir, ['add', '-A']);
  if (addRes.exitCode !== 0) {
    return {
      ok: false,
      unitId,
      errors: [
        {
          code: 'GIT_ADD_FAILED',
          severity: 'error',
          message: `git add -A failed: ${addRes.stderr || addRes.stdout}`,
        },
      ],
      warnings: lint.warnings,
    };
  }

  const commitMsg = options.message ?? `commit unit: ${unitId}`;
  let commitRes = runGit(repoDir, ['commit', '-m', commitMsg]);
  if (
    commitRes.exitCode !== 0 &&
    (commitRes.stdout.includes('nothing to commit') || commitRes.stderr.includes('nothing to commit'))
  ) {
    commitRes = runGit(repoDir, ['commit', '--allow-empty', '-m', commitMsg]);
  }
  if (commitRes.exitCode !== 0) {
    return {
      ok: false,
      unitId,
      errors: [
        {
          code: 'GIT_COMMIT_FAILED',
          severity: 'error',
          message: `git commit failed: ${commitRes.stderr || commitRes.stdout}`,
        },
      ],
      warnings: lint.warnings,
    };
  }

  const tagRes = runGit(repoDir, ['tag', unitId]);
  if (tagRes.exitCode !== 0) {
    return {
      ok: false,
      unitId,
      errors: [
        {
          code: 'GIT_TAG_FAILED',
          severity: 'error',
          message: `git tag "${unitId}" failed: ${tagRes.stderr || tagRes.stdout}`,
        },
      ],
      warnings: lint.warnings,
    };
  }

  const hashRes = runGit(repoDir, ['rev-parse', 'HEAD']);
  return {
    ok: true,
    unitId,
    tag: unitId,
    commitHash: hashRes.stdout.trim(),
    warnings: lint.warnings,
  };
}

export interface RollbackResult {
  ok: boolean;
  tag: string;
  commitHash: string;
  deletedTags: string[];
}

/**
 * Rolls back the repository state to an exact committed unit tag via `git reset --hard <unitTag>`,
 * removes descendant tags created after that point, and deterministically rebuilds indexes.
 */
export function rollbackToUnit(repoDir: string, unitTag: string): RollbackResult {
  const verify = runGit(repoDir, ['rev-parse', '--verify', `refs/tags/${unitTag}`]);
  if (verify.exitCode !== 0) {
    throw new Error(`Cannot rollback: git tag "${unitTag}" does not exist.`);
  }

  // Delete tags that are not ancestors of unitTag so future commits after pivot can reuse tag names
  const allTagsRes = runGit(repoDir, ['tag', '--list']);
  const mergedTagsRes = runGit(repoDir, ['tag', '--merged', `refs/tags/${unitTag}`]);
  const ancestorTags = new Set(
    mergedTagsRes.stdout
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  );
  const deletedTags: string[] = [];
  for (const t of allTagsRes.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)) {
    if (!ancestorTags.has(t)) {
      const delRes = runGit(repoDir, ['tag', '-d', t]);
      if (delRes.exitCode === 0) deletedTags.push(t);
    }
  }

  const resetRes = runGit(repoDir, ['reset', '--hard', `refs/tags/${unitTag}`]);
  if (resetRes.exitCode !== 0) {
    throw new Error(
      `git reset --hard ${unitTag} failed: ${resetRes.stderr || resetRes.stdout}`
    );
  }

  rebuildEntityIndex(repoDir);
  rebuildTimeline(repoDir);

  const hashRes = runGit(repoDir, ['rev-parse', 'HEAD']);
  return {
    ok: true,
    tag: unitTag,
    commitHash: hashRes.stdout.trim(),
    deletedTags,
  };
}

export interface PromoteStagedOptions {
  overwrite?: boolean;
  skipIndexRebuild?: boolean;
}

export interface PromoteStagedResult {
  unitId: string;
  from: string;
  to: string;
}

/**
 * Promotes a validated staged unit from staged/<filename> to units/<filename>,
 * normalizing line endings and rebuilding units/TIMELINE.md.
 */
export function promoteStaged(
  repoDir: string,
  unitFilename: string,
  options: PromoteStagedOptions = {}
): PromoteStagedResult {
  const filename = unitFilename.endsWith('.md') ? unitFilename : `${unitFilename}.md`;
  const stagedPath = path.join(repoDir, 'staged', filename);
  const unitPath = path.join(repoDir, 'units', filename);

  if (!fs.existsSync(stagedPath)) {
    throw new Error(`Staged unit "staged/${filename}" does not exist.`);
  }
  if (fs.existsSync(unitPath) && !options.overwrite) {
    throw new Error(`Target unit "units/${filename}" already exists.`);
  }

  const raw = readTextNormalized(stagedPath);
  const parsed = parseUnitMarkdown(filename, raw);

  writeTextNormalized(unitPath, raw);
  fs.unlinkSync(stagedPath);

  if (!options.skipIndexRebuild) {
    rebuildTimeline(repoDir);
  }

  return {
    unitId: parsed.unitId,
    from: `staged/${filename}`,
    to: `units/${filename}`,
  };
}
