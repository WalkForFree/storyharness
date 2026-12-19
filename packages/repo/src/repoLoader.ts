import fs from 'node:fs';
import path from 'node:path';
import type { DebtEntry } from '@story-harness/shared';
import {
  parseDebtsYaml,
  parseEntityMarkdown,
  parseUnitMarkdown,
  type ParsedEntity,
  type ParsedUnit,
} from './parsers.ts';
import { listMarkdownFiles, readTextNormalized } from './utils.ts';

export interface LoadedEntitiesResult {
  entities: Map<string, ParsedEntity>;
  errors: string[];
}

/**
 * Loads and parses all top-level *.md files in entities/ (excluding INDEX.md).
 */
export function loadEntities(repoDir: string): LoadedEntitiesResult {
  const entitiesDir = path.join(repoDir, 'entities');
  const files = listMarkdownFiles(entitiesDir, new Set(['INDEX.md']));
  const entities = new Map<string, ParsedEntity>();
  const errors: string[] = [];

  for (const file of files) {
    const slug = file.replace(/\.md$/i, '');
    const fullPath = path.join(entitiesDir, file);
    try {
      const raw = readTextNormalized(fullPath);
      const parsed = parseEntityMarkdown(slug, raw);
      entities.set(slug, parsed);
      for (const pe of parsed.parseErrors) {
        errors.push(pe);
      }
    } catch (err) {
      errors.push((err as Error).message);
    }
  }

  return { entities, errors };
}

export type ResolvedEntityResult =
  | { ok: true; entity: ParsedEntity; chain: string[] }
  | { ok: false; reason: 'not_found' | 'cycle' | 'missing_target'; chain: string[] };

/**
 * Resolves an entity slug through any merged_into redirect stubs.
 */
export function resolveEntityChain(
  entities: Map<string, ParsedEntity>,
  startSlug: string
): ResolvedEntityResult {
  const chain: string[] = [];
  const visited = new Set<string>();
  let currentSlug = startSlug;

  while (true) {
    if (visited.has(currentSlug)) {
      chain.push(currentSlug);
      return { ok: false, reason: 'cycle', chain };
    }
    visited.add(currentSlug);
    chain.push(currentSlug);

    const entity = entities.get(currentSlug);
    if (!entity) {
      return {
        ok: false,
        reason: chain.length === 1 ? 'not_found' : 'missing_target',
        chain,
      };
    }

    if (!entity.isRedirect) {
      return { ok: true, entity, chain };
    }

    if (!entity.mergedIntoSlug) {
      return { ok: false, reason: 'missing_target', chain };
    }

    currentSlug = entity.mergedIntoSlug;
  }
}

export interface LoadedUnitsResult {
  units: ParsedUnit[];
  errors: string[];
}

/**
 * Loads and parses all *.md files in units/ (excluding TIMELINE.md) in reading order.
 */
export function loadUnits(repoDir: string, subdir: 'units' | 'staged' = 'units'): LoadedUnitsResult {
  const targetDir = path.join(repoDir, subdir);
  const exclude = subdir === 'units' ? new Set(['TIMELINE.md']) : new Set<string>();
  const files = listMarkdownFiles(targetDir, exclude);
  const units: ParsedUnit[] = [];
  const errors: string[] = [];

  for (const file of files) {
    const fullPath = path.join(targetDir, file);
    try {
      const raw = readTextNormalized(fullPath);
      units.push(parseUnitMarkdown(file, raw));
    } catch (err) {
      errors.push((err as Error).message);
    }
  }

  return { units, errors };
}

export interface LoadedDebtsResult {
  debts: DebtEntry[];
  debtMap: Map<string, DebtEntry>;
  error?: string;
}

/**
 * Loads and parses debts.yaml into a list and ID map.
 */
export function loadDebts(repoDir: string): LoadedDebtsResult {
  const debtsPath = path.join(repoDir, 'debts.yaml');
  if (!fs.existsSync(debtsPath)) {
    return { debts: [], debtMap: new Map() };
  }
  try {
    const raw = readTextNormalized(debtsPath);
    const debts = parseDebtsYaml(raw);
    const debtMap = new Map<string, DebtEntry>();
    for (const d of debts) {
      if (debtMap.has(d.debt_id)) {
        return {
          debts,
          debtMap,
          error: `Duplicate debt_id "${d.debt_id}" in debts.yaml`,
        };
      }
      debtMap.set(d.debt_id, d);
    }
    return { debts, debtMap };
  } catch (err) {
    return { debts: [], debtMap: new Map(), error: `debts.yaml: ${(err as Error).message}` };
  }
}
