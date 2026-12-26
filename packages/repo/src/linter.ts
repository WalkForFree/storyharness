import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  NarrativeProfileSchema,
  TurnOutcomeSignalsSchema,
  type DebtEntry,
} from '@story-harness/shared';
import { parseDebtsYaml, parseEntityMarkdown, parseFrontmatter, type ParsedEntity } from './parsers.ts';
import { DESK_BUDGETS, expandDesk, resolvePointerTarget } from './pointerExpander.ts';
import { loadDebts, loadEntities, loadUnits, resolveEntityChain } from './repoLoader.ts';
import { toposortDag } from './topo.ts';
import {
  extractAllWikilinks,
  extractEntitySlugFromRef,
  gitHasHead,
  listMarkdownFiles,
  readTextNormalized,
  runGit,
  toPosixPath,
} from './utils.ts';

export type LintSeverity = 'error' | 'warning';

export interface LintIssue {
  code: string;
  severity: LintSeverity;
  file?: string;
  line?: number;
  message: string;
}

export interface LintResult {
  ok: boolean;
  errors: LintIssue[];
  warnings: LintIssue[];
}

const VALID_ENTITY_FILENAME_RE = /^[a-z0-9_]+\.md$/;
const STOP_WORDS = new Set(['the', 'a', 'an', 'of']);

function normalizePhrase(s: string): string {
  return s.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

function tokenizePhrase(s: string): string[] {
  const tokens = normalizePhrase(s)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
  const filtered = tokens.filter((t) => !STOP_WORDS.has(t));
  return filtered.length > 0 ? filtered : tokens;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

interface CollisionCandidate {
  slug: string;
  aliases: string[];
  distinctFrom: Set<string>;
  mergedInto?: string;
}

function parseIndexEntries(indexPath: string): CollisionCandidate[] {
  if (!fs.existsSync(indexPath)) return [];
  const raw = readTextNormalized(indexPath);
  const lines = raw.split('\n');
  const results: CollisionCandidate[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ')) continue;

    // Match: - elena (person | active) | aliases: ... | distinct_from: ...
    // Or:    - hooded_courier (redirect) | merged_into: [[elena]] | aliases: ...
    const headerMatch = trimmed.match(/^- ([a-z0-9_]+)\s+\(([^)]+)\)(.*)$/);
    if (!headerMatch) continue;

    const slug = headerMatch[1]!;
    const rest = headerMatch[3] ?? '';
    const aliases: string[] = [];
    const distinctFrom = new Set<string>();
    let mergedInto: string | undefined;

    const parts = rest.split('|').map((p) => p.trim());
    for (const part of parts) {
      if (part.startsWith('aliases:')) {
        const list = part.slice('aliases:'.length).split(',');
        for (const item of list) {
          const clean = item.trim();
          if (clean) aliases.push(clean);
        }
      } else if (part.startsWith('distinct_from:')) {
        const list = part.slice('distinct_from:'.length).split(',');
        for (const item of list) {
          const s = extractEntitySlugFromRef(item);
          if (s) distinctFrom.add(s);
        }
      } else if (part.startsWith('merged_into:')) {
        const s = extractEntitySlugFromRef(part.slice('merged_into:'.length));
        if (s) mergedInto = s;
      }
    }

    results.push({ slug, aliases, distinctFrom, mergedInto });
  }

  return results;
}

function getAllNamePhrases(c: CollisionCandidate): string[] {
  const set = new Set<string>();
  set.add(normalizePhrase(c.slug));
  for (const a of c.aliases) {
    const norm = normalizePhrase(a);
    if (norm) set.add(norm);
  }
  return Array.from(set);
}

function isTokenSubset(smaller: string[], larger: string[]): boolean {
  if (smaller.length === 0 || smaller.length > larger.length) return false;
  const hasMeaningfulToken = smaller.some((t) => t.length >= 3 && !/^\d+$/.test(t));
  if (!hasMeaningfulToken) return false;
  const largerSet = new Set(larger);
  return smaller.every((t) => largerSet.has(t));
}

function findNameCollisionReason(a: CollisionCandidate, b: CollisionCandidate): string | null {
  if (a.slug === b.slug) return null;
  if (a.distinctFrom.has(b.slug) || b.distinctFrom.has(a.slug)) return null;
  if (a.mergedInto === b.slug || b.mergedInto === a.slug) return null;

  const phrasesA = getAllNamePhrases(a);
  const phrasesB = getAllNamePhrases(b);

  for (const pa of phrasesA) {
    for (const pb of phrasesB) {
      if (pa === pb) {
        return `exact name/alias match "${pa}" between "${a.slug}" and "${b.slug}"`;
      }
      const tokA = tokenizePhrase(pa);
      const tokB = tokenizePhrase(pb);
      if (isTokenSubset(tokA, tokB) || isTokenSubset(tokB, tokA)) {
        return `overlapping name/alias "${pa}" vs "${pb}" between "${a.slug}" and "${b.slug}"`;
      }
      // Typo check (skip strings that differ only by trailing digits like pier 09 vs pier 10)
      if (pa.length >= 5 && pb.length >= 5 && !(/\d+$/.test(pa) && /\d+$/.test(pb))) {
        if (levenshtein(pa, pb) <= 1) {
          return `near-duplicate name/alias "${pa}" vs "${pb}" between "${a.slug}" and "${b.slug}"`;
        }
      }
    }
  }

  return null;
}

interface GitEntityStatus {
  newlyAddedSlugs: Set<string>;
  modifiedOrDeletedEntityPaths: string[];
  debtsChanged: boolean;
}

function getGitEntityStatus(repoDir: string): GitEntityStatus {
  const res = runGit(repoDir, ['status', '--porcelain', '-uall']);
  const newlyAddedSlugs = new Set<string>();
  const modifiedOrDeletedEntityPaths: string[] = [];
  let debtsChanged = false;
  if (res.exitCode !== 0) {
    return { newlyAddedSlugs, modifiedOrDeletedEntityPaths, debtsChanged };
  }

  for (const line of res.stdout.split('\n')) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    let filePart = line.slice(3).trim();
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    let origPart: string | undefined;
    const renameIdx = filePart.indexOf(' -> ');
    if (renameIdx >= 0) {
      origPart = filePart.slice(0, renameIdx);
      filePart = filePart.slice(renameIdx + 4);
    }
    const posix = toPosixPath(filePart);
    if (posix === 'debts.yaml') {
      debtsChanged = true;
    }

    if (posix.startsWith('entities/') && posix !== 'entities/INDEX.md') {
      if (!posix.slice('entities/'.length).includes('/')) {
        if (status === '??' || status.includes('A') || status.includes('R')) {
          newlyAddedSlugs.add(posix.slice('entities/'.length).replace(/\.md$/i, ''));
        }
        if (status.includes('M') || status.includes('D')) {
          modifiedOrDeletedEntityPaths.push(posix);
        }
      }
    }
    if (origPart) {
      const origPosix = toPosixPath(origPart);
      if (
        origPosix.startsWith('entities/') &&
        origPosix !== 'entities/INDEX.md' &&
        !origPosix.slice('entities/'.length).includes('/')
      ) {
        modifiedOrDeletedEntityPaths.push(origPosix);
      }
    }
  }

  return {
    newlyAddedSlugs,
    modifiedOrDeletedEntityPaths: Array.from(new Set(modifiedOrDeletedEntityPaths)),
    debtsChanged,
  };
}

function debtTouchesEntity(debt: DebtEntry, slug: string): boolean {
  if (debt.entities.some((e) => extractEntitySlugFromRef(e) === slug || e === slug)) {
    return true;
  }
  const re = new RegExp(`\\b${slug}\\b`, 'i');
  return re.test(debt.summary) || (debt.resolution ? re.test(debt.resolution) : false);
}

export interface LintRepoOptions {
  deskBudgets?: {
    'desk_showrunner.md'?: number;
    'desk_stage.md'?: number;
  };
}

/**
 * Runs deterministic integrity checks across the Story Archive repository.
 * Hard boundaries emit `errors` (blocking commits):
 * - YAML/JSON syntax & schema validity
 * - [[wikilink]] resolution (following merged_into)
 * - Topological DAG cycle checks for units/*.md and entities/*.md ## Epoch: edges
 * - Invalid unit/entity parsing and broken redirects
 *
 * Soft heuristics emit `warnings` (non-blocking `[LINT WARN]` feedback):
 * - Non-flat entities/ subfolder hints
 * - Fuzzy entity name/alias overlaps (ENTITY_COLLISION)
 * - Soft desk token ratio overages (DESK_BUDGET_EXCEEDED)
 * - ## Invariants edits not yet linked to a debt or [retcon] (INVARIANT_GUARD)
 */
export function lintRepo(repoDir: string, options: LintRepoOptions = {}): LintResult {
  const issues: LintIssue[] = [];
  const addError = (code: string, message: string, file?: string, line?: number) => {
    issues.push({ code, severity: 'error', file, line, message });
  };
  const addWarning = (code: string, message: string, file?: string, line?: number) => {
    issues.push({ code, severity: 'warning', file, line, message });
  };

  // 1. Validate narrative_profile.yaml
  const profilePath = path.join(repoDir, 'narrative_profile.yaml');
  if (!fs.existsSync(profilePath)) {
    addError('MISSING_PROFILE', 'Missing narrative_profile.yaml', 'narrative_profile.yaml');
  } else {
    try {
      const raw = readTextNormalized(profilePath);
      const parsed = YAML.parse(raw);
      NarrativeProfileSchema.parse(parsed);
    } catch (err) {
      addError(
        'INVALID_YAML_SCHEMA',
        `narrative_profile.yaml: ${(err as Error).message}`,
        'narrative_profile.yaml'
      );
    }
  }

  // 2. Validate debts.yaml
  const debtsLoaded = loadDebts(repoDir);
  if (debtsLoaded.error) {
    addError('INVALID_YAML_SCHEMA', debtsLoaded.error, 'debts.yaml');
  }

  // 3. Validate turn_events.json if present
  const turnEventsPath = path.join(repoDir, 'turn_events.json');
  if (fs.existsSync(turnEventsPath)) {
    try {
      const raw = readTextNormalized(turnEventsPath);
      const parsed = JSON.parse(raw);
      TurnOutcomeSignalsSchema.parse(parsed);
    } catch (err) {
      addError(
        'INVALID_JSON_SCHEMA',
        `turn_events.json: ${(err as Error).message}`,
        'turn_events.json'
      );
    }
  }

  // 4. Validate states/*.yaml syntax if present
  const statesDir = path.join(repoDir, 'states');
  if (fs.existsSync(statesDir)) {
    for (const entry of fs.readdirSync(statesDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(yaml|yml)$/i.test(entry.name)) {
        const rel = `states/${entry.name}`;
        try {
          YAML.parse(readTextNormalized(path.join(statesDir, entry.name)));
        } catch (err) {
          addError('INVALID_YAML_SYNTAX', `${rel}: ${(err as Error).message}`, rel);
        }
      }
    }
  }

  // 5. Flat entities/ namespace hint (warning for subfolders; error for invalid filenames)
  const entitiesDir = path.join(repoDir, 'entities');
  if (fs.existsSync(entitiesDir)) {
    for (const entry of fs.readdirSync(entitiesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        addWarning(
          'FLAT_NAMESPACE',
          `Subdirectory "entities/${entry.name}/" found; prefer flat entities/<snake_case>.md files for simpler wikilinks and indexing.`,
          `entities/${entry.name}`
        );
      } else if (entry.isFile() && entry.name !== 'INDEX.md') {
        if (!VALID_ENTITY_FILENAME_RE.test(entry.name)) {
          addError(
            'INVALID_ENTITY_FILENAME',
            `Invalid entity filename "entities/${entry.name}". Must match ^[a-z0-9_]+\\.md$.`,
            `entities/${entry.name}`
          );
        }
      }
    }
  }

  // 6. Load entities & validate structure (no ## History, valid epochs, valid redirects)
  const { entities, errors: entityLoadErrors } = loadEntities(repoDir);
  for (const err of entityLoadErrors) {
    addError('INVALID_ENTITY', err);
  }

  if (fs.existsSync(entitiesDir)) {
    for (const entry of fs.readdirSync(entitiesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md') || entry.name === 'INDEX.md') continue;
      const rel = `entities/${entry.name}`;
      const raw = readTextNormalized(path.join(entitiesDir, entry.name));
      const lines = raw.split('\n');
      for (let index = 0; index < lines.length; index++) {
        const match = lines[index]!.match(/^#{1,6}\s+(Invariants|Epoch:)(?:\s|$)/i);
        if (!match) continue;
        const exact = lines[index]!.match(/^##\s+(Invariants|Epoch:)(?:\s|$)/i);
        if (exact) continue;
        addWarning(
          'INVALID_ENTITY_HEADING',
          `${rel}:${index + 1}: Wrong entity heading "${lines[index]!.trim()}". The parser requires H2 "## Invariants" and "## Epoch: <id>"; H1 and other heading levels are ignored.`,
          rel,
          index + 1
        );
      }

      try {
        const parsed = parseFrontmatter(raw);
        if (parsed.hasFrontmatter && parsed.data && typeof parsed.data === 'object' && 'meaning' in parsed.data) {
          const line = lines.findIndex((line) => /^\s*meaning\s*:/i.test(line));
          addWarning(
            'ENTITY_UNKNOWN_FRONTMATTER',
            `${rel}: Entity frontmatter includes unit-only "meaning:". Use "kind", "status", and "aliases" on entities; put causal meaning: on units/*.md.`,
            rel,
            line >= 0 ? line + 1 : undefined
          );
        }
      } catch {
        // Existing entity parser/linter errors cover malformed frontmatter.
      }
    }
  }

  for (const [slug, entity] of entities) {
    if (entity.hasHistorySection) {
      addError(
        'FORBIDDEN_HISTORY_SECTION',
        `Entity "entities/${slug}.md" contains "## History", which is forbidden. Use Git for version history and ## Epoch: for story time.`,
        `entities/${slug}.md`
      );
    }

    if (entity.isRedirect) {
      const resolved = resolveEntityChain(entities, slug);
      if (!resolved.ok) {
        addError(
          'BROKEN_REDIRECT',
          `Entity redirect "${slug}" failed (${resolved.reason}): ${resolved.chain.join(' -> ')}`,
          `entities/${slug}.md`
        );
      }
    } else if (entity.epochs.length > 0) {
      // Epoch DAG validation
      const epochTopo = toposortDag(
        entity.epochs.map((ep) => ({
          id: ep.id,
          after: ep.after,
          before: ep.before,
          parallelWith: ep.parallelWith,
          divergedFrom: ep.divergedFrom,
          data: ep,
        }))
      );
      for (const miss of epochTopo.missingRefs) {
        addError(
          'MISSING_EPOCH_REF',
          `Entity "entities/${slug}.md" epoch "${miss.nodeId}" references unknown epoch "${miss.targetId}" via ${miss.relation}.`,
          `entities/${slug}.md`
        );
      }
      if (!epochTopo.ok) {
        addError(
          'EPOCH_CYCLE',
          `Cycle detected in Epoch DAG of "entities/${slug}.md": ${epochTopo.cycle.join(' -> ')}`,
          `entities/${slug}.md`
        );
      }
    }
  }

  // 7. Duplicate / alias collision check for newly added entities (git status) against INDEX.md + existing entities
  const gitStatus = getGitEntityStatus(repoDir);
  const newlyAddedSlugs = gitStatus.newlyAddedSlugs;
  if (newlyAddedSlugs.size > 0) {
    const candidateFromEntity = (e: ParsedEntity): CollisionCandidate => ({
      slug: e.slug,
      aliases: e.frontmatter.aliases ?? [],
      distinctFrom: new Set(
        (e.frontmatter.distinct_from ?? [])
          .map((d) => extractEntitySlugFromRef(d) ?? d)
          .filter((d) => d.length > 0)
      ),
      mergedInto: e.mergedIntoSlug,
    });

    const existingMap = new Map<string, CollisionCandidate>();
    for (const indexed of parseIndexEntries(path.join(repoDir, 'entities', 'INDEX.md'))) {
      existingMap.set(indexed.slug, indexed);
    }
    for (const [slug, entity] of entities) {
      if (!newlyAddedSlugs.has(slug)) {
        existingMap.set(slug, candidateFromEntity(entity));
      }
    }

    for (const newSlug of newlyAddedSlugs) {
      const entity = entities.get(newSlug);
      if (!entity) continue;
      const newCand = candidateFromEntity(entity);

      for (const existing of existingMap.values()) {
        const reason = findNameCollisionReason(newCand, existing);
        if (reason) {
          addWarning(
            'ENTITY_COLLISION',
            `Potential duplicate entity: ${reason}. Add "distinct_from: [${existing.slug}]" or use "merged_into" if intentional.`,
            `entities/${newSlug}.md`
          );
        }
      }

      // Also check against other newly added entities in the same uncommitted batch
      for (const otherSlug of newlyAddedSlugs) {
        if (otherSlug <= newSlug) continue;
        const otherEntity = entities.get(otherSlug);
        if (!otherEntity) continue;
        const reason = findNameCollisionReason(newCand, candidateFromEntity(otherEntity));
        if (reason) {
          addWarning(
            'ENTITY_COLLISION',
            `Potential duplicate entity: ${reason}. Add "distinct_from" or use "merged_into" if intentional.`,
            `entities/${newSlug}.md`
          );
        }
      }
    }
  }

  // 8. Load units & staged units + check TIMELINE DAG cycles
  const { units, errors: unitErrors } = loadUnits(repoDir, 'units');
  for (const err of unitErrors) {
    addError('INVALID_UNIT', err);
  }
  for (const file of listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md']))) {
    const rel = `units/${file}`;
    const lines = readTextNormalized(path.join(repoDir, 'units', file)).split('\n');
    const index = lines.findIndex((line) => /^(##\s+(Invariants\s*$|Epoch:)|###\s+(Showrunner|Stage)\s*$)/.test(line));
    if (index >= 0) {
      addWarning(
        'UNIT_ENTITY_HEADING',
        `${rel}:${index + 1}: "${lines[index]!.trim()}" is an entity heading; units hold narrative, entity notes belong in entities/*.md.`,
        rel,
        index + 1
      );
    }
  }
  const { units: stagedUnits, errors: stagedErrors } = loadUnits(repoDir, 'staged');
  for (const err of stagedErrors) {
    addError('INVALID_STAGED_UNIT', err);
  }

  const anchoredUnits = units.filter((u) => {
    const s = u.frontmatter.strand.trim().toLowerCase();
    return !u.relations.unanchored && s !== 'unanchored' && s !== 'liminal';
  });
  const unitTopo = toposortDag(
    anchoredUnits.map((u) => ({
      id: u.unitId,
      after: u.relations.after,
      before: u.relations.before,
      parallelWith: u.relations.parallelWith,
      data: u,
    }))
  );
  for (const miss of unitTopo.missingRefs) {
    addError(
      'MISSING_UNIT_REF',
      `Unit "${miss.nodeId}" references unknown unit "${miss.targetId}" via ${miss.relation}.`,
      `units/${miss.nodeId}.md`
    );
  }
  if (!unitTopo.ok) {
    addError(
      'TIMELINE_CYCLE',
      `Cycle detected in unit TIMELINE DAG: ${unitTopo.cycle.join(' -> ')}`,
      'units/TIMELINE.md'
    );
  }

  // 9. [[wikilink]] resolution across all markdown files
  const ptrCtx = { repoDir, entities, debtMap: debtsLoaded.debtMap };
  const mdFilesToScan: Array<{ rel: string; content: string }> = [];

  for (const file of listMarkdownFiles(path.join(repoDir, 'entities'), new Set(['INDEX.md']))) {
    mdFilesToScan.push({
      rel: `entities/${file}`,
      content: readTextNormalized(path.join(repoDir, 'entities', file)),
    });
  }
  for (const file of listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md']))) {
    mdFilesToScan.push({
      rel: `units/${file}`,
      content: readTextNormalized(path.join(repoDir, 'units', file)),
    });
  }
  for (const file of listMarkdownFiles(path.join(repoDir, 'staged'))) {
    mdFilesToScan.push({
      rel: `staged/${file}`,
      content: readTextNormalized(path.join(repoDir, 'staged', file)),
    });
  }
  for (const rootMd of ['desk_showrunner.md', 'desk_stage.md', 'reader_taste.md', 'author_intent.md']) {
    const p = path.join(repoDir, rootMd);
    if (fs.existsSync(p)) {
      mdFilesToScan.push({ rel: rootMd, content: readTextNormalized(p) });
    }
  }

  for (const fileObj of mdFilesToScan) {
    const links = extractAllWikilinks(fileObj.content);
    for (const link of links) {
      const resolved = resolvePointerTarget(ptrCtx, link.target);
      if (!resolved.ok) {
        addError(
          'BROKEN_WIKILINK',
          `${fileObj.rel}:${link.line}: ${resolved.error}`,
          fileObj.rel,
          link.line
        );
      }
    }
  }

  // desk_stage.md is what Slot 0 sees, so Showrunner-only sections must not be linked there.
  for (const file of mdFilesToScan.filter((f) => f.rel === 'desk_stage.md')) {
    for (const link of extractAllWikilinks(file.content)) {
      if (/#[^|]*\/showrunner\s*(?:\||$)/i.test(link.target)) {
        addWarning(
          'DESK_STAGE_SHOWRUNNER_LEAK',
          `desk_stage.md:${link.line}: "[[${link.target}]]" exposes Showrunner-only notes to Slot 0; link #Invariants or #<epoch>/Stage instead.`,
          'desk_stage.md',
          link.line
        );
      }
    }
  }

  // Also validate entity frontmatter `links:` entries
  for (const [slug, entity] of entities) {
    for (const fmLink of entity.frontmatter.links ?? []) {
      const target = fmLink.startsWith('[[') ? fmLink.slice(2, -2).trim() : fmLink.trim();
      const resolved = resolvePointerTarget(ptrCtx, target);
      if (!resolved.ok) {
        addError(
          'BROKEN_WIKILINK',
          `entities/${slug}.md frontmatter links: ${resolved.error}`,
          `entities/${slug}.md`
        );
      }
    }
  }

  // 10. Desk pointer existence & soft token budget check
  const effectiveBudgets: Record<string, number> = {
    'desk_showrunner.md': options.deskBudgets?.['desk_showrunner.md'] ?? DESK_BUDGETS['desk_showrunner.md'],
    'desk_stage.md': options.deskBudgets?.['desk_stage.md'] ?? DESK_BUDGETS['desk_stage.md'],
  };
  for (const [deskName, budget] of Object.entries(effectiveBudgets)) {
    const deskRes = expandDesk(repoDir, deskName, budget);
    if (deskRes.overBudget && deskRes.diagnostic) {
      addWarning('DESK_BUDGET_EXCEEDED', deskRes.diagnostic, deskName);
    }
    for (const err of deskRes.errors) {
      if (deskRes.diagnostic && err === deskRes.diagnostic) continue;
      if (err.startsWith('Missing desk manifest')) {
        addError('MISSING_DESK', err, deskName);
      }
    }
  }

  // 11. ## Invariants git diff guard (only needs git show when committed entity files were modified/deleted)
  if (gitStatus.modifiedOrDeletedEntityPaths.length > 0 && gitHasHead(repoDir)) {
    let changedDebts: DebtEntry[] = [];
    if (gitStatus.debtsChanged) {
      const headDebtsMap = new Map<string, DebtEntry>();
      const headDebtsRes = runGit(repoDir, ['show', 'HEAD:debts.yaml']);
      if (headDebtsRes.exitCode === 0) {
        try {
          for (const d of parseDebtsYaml(headDebtsRes.stdout)) {
            headDebtsMap.set(d.debt_id, d);
          }
        } catch {
          // ignore unparseable historical debts
        }
      }
      changedDebts = debtsLoaded.debts.filter((curr) => {
        const prev = headDebtsMap.get(curr.debt_id);
        return !prev || JSON.stringify(prev) !== JSON.stringify(curr);
      });
    }

    for (const relPath of gitStatus.modifiedOrDeletedEntityPaths) {
      const slug = relPath.slice('entities/'.length).replace(/\.md$/i, '');
      const headShow = runGit(repoDir, ['show', `HEAD:${relPath}`]);
      if (headShow.exitCode !== 0) continue;

      let headEntity: ParsedEntity;
      try {
        headEntity = parseEntityMarkdown(slug, headShow.stdout);
      } catch {
        continue;
      }
      if (headEntity.invariantLines.length === 0) continue;

      const currEntity = entities.get(slug);
      const headLineSet = new Set(headEntity.invariantLines.map((l) => l.text));
      const currLineSet = new Set((currEntity?.invariantLines ?? []).map((l) => l.text));
      const missingLines = headEntity.invariantLines.filter((hl) => !currLineSet.has(hl.text));

      if (missingLines.length > 0) {
        const newOrChangedCurrLines = (currEntity?.invariantLines ?? []).filter(
          (l) => !headLineSet.has(l.text)
        );
        const hasNewRetconMarker = newOrChangedCurrLines.some((l) => l.isRetcon);
        const hasNewInlineDebtLink = newOrChangedCurrLines.some(
          (l) => l.debtIds.length > 0 && l.debtIds.every((id) => debtsLoaded.debtMap.has(id))
        );
        const hasDebtFileChange = changedDebts.some((d) => debtTouchesEntity(d, slug));

        if (!hasNewRetconMarker && !hasNewInlineDebtLink && !hasDebtFileChange) {
          const firstMissing = missingLines[0]!;
          addWarning(
            'INVARIANT_GUARD',
            `Modification/deletion of "## Invariants" in "${relPath}" ("${firstMissing.text}") is not yet linked to debts.yaml or marked [retcon].`,
            relPath,
            firstMissing.line
          );
        }
      }
    }
  }

  // 12. Flag stale OPEN debts untouched > 8 units (warning)
  const numericUnits = units
    .map((u) => {
      const m = u.unitId.match(/(\d+)/);
      return m ? Number.parseInt(m[1]!, 10) : null;
    })
    .filter((n): n is number => n !== null);
  const maxUnitNum = numericUnits.length > 0 ? Math.max(...numericUnits) : 0;
  for (const debt of debtsLoaded.debts) {
    if (debt.status === 'OPEN') {
      const createdNum =
        typeof debt.created_unit === 'number'
          ? debt.created_unit
          : Number.parseInt(debt.created_unit.match(/(\d+)/)?.[1] ?? '0', 10);
      if (maxUnitNum - createdNum > 8) {
        addWarning(
          'STALE_DEBT',
          `Debt "${debt.debt_id}" has remained OPEN for > 8 units (created at ${debt.created_unit}, latest unit ${maxUnitNum}).`,
          'debts.yaml'
        );
      }
    }
  }

  // Also ensure stagedUnits isn't left unused (its errors were added above)
  void stagedUnits;

  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}
