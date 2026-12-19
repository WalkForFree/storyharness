import YAML from 'yaml';
import {
  DebtEntrySchema,
  DebtsFileSchema,
  EntityFrontmatterSchema,
  UnitFrontmatterSchema,
  type DebtEntry,
  type EntityFrontmatter,
  type UnitFrontmatter,
} from '@story-harness/shared';
import { extractAllWikilinks, extractEntitySlugFromRef, normalizeNewlines } from './utils.ts';

export interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  frontmatterRaw: string;
  data: unknown;
  body: string;
  bodyStartLine: number;
}

/**
 * Splits and parses YAML frontmatter delimited by --- lines.
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const text = normalizeNewlines(raw);
  if (!text.startsWith('---\n') && text !== '---') {
    return {
      hasFrontmatter: false,
      frontmatterRaw: '',
      data: undefined,
      body: text,
      bodyStartLine: 1,
    };
  }

  const lines = text.split('\n');
  let closingIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') {
      closingIdx = i;
      break;
    }
  }

  if (closingIdx === -1) {
    throw new Error('Unclosed YAML frontmatter delimiter "---"');
  }

  const frontmatterRaw = lines.slice(1, closingIdx).join('\n');
  const data = frontmatterRaw.trim().length === 0 ? {} : YAML.parse(frontmatterRaw);
  const body = lines.slice(closingIdx + 1).join('\n');
  return {
    hasFrontmatter: true,
    frontmatterRaw,
    data,
    body,
    bodyStartLine: closingIdx + 2,
  };
}

export interface InvariantLine {
  text: string;
  since?: string;
  isRetcon: boolean;
  debtIds: string[];
  line: number;
}

export interface ParsedEpoch {
  id: string;
  after: string[];
  before: string[];
  parallelWith: string[];
  divergedFrom: string[];
  sections: Record<string, string>;
  line: number;
}

export interface ParsedEntity {
  slug: string;
  frontmatter: EntityFrontmatter;
  isRedirect: boolean;
  mergedIntoSlug?: string;
  invariantsRaw: string;
  invariantLines: InvariantLine[];
  epochs: ParsedEpoch[];
  epochMap: Map<string, ParsedEpoch>;
  hasHistorySection: boolean;
  parseErrors: string[];
  body: string;
  raw: string;
}

const EPOCH_HEADING_RE = /^##\s+Epoch:\s*([a-zA-Z0-9_]+)(?:\s*\(([^)]*)\))?\s*$/;
const EDGE_CLAUSE_RE = /^(after|before|parallel_with|diverged_from)\s*(?::|\s)\s*([a-zA-Z0-9_]+)$/i;

/**
 * Parses an entity markdown file (entities/<slug>.md) into structured frontmatter,
 * ## Invariants, and ## Epoch DAG sections with ### Showrunner / ### Stage subsections.
 */
export function parseEntityMarkdown(slug: string, rawInput: string): ParsedEntity {
  const raw = normalizeNewlines(rawInput);
  const parseErrors: string[] = [];

  let fmResult: ParsedFrontmatter;
  try {
    fmResult = parseFrontmatter(raw);
  } catch (err) {
    throw new Error(`Entity "${slug}": ${(err as Error).message}`);
  }

  if (!fmResult.hasFrontmatter) {
    throw new Error(`Entity "${slug}": missing YAML frontmatter`);
  }

  const rawData =
    fmResult.data && typeof fmResult.data === 'object' && !Array.isArray(fmResult.data)
      ? { ...(fmResult.data as Record<string, unknown>) }
      : fmResult.data ?? {};

  if (rawData && typeof rawData === 'object' && !Array.isArray(rawData)) {
    const obj = rawData as Record<string, unknown>;
    // Support unquoted YAML `merged_into: [[elena]]` which YAML parses as [["elena"]]
    if (
      Array.isArray(obj.merged_into) &&
      obj.merged_into.length === 1 &&
      Array.isArray(obj.merged_into[0]) &&
      obj.merged_into[0].length === 1 &&
      typeof obj.merged_into[0][0] === 'string'
    ) {
      obj.merged_into = `[[${obj.merged_into[0][0]}]]`;
    }
    if (Array.isArray(obj.links)) {
      obj.links = obj.links.map((item) =>
        Array.isArray(item) && item.length === 1 && typeof item[0] === 'string'
          ? `[[${item[0]}]]`
          : item
      );
    }
  }

  const frontmatter = EntityFrontmatterSchema.parse(rawData);
  const isRedirect = Boolean(frontmatter.merged_into);
  const mergedIntoSlug = frontmatter.merged_into
    ? extractEntitySlugFromRef(frontmatter.merged_into) ?? undefined
    : undefined;

  if (frontmatter.merged_into && !mergedIntoSlug) {
    parseErrors.push(`Invalid merged_into target "${frontmatter.merged_into}" in entity "${slug}"`);
  }

  const lines = fmResult.body.split('\n');
  let mode: 'none' | 'invariants' | 'epoch' | 'other' = 'none';
  const invariantBuffer: string[] = [];
  const invariantLines: InvariantLine[] = [];
  const epochs: ParsedEpoch[] = [];
  const epochMap = new Map<string, ParsedEpoch>();
  let currentEpoch: ParsedEpoch | null = null;
  let currentSubSection: string | null = null;
  let subSectionBuffer: string[] = [];
  let hasHistorySection = false;

  const flushSubSection = () => {
    if (currentEpoch && currentSubSection) {
      currentEpoch.sections[currentSubSection] = subSectionBuffer.join('\n').trim();
    }
    subSectionBuffer = [];
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineText = lines[idx]!;
    const fileLine = fmResult.bodyStartLine + idx;
    const trimmed = lineText.trim();

    if (/^##\s+/.test(lineText)) {
      flushSubSection();
      currentSubSection = null;
      currentEpoch = null;

      if (/^##\s+History\b/i.test(trimmed)) {
        hasHistorySection = true;
        mode = 'other';
        continue;
      }

      if (/^##\s+Invariants\b/i.test(trimmed)) {
        mode = 'invariants';
        continue;
      }

      if (/^##\s+Epoch:/i.test(trimmed)) {
        const match = trimmed.match(EPOCH_HEADING_RE);
        if (!match) {
          parseErrors.push(
            `Entity "${slug}" line ${fileLine}: invalid Epoch heading "${trimmed}". Expected "## Epoch: <id>" or "## Epoch: <id> (<edges>)".`
          );
          mode = 'other';
          continue;
        }
        const id = match[1]!;
        const edgesRaw = match[2]?.trim() ?? '';
        const after: string[] = [];
        const before: string[] = [];
        const parallelWith: string[] = [];
        const divergedFrom: string[] = [];

        if (edgesRaw.length > 0) {
          const clauses = edgesRaw
            .split(',')
            .map((c) => c.trim())
            .filter((c) => c.length > 0);
          for (const clause of clauses) {
            const edgeMatch = clause.match(EDGE_CLAUSE_RE);
            if (!edgeMatch) {
              parseErrors.push(
                `Entity "${slug}" line ${fileLine}: invalid epoch DAG edge "${clause}" in "${trimmed}".`
              );
              continue;
            }
            const rel = edgeMatch[1]!.toLowerCase();
            const target = edgeMatch[2]!;
            if (rel === 'after') after.push(target);
            else if (rel === 'before') before.push(target);
            else if (rel === 'parallel_with') parallelWith.push(target);
            else if (rel === 'diverged_from') divergedFrom.push(target);
          }
        }

        if (epochMap.has(id)) {
          parseErrors.push(`Entity "${slug}" line ${fileLine}: duplicate Epoch "${id}".`);
        }

        currentEpoch = {
          id,
          after,
          before,
          parallelWith,
          divergedFrom,
          sections: {},
          line: fileLine,
        };
        epochs.push(currentEpoch);
        epochMap.set(id, currentEpoch);
        mode = 'epoch';
        continue;
      }

      mode = 'other';
      continue;
    }

    if (mode === 'invariants') {
      invariantBuffer.push(lineText);
      if (trimmed.length > 0) {
        const sinceMatch = trimmed.match(/\[since:\s*([a-zA-Z0-9_]+)\s*\]/i);
        const isRetcon = /\[retcon\]/i.test(trimmed);
        const debtIds: string[] = [];
        for (const wl of extractAllWikilinks(trimmed)) {
          if (wl.target.startsWith('debts.yaml#')) {
            debtIds.push(wl.target.slice('debts.yaml#'.length).trim());
          }
        }
        invariantLines.push({
          text: trimmed,
          since: sinceMatch ? sinceMatch[1] : undefined,
          isRetcon,
          debtIds,
          line: fileLine,
        });
      }
    } else if (mode === 'epoch' && currentEpoch) {
      const subMatch = lineText.match(/^###\s+(.+?)\s*$/);
      if (subMatch) {
        flushSubSection();
        currentSubSection = subMatch[1]!.trim();
      } else if (currentSubSection) {
        subSectionBuffer.push(lineText);
      }
    }
  }

  flushSubSection();

  return {
    slug,
    frontmatter,
    isRedirect,
    mergedIntoSlug,
    invariantsRaw: invariantBuffer.join('\n').trim(),
    invariantLines,
    epochs,
    epochMap,
    hasHistorySection,
    parseErrors,
    body: fmResult.body,
    raw,
  };
}

export interface ParsedUnitRelation {
  after: string[];
  before: string[];
  parallelWith: string[];
  unanchored: boolean;
}

export interface ParsedUnit {
  unitId: string;
  filename: string;
  frontmatter: UnitFrontmatter;
  relations: ParsedUnitRelation;
  body: string;
  lines: string[];
  raw: string;
}

/**
 * Parses a unit relation string into structured causal edges.
 */
export function parseUnitRelation(relation?: string): ParsedUnitRelation {
  const result: ParsedUnitRelation = {
    after: [],
    before: [],
    parallelWith: [],
    unanchored: false,
  };
  if (!relation) return result;

  const clauses = relation
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  for (const clause of clauses) {
    if (/^unanchored$/i.test(clause)) {
      result.unanchored = true;
      continue;
    }
    const m = clause.match(/^(after|before|parallel_with)\s+([a-z0-9_]+)$/i);
    if (m) {
      const kind = m[1]!.toLowerCase();
      const target = m[2]!;
      if (kind === 'after') result.after.push(target);
      else if (kind === 'before') result.before.push(target);
      else if (kind === 'parallel_with') result.parallelWith.push(target);
    }
  }
  return result;
}

/**
 * Parses a narrative unit markdown file (units/*.md or staged/*.md).
 */
export function parseUnitMarkdown(filename: string, rawInput: string): ParsedUnit {
  const raw = normalizeNewlines(rawInput);
  const unitId = filename.replace(/\.md$/i, '');

  const fmResult = parseFrontmatter(raw);
  if (!fmResult.hasFrontmatter) {
    throw new Error(`Unit "${filename}": missing YAML frontmatter`);
  }

  const data = (fmResult.data ?? {}) as Record<string, unknown>;
  if (typeof data === 'object' && data !== null) {
    if ('tags' in data) {
      throw new Error(
        `Unit "${filename}": manual "tags:" array is forbidden; entities are deterministically extracted.`
      );
    }
    if ('entities' in data) {
      throw new Error(
        `Unit "${filename}": manual "entities:" array is forbidden; entities are deterministically extracted.`
      );
    }
  }

  const frontmatter = UnitFrontmatterSchema.parse(data);
  const relations = parseUnitRelation(frontmatter.relation);
  const lines = raw.split('\n');

  return {
    unitId,
    filename,
    frontmatter,
    relations,
    body: fmResult.body,
    lines,
    raw,
  };
}

/**
 * Parses and validates debts.yaml into a flat array of DebtEntry records.
 */
export function parseDebtsYaml(rawInput: string): DebtEntry[] {
  const raw = normalizeNewlines(rawInput);
  if (raw.trim().length === 0) return [];
  const parsed = YAML.parse(raw);
  if (parsed === null || parsed === undefined) return [];
  const validated = DebtsFileSchema.parse(parsed);
  return Array.isArray(validated) ? validated : validated.debts;
}

/**
 * Validates and parses a single DebtEntry if needed elsewhere.
 */
export { DebtEntrySchema };
