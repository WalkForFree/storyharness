import fs from 'node:fs';
import path from 'node:path';
import type { DebtEntry } from '@story-harness/shared';
import type { ParsedEntity } from './parsers.ts';
import { loadDebts, loadEntities, resolveEntityChain } from './repoLoader.ts';
import {
  countTokens,
  extractEntitySlugFromRef,
  readTextNormalized,
  toPosixPath,
} from './utils.ts';

export const DESK_BUDGETS = {
  'desk_showrunner.md': 3500,
  'desk_stage.md': 800,
} as const;

export type DeskName = keyof typeof DESK_BUDGETS;

export interface ExpandedDeskItem {
  line: number;
  pointer: string;
  resolvedPointer: string;
  sticky?: string;
  content: string;
  tokens: number;
}

export interface DeskExpansionResult {
  ok: boolean;
  desk: string;
  maxTokens: number;
  totalTokens: number;
  overBudget: boolean;
  items: ExpandedDeskItem[];
  errors: string[];
  expandedText: string;
  diagnostic?: string;
  /** Items left out under omitOverflow; `items` then holds only what was kept. */
  omitted: ExpandedDeskItem[];
}

export interface ExpandDeskOptions {
  budgetTokens?: number;
  /** A 'stage' desk is never trimmed: its reader has no tools to fetch what is left out. */
  audience?: 'showrunner' | 'stage';
  /** Drop lower-priority items past the budget: archives/ pointers first, then trailing items. */
  omitOverflow?: boolean;
  /** Items the caller renders elsewhere: left out before the budget is measured. */
  exclude?: (resolvedPointer: string) => boolean;
}

export const OMITTED_HEADING = 'Omitted (token budget); use consult_assistant:';

function formatDebtEntry(debt: DebtEntry): string {
  const lines: string[] = [
    `debt_id: ${debt.debt_id}`,
    `type: ${debt.type}`,
    `status: ${debt.status}`,
    `summary: ${debt.summary}`,
    `entities: [${debt.entities.join(', ')}]`,
    `created_unit: ${debt.created_unit}`,
  ];
  if (debt.earliest_unit !== undefined) lines.push(`earliest_unit: ${debt.earliest_unit}`);
  if (debt.rule) lines.push(`rule: ${debt.rule}`);
  if (debt.candidate_explanations && debt.candidate_explanations.length > 0) {
    lines.push(`candidate_explanations: ${debt.candidate_explanations.join('; ')}`);
  }
  if (debt.resolution) lines.push(`resolution: ${debt.resolution}`);
  return lines.join('\n');
}

export interface PointerResolveContext {
  repoDir: string;
  entities: Map<string, ParsedEntity>;
  debtMap: Map<string, DebtEntry>;
}

export type ResolvePointerResult =
  | { ok: true; resolvedPointer: string; content: string }
  | { ok: false; error: string };

/**
 * Resolves a single pointer target (without outer [[ ]]) to its verbatim archive content.
 * Supports:
 * - entities/<slug>.md#Invariants
 * - entities/<slug>.md#<epoch>/<Section>
 * - entities/<slug>.md (whole entity body, or resolved through merged_into)
 * - debts.yaml#<debt_id>
 * - units/<file>.md:<start>-<end> (and staged/<file>.md:<start>-<end>)
 */
export function resolvePointerTarget(
  ctx: PointerResolveContext,
  rawTarget: string
): ResolvePointerResult {
  const target = toPosixPath(rawTarget.trim());

  // 1. debts.yaml#<debt_id>
  if (target.startsWith('debts.yaml#')) {
    const debtId = target.slice('debts.yaml#'.length).trim();
    if (!debtId) {
      return { ok: false, error: `Missing debt_id in pointer "[[${target}]]"` };
    }
    const debt = ctx.debtMap.get(debtId);
    if (!debt) {
      return { ok: false, error: `Unresolved debt pointer "[[${target}]]": "${debtId}" not found in debts.yaml` };
    }
    return {
      ok: true,
      resolvedPointer: `debts.yaml#${debtId}`,
      content: formatDebtEntry(debt),
    };
  }

  // 2. units/<file>.md:<start>-<end> or staged/<file>.md:<start>-<end>
  const sliceMatch = target.match(/^((?:units|staged)\/[a-zA-Z0-9_.-]+\.md):(\d+)-(\d+)$/);
  if (sliceMatch) {
    const relPath = sliceMatch[1]!;
    const startLine = Number.parseInt(sliceMatch[2]!, 10);
    const endLine = Number.parseInt(sliceMatch[3]!, 10);
    const fullPath = path.join(ctx.repoDir, relPath);
    if (!fs.existsSync(fullPath)) {
      return { ok: false, error: `Unresolved unit slice "[[${target}]]": file "${relPath}" not found` };
    }
    const lines = readTextNormalized(fullPath).split('\n');
    if (startLine < 1 || endLine < startLine || endLine > lines.length) {
      return {
        ok: false,
        error: `Invalid line slice "[[${target}]]": range ${startLine}-${endLine} out of bounds (file has ${lines.length} lines)`,
      };
    }
    return {
      ok: true,
      resolvedPointer: `${relPath}:${startLine}-${endLine}`,
      content: lines.slice(startLine - 1, endLine).join('\n'),
    };
  }

  // 3. Entity pointers: entities/<slug>.md#<fragment> or <slug>#<fragment>
  const hashIdx = target.indexOf('#');
  const basePath = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
  const fragment = hashIdx >= 0 ? target.slice(hashIdx + 1).trim() : '';

  const slug = extractEntitySlugFromRef(basePath);
  if (!slug || (basePath.includes('/') && !basePath.startsWith('entities/'))) {
    // Check if it is a direct file pointer like units/unit_01.md or archives/...
    const directPath = path.join(ctx.repoDir, basePath);
    if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
      return {
        ok: true,
        resolvedPointer: basePath,
        content: readTextNormalized(directPath).trim(),
      };
    }
    return { ok: false, error: `Unresolved pointer "[[${target}]]"` };
  }

  const resolved = resolveEntityChain(ctx.entities, slug);
  if (!resolved.ok) {
    if (resolved.reason === 'cycle') {
      return {
        ok: false,
        error: `Redirect cycle resolving "[[${target}]]": ${resolved.chain.join(' -> ')}`,
      };
    }
    return {
      ok: false,
      error: `Unresolved entity pointer "[[${target}]]": entity "${slug}" not found (chain: ${resolved.chain.join(' -> ')})`,
    };
  }

  const entity = resolved.entity;
  const resolvedBase = `entities/${entity.slug}.md`;

  if (!fragment) {
    return {
      ok: true,
      resolvedPointer: resolvedBase,
      content: entity.body.trim(),
    };
  }

  if (fragment.toLowerCase() === 'invariants') {
    if (!entity.invariantsRaw && entity.invariantLines.length === 0) {
      return {
        ok: false,
        error: `Unresolved section "[[${target}]]": "## Invariants" missing or empty in "${resolvedBase}"`,
      };
    }
    return {
      ok: true,
      resolvedPointer: `${resolvedBase}#Invariants`,
      content: entity.invariantsRaw,
    };
  }

  const slashIdx = fragment.indexOf('/');
  if (slashIdx <= 0) {
    return {
      ok: false,
      error: `Invalid entity fragment "[[${target}]]": expected "#Invariants" or "#<epoch>/<Section>"`,
    };
  }

  const epochId = fragment.slice(0, slashIdx).trim();
  const sectionName = fragment.slice(slashIdx + 1).trim();
  const epoch = entity.epochMap.get(epochId);
  if (!epoch) {
    return {
      ok: false,
      error: `Unresolved epoch "[[${target}]]": "## Epoch: ${epochId}" not found in "${resolvedBase}"`,
    };
  }

  const exactSection = epoch.sections[sectionName];
  const matchedKey =
    exactSection !== undefined
      ? sectionName
      : Object.keys(epoch.sections).find((k) => k.toLowerCase() === sectionName.toLowerCase());

  if (!matchedKey) {
    return {
      ok: false,
      error: `Unresolved section "[[${target}]]": "### ${sectionName}" not found under "## Epoch: ${epochId}" in "${resolvedBase}"`,
    };
  }

  return {
    ok: true,
    resolvedPointer: `${resolvedBase}#${epochId}/${matchedKey}`,
    content: epoch.sections[matchedKey] ?? '',
  };
}

/**
 * Parses and expands a desk manifest (desk_showrunner.md or desk_stage.md) verbatim,
 * preserving `| sticky: ...` notes, following `merged_into` redirects, and checking
 * token budgets with exact per-item cost breakdown on overflow.
 */
export interface DeskItemSnapshot {
  pointer: string;
  content: string;
  tokens: number;
  sticky?: string;
}

/** Verbatim item-level comparison of two desk expansions, keyed by pointer. */
export function diffDeskItems<T extends DeskItemSnapshot>(before: readonly DeskItemSnapshot[], after: readonly T[]) {
  const beforeMap = new Map(before.map((it) => [it.pointer, it]));
  const afterMap = new Map(after.map((it) => [it.pointer, it]));
  const added: T[] = [];
  const updated: Array<{ previous: DeskItemSnapshot; item: T }> = [];
  for (const [pointer, item] of afterMap) {
    const previous = beforeMap.get(pointer);
    if (!previous) added.push(item);
    else if (previous.content !== item.content || previous.sticky !== item.sticky) updated.push({ previous, item });
  }
  const removed = [...beforeMap].filter(([pointer]) => !afterMap.has(pointer)).map(([, item]) => item);
  return { added, removed, updated };
}

const CITE_TAG_RE = /<!--\s*([^>\s]+:L\d+-L\d+)\s*-->/;

function dedupeCitedBullets(content: string, seenCitations: Set<string>): string {
  const lines = content.split('\n');
  const out: string[] = [];
  let skipping = false;

  for (const line of lines) {
    if (/^[-*]\s+/.test(line)) {
      const match = line.match(CITE_TAG_RE);
      if (match) {
        const cite = match[1]!;
        if (seenCitations.has(cite)) {
          skipping = true;
          continue;
        }
        seenCitations.add(cite);
      }
      skipping = false;
      out.push(line);
      continue;
    }
    if (skipping && /^\s+/.test(line)) continue;
    skipping = false;
    out.push(line);
  }

  return out.join('\n').trim();
}

export function expandDesk(
  repoDir: string,
  deskFile: DeskName | string,
  optionsOrMaxTokens?: number | ExpandDeskOptions
): DeskExpansionResult {
  const options = typeof optionsOrMaxTokens === 'object' ? optionsOrMaxTokens : { budgetTokens: optionsOrMaxTokens };
  const maxTokens =
    options.budgetTokens ??
    (deskFile in DESK_BUDGETS ? DESK_BUDGETS[deskFile as DeskName] : 3500);
  const fullPath = path.join(repoDir, deskFile);

  if (!fs.existsSync(fullPath)) {
    return {
      ok: false,
      desk: deskFile,
      maxTokens,
      totalTokens: 0,
      overBudget: false,
      items: [],
      errors: [`Missing desk manifest "${deskFile}"`],
      expandedText: '',
      omitted: [],
      diagnostic: `Missing desk manifest "${deskFile}"`,
    };
  }

  const { entities, errors: entityErrors } = loadEntities(repoDir);
  const { debtMap, error: debtError } = loadDebts(repoDir);
  const errors: string[] = [...entityErrors];
  if (debtError) errors.push(debtError);

  const ctx: PointerResolveContext = { repoDir, entities, debtMap };
  const raw = readTextNormalized(fullPath);
  const lines = raw.split('\n');

  let items: ExpandedDeskItem[] = [];
  let expandedBlocks: string[] = [];
  const seen = new Set<string>();
  const seenCitations = new Set<string>();
  const coveredWholeFiles = new Set<string>();
  const coveredFragments = new Map<string, Set<string>>();
  const itemKeys: Array<{ fileKey: string; fragKey: string } | null> = [];

  const isCovered = (fileKey: string, fragKey: string): boolean => {
    if (coveredWholeFiles.has(fileKey)) return true;
    const frags = coveredFragments.get(fileKey);
    if (!frags || !fragKey) return false;
    if (frags.has(fragKey)) return true;
    const slash = fragKey.indexOf('/');
    return slash > 0 && frags.has(fragKey.slice(0, slash));
  };

  const markCovered = (fileKey: string, fragKey: string): void => {
    if (!fragKey) {
      coveredWholeFiles.add(fileKey);
      return;
    }
    let frags = coveredFragments.get(fileKey);
    if (!frags) {
      frags = new Set<string>();
      coveredFragments.set(fileKey, frags);
    }
    frags.add(fragKey);
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const lineText = lines[i]!;
    const trimmed = lineText.trim();
    if (!trimmed) continue;

    // Match pointer line containing [[...]] and optional | sticky: ...
    const ptrMatch = trimmed.match(/\[\[([^\[\]\n]+?)\]\]/);
    if (!ptrMatch) {
      // Non-pointer heading or note line: keep in expanded output and account for tokens
      if (!trimmed.startsWith('#')) {
        expandedBlocks.push(trimmed);
        items.push({
          line: lineNum,
          pointer: '(note)',
          resolvedPointer: '(note)',
          content: trimmed,
          tokens: countTokens(trimmed),
        });
        itemKeys.push(null);
      }
      continue;
    }

    const pointerTarget = ptrMatch[1]!.trim();
    const stickyMatch = trimmed.match(/\|\s*sticky:\s*(.+)$/i);
    const sticky = stickyMatch ? stickyMatch[1]!.trim() : undefined;

    const resolved = resolvePointerTarget(ctx, pointerTarget);
    if (!resolved.ok) {
      errors.push(`${deskFile}:${lineNum}: ${resolved.error}`);
      continue;
    }

    if (options.exclude?.(`[[${resolved.resolvedPointer}]]`)) continue;

    const key = resolved.resolvedPointer.toLowerCase();
    const hashIdx = resolved.resolvedPointer.indexOf('#');
    const fileKey = (hashIdx >= 0 ? resolved.resolvedPointer.slice(0, hashIdx) : resolved.resolvedPointer).toLowerCase();
    const fragKey = (hashIdx >= 0 ? resolved.resolvedPointer.slice(hashIdx + 1) : '').toLowerCase();
    if (seen.has(key) || isCovered(fileKey, fragKey)) continue;
    seen.add(key);

    // If a broader pointer arrives after narrower fragments of the same file, replace the fragments cleanly.
    const supersedes = (existing: { fileKey: string; fragKey: string } | null): boolean => {
      if (!existing || existing.fileKey !== fileKey) return false;
      if (!fragKey) return existing.fragKey !== '';
      return !fragKey.includes('/') && existing.fragKey.startsWith(`${fragKey}/`);
    };
    for (let j = itemKeys.length - 1; j >= 0; j--) {
      if (supersedes(itemKeys[j]!)) {
        items.splice(j, 1);
        expandedBlocks.splice(j, 1);
        itemKeys.splice(j, 1);
      }
    }

    const header = sticky
      ? `### [[${resolved.resolvedPointer}]] | sticky: ${sticky}`
      : `### [[${resolved.resolvedPointer}]]`;
    const dedupedContent = dedupeCitedBullets(resolved.content, seenCitations);
    if (fragKey && !dedupedContent.trim()) continue;
    const block = dedupedContent.length > 0 ? `${header}\n${dedupedContent}` : header;
    const itemTokens = countTokens(block);

    expandedBlocks.push(block);
    items.push({
      line: lineNum,
      pointer: `[[${pointerTarget}]]`,
      resolvedPointer: `[[${resolved.resolvedPointer}]]`,
      sticky,
      content: dedupedContent,
      tokens: itemTokens,
    });
    itemKeys.push({ fileKey, fragKey });
    markCovered(fileKey, fragKey);
  }

  let expandedText = expandedBlocks.join('\n\n');
  let totalTokens = countTokens(expandedText);
  const overBudget = totalTokens > maxTokens;

  let diagnostic: string | undefined;
  if (overBudget) {
    const sortedBreakdown = [...items].sort((a, b) => b.tokens - a.tokens);
    const breakdownLines = sortedBreakdown.map((item) => {
      const stickyLabel = item.sticky ? ` (sticky: ${item.sticky})` : '';
      return `  - ${item.pointer}${stickyLabel}: ${item.tokens} tok`;
    });
    diagnostic =
      `${deskFile} exceeds token budget (${totalTokens} / ${maxTokens} tok). Item costs:\n` +
      breakdownLines.join('\n');
    errors.push(diagnostic);
  }

  const omitted: ExpandedDeskItem[] = [];
  const trim = options.omitOverflow === true && options.audience !== 'stage' && deskFile !== 'desk_stage.md';
  if (overBudget && trim) {
    diagnostic = `[DESK_BUDGET_EXCEEDED] ${diagnostic}`;
    errors[errors.length - 1] = diagnostic;
    // Dropped first to last: archive pointers, then other items from the end; sticky ones outlast both.
    const rank = (item: ExpandedDeskItem) => (item.sticky ? 2 : 0) + (item.resolvedPointer.startsWith('[[archives/') ? 0 : 1);
    const queue = [...items].reverse().sort((a, b) => rank(a) - rank(b));
    const dropped = new Set<ExpandedDeskItem>();
    const render = () => {
      const kept = expandedBlocks.filter((_, i) => !dropped.has(items[i]!));
      const pointers = items.filter((item) => dropped.has(item) && item.resolvedPointer !== '(note)').map((item) => `- ${item.resolvedPointer}`);
      return [...kept, ...(pointers.length > 0 ? [[OMITTED_HEADING, ...pointers].join('\n')] : [])].join('\n\n');
    };
    for (const item of queue) {
      if (countTokens(expandedText) <= maxTokens) break;
      dropped.add(item);
      expandedText = render();
    }
    omitted.push(...items.filter((item) => dropped.has(item)));
    items = items.filter((item) => !dropped.has(item));
    totalTokens = countTokens(expandedText);
  }

  return {
    ok: errors.length === 0 && !overBudget,
    desk: deskFile,
    maxTokens,
    totalTokens,
    overBudget,
    items,
    errors,
    expandedText,
    diagnostic,
    omitted,
  };
}
