import path from 'node:path';
import { type ParsedEntity, type ParsedUnit } from './parsers.ts';
import { loadEntities, loadUnits, resolveEntityChain } from './repoLoader.ts';
import { toposortDag } from './topo.ts';
import {
  countTokens,
  escapeRegExp,
  extractAllWikilinks,
  extractEntitySlugFromRef,
  writeTextNormalized,
} from './utils.ts';

export interface RebuildEntityIndexResult {
  path: string;
  entityCount: number;
  content: string;
}

/**
 * Rebuilds entities/INDEX.md deterministically (zero LLM) from all entities/*.md files.
 */
export function rebuildEntityIndex(repoDir: string): RebuildEntityIndexResult {
  const { entities } = loadEntities(repoDir);
  const slugs = Array.from(entities.keys()).sort((a, b) => a.localeCompare(b));
  const lines: string[] = ['# Entity Index', ''];

  for (const slug of slugs) {
    const entity = entities.get(slug)!;
    if (entity.isRedirect) {
      const target = entity.mergedIntoSlug ?? entity.frontmatter.merged_into ?? 'unknown';
      const aliasPart =
        entity.frontmatter.aliases && entity.frontmatter.aliases.length > 0
          ? ` | aliases: ${entity.frontmatter.aliases.join(', ')}`
          : '';
      lines.push(`- ${slug} (redirect) | merged_into: [[${target}]]${aliasPart}`);
      continue;
    }

    const kind = entity.frontmatter.kind ?? 'entity';
    const status = entity.frontmatter.status ?? 'active';
    const metaParts: string[] = [`- ${slug} (${kind} | ${status})`];

    if (entity.frontmatter.aliases && entity.frontmatter.aliases.length > 0) {
      metaParts.push(`aliases: ${entity.frontmatter.aliases.join(', ')}`);
    }
    if (entity.frontmatter.links && entity.frontmatter.links.length > 0) {
      const formattedLinks = entity.frontmatter.links.map((l) => {
        const s = extractEntitySlugFromRef(l);
        return s ? `[[${s}]]` : l;
      });
      metaParts.push(`links: ${formattedLinks.join(', ')}`);
    }
    if (entity.frontmatter.distinct_from && entity.frontmatter.distinct_from.length > 0) {
      metaParts.push(`distinct_from: ${entity.frontmatter.distinct_from.join(', ')}`);
    }

    lines.push(metaParts.join(' | '));

    const invTokens = countTokens(entity.invariantsRaw);
    const epochSort = toposortDag(
      entity.epochs.map((ep) => ({
        id: ep.id,
        after: ep.after,
        before: ep.before,
        parallelWith: ep.parallelWith,
        divergedFrom: ep.divergedFrom,
        data: ep,
      }))
    );
    const orderedEpochs = epochSort.ok ? epochSort.sorted : entity.epochs;
    const epochNames = orderedEpochs.map((e) => e.id);
    const epochChain = epochNames.length > 0 ? epochNames.join(' -> ') : 'none';
    lines.push(`  invariants(${invTokens}t) | epochs: ${epochChain}`);

    if (orderedEpochs.length > 0) {
      const sectionCosts: string[] = [];
      for (const ep of orderedEpochs) {
        const sectionNames = Object.keys(ep.sections);
        for (const secName of sectionNames) {
          const tok = countTokens(ep.sections[secName] ?? '');
          sectionCosts.push(`#${ep.id}/${secName}(${tok}t)`);
        }
      }
      if (sectionCosts.length > 0) {
        lines.push(`    ${sectionCosts.join(', ')}`);
      }
    }
  }

  const content = lines.join('\n') + '\n';
  writeTextNormalized(path.join(repoDir, 'entities', 'INDEX.md'), content);
  return {
    path: 'entities/INDEX.md',
    entityCount: slugs.length,
    content,
  };
}

export interface RebuildTimelineOptions {
  /**
   * Optional additional stage entity slugs/terms to scan against unit text,
   * or per-unit stage entity slugs keyed by unitId.
   */
  stageEntities?: Iterable<string> | Record<string, Iterable<string>>;
}

export interface RebuildTimelineResult {
  path: string;
  unitCount: number;
  content: string;
}

interface EntityTermMatcher {
  canonicalSlug: string;
  regex: RegExp;
}

const GENERIC_SINGLE_PROSE_TERMS = new Set([
  'world', 'setting', 'universe', 'magic', 'system', 'rule', 'rules',
  'law', 'laws', 'concept', 'theme', 'motif', 'metaphor', 'story',
  'arc', 'plot', 'timeline', 'meta', 'lore', 'background', 'overview',
  'power', 'powers', 'time', 'history',
]);

const ABSTRACT_OR_SETTING_KINDS = new Set([
  'setting', 'world', 'rule', 'concept', 'theme', 'motif', 'metaphor', 'meta', 'lore', 'system',
]);

function buildEntityMatchers(
  entities: Map<string, ParsedEntity>,
  extraStageSlugs: Iterable<string>
): { matchers: EntityTermMatcher[]; canonicalOf: (slug: string) => string } {
  const canonicalOf = (slug: string): string => {
    const resolved = resolveEntityChain(entities, slug);
    return resolved.ok ? resolved.entity.slug : slug;
  };

  const termsByCanonical = new Map<string, Set<string>>();

  const addTerm = (canonical: string, term: string, isGenericKind = false) => {
    const trimmed = term.trim();
    if (!trimmed) return;
    if (isGenericKind) {
      const isSingleWord = !/[\s_-]/.test(trimmed);
      if (isSingleWord && GENERIC_SINGLE_PROSE_TERMS.has(trimmed.toLowerCase())) return;
    }
    let set = termsByCanonical.get(canonical);
    if (!set) {
      set = new Set();
      termsByCanonical.set(canonical, set);
    }
    set.add(trimmed);
  };

  for (const [slug, entity] of entities) {
    const canonical = canonicalOf(slug);
    const canonicalKind = (entities.get(canonical)?.frontmatter.kind ?? entity.frontmatter.kind ?? '').trim().toLowerCase();
    const isGenericKind = ABSTRACT_OR_SETTING_KINDS.has(canonicalKind);
    if (entity.frontmatter.prose_match === 'wikilink_only') continue;
    addTerm(canonical, slug, isGenericKind);
    if (slug.includes('_')) {
      addTerm(canonical, slug.replace(/_/g, ' '), isGenericKind);
    }
    for (const alias of entity.frontmatter.aliases ?? []) {
      addTerm(canonical, alias, isGenericKind);
    }
  }

  for (const rawSlug of extraStageSlugs) {
    const clean = extractEntitySlugFromRef(rawSlug) ?? rawSlug.trim();
    if (!clean) continue;
    const canonical = canonicalOf(clean);
    const canonicalKind = (entities.get(canonical)?.frontmatter.kind ?? '').trim().toLowerCase();
    const isGenericKind = ABSTRACT_OR_SETTING_KINDS.has(canonicalKind);
    addTerm(canonical, clean, isGenericKind);
    if (clean.includes('_')) {
      addTerm(canonical, clean.replace(/_/g, ' '), isGenericKind);
    }
  }

  const matchers: EntityTermMatcher[] = [];
  for (const [canonicalSlug, terms] of termsByCanonical) {
    for (const term of terms) {
      const regex = new RegExp(`(?<![a-zA-Z0-9_])${escapeRegExp(term)}(?![a-zA-Z0-9_])`, 'i');
      matchers.push({ canonicalSlug, regex });
    }
  }

  return { matchers, canonicalOf };
}

function extractUnitEntities(
  unit: ParsedUnit,
  entities: Map<string, ParsedEntity>,
  matchers: EntityTermMatcher[],
  canonicalOf: (slug: string) => string,
  perUnitStageEntities: string[]
): string[] {
  const found = new Set<string>();
  const textToScan = unit.body;

  for (const m of matchers) {
    if (m.regex.test(textToScan)) {
      found.add(m.canonicalSlug);
    }
  }

  for (const wl of extractAllWikilinks(textToScan)) {
    const slug = extractEntitySlugFromRef(wl.target);
    if (slug && entities.has(slug)) {
      found.add(canonicalOf(slug));
    }
  }

  for (const st of perUnitStageEntities) {
    const slug = extractEntitySlugFromRef(st) ?? st.trim();
    if (slug) {
      found.add(canonicalOf(slug));
    }
  }

  return Array.from(found).sort((a, b) => a.localeCompare(b));
}

function isIterable(value: unknown): value is Iterable<string> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Iterable<string>)[Symbol.iterator] === 'function'
  );
}

/**
 * Rebuilds units/TIMELINE.md deterministically (zero LLM):
 * - Groups units by strand and ## Unanchored / Liminal
 * - Topologically sorts anchored units via relation (after/before/parallel_with)
 * - Deterministically extracts [entities] from unit body text against slugs + aliases
 *   (and optional stage entity set), following merged_into redirects.
 */
export function rebuildTimeline(
  repoDir: string,
  options: RebuildTimelineOptions = {}
): RebuildTimelineResult {
  const { entities } = loadEntities(repoDir);
  const { units } = loadUnits(repoDir, 'units');

  const globalStageTerms: string[] = [];
  let perUnitStageMap: Record<string, Iterable<string>> = {};

  if (options.stageEntities) {
    if (isIterable(options.stageEntities)) {
      for (const s of options.stageEntities) {
        globalStageTerms.push(s);
      }
    } else {
      perUnitStageMap = options.stageEntities;
      for (const list of Object.values(perUnitStageMap)) {
        for (const s of list) {
          globalStageTerms.push(s);
        }
      }
    }
  }

  const { matchers, canonicalOf } = buildEntityMatchers(entities, globalStageTerms);

  const isUnanchored = (u: ParsedUnit): boolean => {
    const strandLower = u.frontmatter.strand.trim().toLowerCase();
    return u.relations.unanchored || strandLower === 'unanchored' || strandLower === 'liminal';
  };

  const anchoredUnits = units.filter((u) => !isUnanchored(u));
  const unanchoredUnits = units.filter((u) => isUnanchored(u));

  const topo = toposortDag(
    anchoredUnits.map((u) => ({
      id: u.unitId,
      after: u.relations.after,
      before: u.relations.before,
      parallelWith: u.relations.parallelWith,
      data: u,
    }))
  );

  if (!topo.ok) {
    throw new Error(`Cannot rebuild TIMELINE.md: cycle detected in unit DAG (${topo.cycle.join(' -> ')})`);
  }

  const strandBuckets = new Map<string, ParsedUnit[]>();
  for (const unit of topo.sorted) {
    const strand = unit.frontmatter.strand || 'main';
    let list = strandBuckets.get(strand);
    if (!list) {
      list = [];
      strandBuckets.set(strand, list);
    }
    list.push(unit);
  }

  // Ensure 'main' strand appears first when present
  const strandNames = Array.from(strandBuckets.keys());
  strandNames.sort((a, b) => {
    if (a === 'main' && b !== 'main') return -1;
    if (b === 'main' && a !== 'main') return 1;
    return 0;
  });

  const formatUnitLine = (u: ParsedUnit): string => {
    const perUnit = perUnitStageMap[u.unitId] ? Array.from(perUnitStageMap[u.unitId]!) : [];
    const extracted = extractUnitEntities(u, entities, matchers, canonicalOf, perUnit);
    const timePart = u.frontmatter.time_label ? ` ("${u.frontmatter.time_label}")` : '';
    const entitiesPart = ` [${extracted.join(', ')}]`;
    return `- [${u.unitId}]${timePart}${entitiesPart} — ${u.frontmatter.meaning}`;
  };

  const lines: string[] = ['# Timeline', ''];

  for (const strand of strandNames) {
    lines.push(`## Strand: ${strand}`);
    for (const u of strandBuckets.get(strand)!) {
      if (u.frontmatter.chapter_title) {
        lines.push(`### ${u.frontmatter.chapter_title}`);
      }
      lines.push(formatUnitLine(u));
    }
    lines.push('');
  }

  if (unanchoredUnits.length > 0) {
    lines.push('## Unanchored / Liminal');
    for (const u of unanchoredUnits) {
      if (u.frontmatter.chapter_title) {
        lines.push(`### ${u.frontmatter.chapter_title}`);
      }
      lines.push(formatUnitLine(u));
    }
    lines.push('');
  }

  const content = lines.join('\n').trimEnd() + '\n';
  writeTextNormalized(path.join(repoDir, 'units', 'TIMELINE.md'), content);

  return {
    path: 'units/TIMELINE.md',
    unitCount: units.length,
    content,
  };
}
