import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import {
  EntityRecordSchema,
  evalTemporal,
  isEntityAvailableAtT0,
  PhaseNodeSchema,
  T0SpecSchema,
  TemporalRefSchema,
  type EntityRecord,
  type PhaseNode,
  type T0Spec,
  type TemporalRef,
  type TemporalStatus,
} from '@story-harness/shared';
import { readTextNormalized, writeTextNormalized } from '@story-harness/repo';

export interface SpanRunnerOptions {
  role: 'showrunner' | 'assistant';
  jsonSchema: Record<string, unknown>;
  temperature: number;
  maxTokens?: number;
  phase: string;
}

export interface SpanRunnerResult {
  content: string;
  finishReason?: string;
}

export interface SpanRunner {
  complete(system: string, user: string, options: SpanRunnerOptions): Promise<SpanRunnerResult>;
  concurrency(): Promise<number>;
  promptsDir: string;
  stateDir: string;
}

export interface ArchiveSectionInput {
  path: string;
  text: string;
}

const INDEX_CACHE_VERSION = 1;

const FlatTemporalSchema = z.object({
  kind: z.enum(['permanent', 'point', 'range', 'from', 'after', 'before', 'untimed']),
  phase: z.string().trim().min(1).nullable(),
  end_phase: z.string().trim().min(1).nullable(),
});

const ClassifySchema = z.object({
  section_kind: z.enum(['canon', 'mixed', 'brainstorm_only', 'revision', 'meta']),
  summary: z.string().trim().default(''),
  phases_seen: z.array(z.string().trim().min(1)).default([]),
  entities_seen: z
    .array(
      z.object({
        slug: z.string().trim().min(1),
        name: z.string().trim().min(1),
        role: z.enum(['actor', 'faction', 'setting', 'rule', 'item', 'concept']),
      })
    )
    .default([]),
});

const AliasPairSchema = z.object({ from: z.string().trim().min(1), to: z.string().trim().min(1) });

const RegistrySchema = z.object({
  phases: z.array(PhaseNodeSchema).default([]),
  phase_aliases: z.array(AliasPairSchema).default([]),
  entities: z
    .array(
      z.object({
        slug: z.string().trim().min(1),
        name: z.string().trim().min(1),
        aliases: z.array(z.string().trim().min(1)).default([]),
        role: z.enum(['actor', 'faction', 'setting', 'rule', 'item', 'concept']),
        prose_match: z.enum(['name_and_aliases', 'wikilink_only']),
      })
    )
    .default([]),
  slug_aliases: z.array(AliasPairSchema).default([]),
});

const RawSpanSchema = z.object({
  start_line: z.number().int().positive(),
  end_line: z.number().int().positive(),
  entities: z.array(z.string().trim().min(1)).default([]),
  access: z.enum(['fact', 'belief', 'secret', 'author_rule', 'open_question']),
  holder: z.string().trim().min(1).nullable().default(null),
  known_by: z.array(z.string().trim().min(1)).default([]),
  hidden_from: z.array(z.string().trim().min(1)).default([]),
  tier: z.enum(['spine', 'texture']).default('spine'),
  temporal: FlatTemporalSchema,
});

const IndexSectionSchema = z.object({
  spans: z.array(RawSpanSchema).default([]),
});

const IntroductionsSchema = z.object({
  introductions: z
    .array(
      z.object({
        slug: z.string().trim().min(1),
        introduced: FlatTemporalSchema,
      })
    )
    .default([]),
});

const T0SelectionSchema = z.object({
  phase_id: z.string().trim().min(1).nullable(),
  branch: z.string().trim().min(1).nullable(),
  premise_overrides: z.array(z.string().trim().min(1)).default([]),
  core_premise: z.string().trim().min(1),
  primary_conflicts: z.array(z.string().trim().min(1)).default([]),
  established_prior_state: z.string().trim().min(1),
  active_right_now: z.string().trim().min(1),
  deferred_future: z.string().trim().min(1),
  immutable_boundaries: z.array(z.string().trim().min(1)).default([]),
  style_directives: z.array(z.string().trim().min(1)).default([]),
});

export type T0Selection = z.infer<typeof T0SelectionSchema>;

export const SpanRecordSchema = z.object({
  id: z.string().trim().min(1),
  section_path: z.string().trim().min(1),
  start_line: z.number().int().positive(),
  end_line: z.number().int().positive(),
  entities: z.array(z.string().trim().min(1)),
  access: z.enum(['fact', 'belief', 'secret', 'author_rule', 'open_question']),
  holder: z.string().trim().min(1).nullable(),
  known_by: z.array(z.string().trim().min(1)),
  hidden_from: z.array(z.string().trim().min(1)),
  tier: z.enum(['spine', 'texture']),
  temporal: TemporalRefSchema,
});

export type SpanRecord = z.infer<typeof SpanRecordSchema>;

export interface SourceSpanIndex {
  version: 1;
  archive_sha256: string;
  section_summaries: Array<{ path: string; kind: string; summary: string }>;
  brainstorm_sections: string[];
  revision_sections: string[];
  phases: PhaseNode[];
  entities: EntityRecord[];
  spans: SpanRecord[];
  uncovered_fallback_count: number;
}

const FLAT_TEMPORAL_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'phase', 'end_phase'],
  properties: {
    kind: { type: 'string', enum: ['permanent', 'point', 'range', 'from', 'after', 'before', 'untimed'] },
    phase: { type: ['string', 'null'] },
    end_phase: { type: ['string', 'null'] },
  },
};

const ALIAS_ARRAY_JSON_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['from', 'to'],
    properties: { from: { type: 'string' }, to: { type: 'string' } },
  },
};

const CLASSIFY_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['section_kind', 'summary', 'phases_seen', 'entities_seen'],
  properties: {
    section_kind: { type: 'string', enum: ['canon', 'mixed', 'brainstorm_only', 'revision', 'meta'] },
    summary: { type: 'string' },
    phases_seen: { type: 'array', items: { type: 'string' } },
    entities_seen: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['slug', 'name', 'role'],
        properties: {
          slug: { type: 'string' },
          name: { type: 'string' },
          role: { type: 'string', enum: ['actor', 'faction', 'setting', 'rule', 'item', 'concept'] },
        },
      },
    },
  },
};

const INDEX_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['spans'],
  properties: {
    spans: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'start_line',
          'end_line',
          'entities',
          'access',
          'holder',
          'known_by',
          'hidden_from',
          'tier',
          'temporal',
        ],
        properties: {
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
          entities: { type: 'array', items: { type: 'string' } },
          access: { type: 'string', enum: ['fact', 'belief', 'secret', 'author_rule', 'open_question'] },
          holder: { type: ['string', 'null'] },
          known_by: { type: 'array', items: { type: 'string' } },
          hidden_from: { type: 'array', items: { type: 'string' } },
          tier: { type: 'string', enum: ['spine', 'texture'] },
          temporal: FLAT_TEMPORAL_JSON_SCHEMA,
        },
      },
    },
  },
};

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function loadPrompt(promptsDir: string, file: string): string {
  return readTextNormalized(path.join(promptsDir, file));
}

function formatTemporal(ref: TemporalRef): string {
  if (ref.kind === 'permanent') return 'permanent';
  if (ref.kind === 'untimed') return 'untimed';
  if (ref.kind === 'range') return `range:${ref.start_phase_id}..${ref.end_phase_id}`;
  return `${ref.kind}:${ref.phase_id}`;
}

function toTemporalRef(
  flat: z.infer<typeof FlatTemporalSchema>,
  mapPhase: (raw: string | null) => string | null
): TemporalRef {
  if (flat.kind === 'permanent') return { kind: 'permanent' };
  if (flat.kind === 'untimed') return { kind: 'untimed' };
  const p1 = mapPhase(flat.phase);
  if (!p1) return { kind: 'untimed' };
  if (flat.kind === 'range') {
    const p2 = mapPhase(flat.end_phase);
    return p2 ? { kind: 'range', start_phase_id: p1, end_phase_id: p2 } : { kind: 'untimed' };
  }
  return { kind: flat.kind, phase_id: p1 };
}

export function numberLines(text: string): { lines: string[]; numbered: string; contentLineNumbers: number[] } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const contentLineNumbers: number[] = [];
  const numbered = lines
    .map((line, idx) => {
      const n = idx + 1;
      const trimmed = line.trim();
      if (trimmed && trimmed !== '---' && !/^#{1,6}\s+/.test(trimmed)) {
        contentLineNumbers.push(n);
      }
      return `L${n}: ${line}`;
    })
    .join('\n');
  return { lines, numbered, contentLineNumbers };
}

export function findUncoveredLines(
  contentLineNumbers: number[],
  spans: Array<{ start_line: number; end_line: number }>
): number[] {
  const covered = new Set<number>();
  for (const s of spans) {
    for (let i = s.start_line; i <= s.end_line; i++) covered.add(i);
  }
  return contentLineNumbers.filter((n) => !covered.has(n));
}

export function groupContiguousLines(nums: number[]): Array<[number, number]> {
  if (nums.length === 0) return [];
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  let start = sorted[0]!;
  let prev = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const n = sorted[i]!;
    if (n === prev + 1) {
      prev = n;
    } else {
      ranges.push([start, prev]);
      start = n;
      prev = n;
    }
  }
  ranges.push([start, prev]);
  return ranges;
}

export function sliceSpanText(lines: string[], startLine: number, endLine: number): string {
  const lo = Math.max(1, Math.min(startLine, endLine));
  const hi = Math.min(lines.length, Math.max(startLine, endLine));
  return lines
    .slice(lo - 1, hi)
    .join('\n')
    .trim();
}

async function runPool<T, R>(
  items: T[],
  maxActive: number,
  worker: (item: T, role: 'showrunner' | 'assistant') => Promise<R>
): Promise<R[]> {
  const results: Array<{ idx: number; value: R }> = [];
  let cursor = 0;
  const count = Math.min(maxActive, items.length);
  await Promise.all(
    Array.from({ length: count }, async (_, workerIdx) => {
      const role: 'showrunner' | 'assistant' = workerIdx % 2 === 0 ? 'assistant' : 'showrunner';
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        const value = await worker(items[idx]!, role);
        results.push({ idx, value });
      }
    })
  );
  results.sort((a, b) => a.idx - b.idx);
  return results.map((r) => r.value);
}

function clampSpans(spans: z.infer<typeof RawSpanSchema>[], lineCount: number): z.infer<typeof RawSpanSchema>[] {
  const out: z.infer<typeof RawSpanSchema>[] = [];
  for (const s of spans) {
    const lo = Math.min(s.start_line, s.end_line);
    const hi = Math.max(s.start_line, s.end_line);
    if (hi < 1 || lo > lineCount) continue;
    out.push({
      ...s,
      start_line: Math.max(1, lo),
      end_line: Math.min(lineCount, hi),
    });
  }
  return out;
}

export async function buildSourceSpanIndex(
  runner: SpanRunner,
  sections: ArchiveSectionInput[]
): Promise<SourceSpanIndex> {
  const activeSections = sections.filter((s) => s.text.trim().length > 0);
  const archiveSha = sha256(activeSections.map((s) => `${s.path}\n${s.text}`).join('\n---\n'));
  const classifyPrompt = loadPrompt(runner.promptsDir, 'source_span_classify.md');
  const registryPrompt = loadPrompt(runner.promptsDir, 'source_span_registry.md');
  const indexPrompt = loadPrompt(runner.promptsDir, 'source_span_index.md');
  const introPrompt = loadPrompt(runner.promptsDir, 'source_entity_introductions.md');

  const cachePath = path.join(
    runner.stateDir,
    'archive-ir',
    `span_index_${sha256(`${INDEX_CACHE_VERSION}:${archiveSha}:${classifyPrompt}:${registryPrompt}:${indexPrompt}:${introPrompt}`).slice(0, 16)}.json`
  );
  if (fs.existsSync(cachePath)) {
    return JSON.parse(readTextNormalized(cachePath)) as SourceSpanIndex;
  }

  const maxActive = Math.min(2, Math.max(1, await runner.concurrency()));
  const numberedByPath = new Map(activeSections.map((s) => [s.path, numberLines(s.text)]));

  // Step 1: Cheap full-text classification (2 slots)
  const classifications = await runPool(activeSections, maxActive, async (sec, role) => {
    const num = numberedByPath.get(sec.path)!;
    const clsCache = path.join(
      runner.stateDir,
      'archive-ir',
      `scls_${sha256(`${INDEX_CACHE_VERSION}:${sec.path}:${sec.text}:${classifyPrompt}`).slice(0, 16)}.json`
    );
    if (fs.existsSync(clsCache)) {
      const parsed = ClassifySchema.safeParse(JSON.parse(readTextNormalized(clsCache)));
      if (parsed.success) return parsed.data;
    }
    const res = await runner.complete(classifyPrompt, `Source Section (${sec.path}):\n\n${num.numbered}`, {
      role,
      jsonSchema: CLASSIFY_JSON_SCHEMA,
      temperature: 0.1,
      maxTokens: 768,
      phase: `span_classify_${path.basename(sec.path, '.md')}`,
    });
    const parsed = ClassifySchema.parse(JSON.parse(res.content));
    fs.mkdirSync(path.dirname(clsCache), { recursive: true });
    writeTextNormalized(clsCache, `${JSON.stringify(parsed, null, 2)}\n`);
    return parsed;
  });

  const brainstormSections: string[] = [];
  const revisionSections: string[] = [];
  const sectionSummaries: SourceSpanIndex['section_summaries'] = [];
  const indexTargets: Array<{ section: ArchiveSectionInput; kind: 'canon' | 'mixed' }> = [];
  const phaseSet = new Set<string>();
  const entityMap = new Map<string, { slug: string; name: string; role: string }>();

  for (let i = 0; i < activeSections.length; i++) {
    const sec = activeSections[i]!;
    const cls = classifications[i]!;
    sectionSummaries.push({ path: sec.path, kind: cls.section_kind, summary: cls.summary });
    if (cls.section_kind === 'brainstorm_only') {
      brainstormSections.push(sec.path);
      continue;
    }
    if (cls.section_kind === 'revision') {
      // Keep revision notes verbatim as a high-precedence overlay instead of paraphrasing.
      revisionSections.push(sec.path);
      for (const p of cls.phases_seen) phaseSet.add(p.trim());
      continue;
    }
    if (cls.section_kind === 'meta') continue;

    indexTargets.push({ section: sec, kind: cls.section_kind });
    for (const p of cls.phases_seen) phaseSet.add(p.trim());
    for (const e of cls.entities_seen) {
      const key = `${e.slug.trim().toLowerCase()}::${e.role}`;
      if (!entityMap.has(key)) entityMap.set(key, { slug: e.slug.trim(), name: e.name.trim(), role: e.role });
    }
  }

  // Step 2: Canonical phase & entity registry (deduped input, zero identity aliases)
  const regRes = await runner.complete(
    registryPrompt,
    `Phases Seen:\n${JSON.stringify([...phaseSet])}\n\nEntities Seen:\n${JSON.stringify([...entityMap.values()])}`,
    {
      role: 'showrunner',
      temperature: 0.1,
      maxTokens: 4096,
      phase: 'span_registry',
      jsonSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['phases', 'phase_aliases', 'entities', 'slug_aliases'],
        properties: {
          phases: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'label', 'order'],
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                order: { type: 'integer' },
                parents: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          phase_aliases: ALIAS_ARRAY_JSON_SCHEMA,
          entities: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['slug', 'name', 'aliases', 'role', 'prose_match'],
              properties: {
                slug: { type: 'string' },
                name: { type: 'string' },
                aliases: { type: 'array', items: { type: 'string' } },
                role: { type: 'string', enum: ['actor', 'faction', 'setting', 'rule', 'item', 'concept'] },
                prose_match: { type: 'string', enum: ['name_and_aliases', 'wikilink_only'] },
              },
            },
          },
          slug_aliases: ALIAS_ARRAY_JSON_SCHEMA,
        },
      },
    }
  );
  const reg = RegistrySchema.parse(JSON.parse(regRes.content));

  const canonicalPhaseIds = new Set(reg.phases.map((p) => p.id));
  const phaseAliasMap = new Map<string, string>(
    reg.phase_aliases
      .filter((p) => p.from.toLowerCase() !== p.to.toLowerCase())
      .map((p) => [p.from.toLowerCase(), p.to])
  );
  for (const p of reg.phases) {
    phaseAliasMap.set(p.id.toLowerCase(), p.id);
    phaseAliasMap.set(p.label.toLowerCase(), p.id);
  }
  const mapPhase = (raw: string | null): string | null => {
    if (!raw) return null;
    const mapped = phaseAliasMap.get(raw.trim().toLowerCase());
    return mapped && canonicalPhaseIds.has(mapped) ? mapped : null;
  };

  const slugAliasMap = new Map<string, string>(
    reg.slug_aliases
      .filter((s) => s.from.toLowerCase() !== s.to.toLowerCase())
      .map((s) => [s.from.toLowerCase(), s.to])
  );
  for (const e of reg.entities) {
    slugAliasMap.set(e.slug.toLowerCase(), e.slug);
    slugAliasMap.set(e.name.trim().toLowerCase(), e.slug);
    for (const a of e.aliases) slugAliasMap.set(a.trim().toLowerCase(), e.slug);
  }
  const mapSlug = (raw: string): string => {
    const key = raw.trim().toLowerCase();
    return slugAliasMap.get(key) ?? (key.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'misc');
  };

  const registrySummary = [
    `Canonical Phases:\n${reg.phases.map((p) => `- ${p.id}: ${p.label}`).join('\n') || '(none)'}`,
    `Canonical Entities:\n${reg.entities.map((e) => `- ${e.slug} (${e.name}, ${e.role})`).join('\n')}`,
  ].join('\n\n');

  // Step 3: Verbatim span indexing with deterministic line-coverage proof (2 slots)
  let seq = 1;
  let uncoveredFallbackCount = 0;
  const nextId = () => `sp_${String(seq++).padStart(3, '0')}`;

  const indexedLists = await runPool(indexTargets, maxActive, async (item, role) => {
    const num = numberedByPath.get(item.section.path)!;
    const idxCache = path.join(
      runner.stateDir,
      'archive-ir',
      `sidx_${sha256(`${INDEX_CACHE_VERSION}:${item.section.path}:${item.section.text}:${registrySummary}:${indexPrompt}`).slice(0, 16)}.json`
    );
    let rawSpans: z.infer<typeof RawSpanSchema>[];
    if (fs.existsSync(idxCache)) {
      rawSpans = IndexSectionSchema.parse(JSON.parse(readTextNormalized(idxCache))).spans;
    } else {
      const res = await runner.complete(
        indexPrompt,
        [registrySummary, `Section Kind: ${item.kind}`, `Source Section (${item.section.path}):\n\n${num.numbered}`].join('\n\n'),
        {
          role,
          jsonSchema: INDEX_JSON_SCHEMA,
          temperature: 0.1,
          maxTokens: 8192,
          phase: `span_index_${path.basename(item.section.path, '.md')}`,
        }
      );
      rawSpans = clampSpans(IndexSectionSchema.parse(JSON.parse(res.content)).spans, num.lines.length);

      // Deterministic coverage check: retry once ONLY for uncovered content lines.
      const uncovered = findUncoveredLines(num.contentLineNumbers, rawSpans);
      if (uncovered.length > 0) {
        const subset = uncovered.map((n) => `L${n}: ${num.lines[n - 1]!}`).join('\n');
        const retryRes = await runner.complete(
          indexPrompt,
          [
            registrySummary,
            `These lines from ${item.section.path} were not covered by any span. Index ONLY these lines:`,
            subset,
          ].join('\n\n'),
          {
            role,
            jsonSchema: INDEX_JSON_SCHEMA,
            temperature: 0.1,
            maxTokens: 8192,
            phase: `span_index_retry_${path.basename(item.section.path, '.md')}`,
          }
        );
        rawSpans.push(...clampSpans(IndexSectionSchema.parse(JSON.parse(retryRes.content)).spans, num.lines.length));
      }

      fs.mkdirSync(path.dirname(idxCache), { recursive: true });
      writeTextNormalized(idxCache, `${JSON.stringify({ spans: rawSpans }, null, 2)}\n`);
    }

    // Any line still uncovered fails closed verbatim as `untimed` -> Showrunner Vault (0% loss!).
    const stillUncovered = findUncoveredLines(num.contentLineNumbers, rawSpans);
    const sectionFallbackEntity = mapSlug(path.basename(item.section.path, '.md').replace(/^\d+_/, ''));
    const finalized: SpanRecord[] = rawSpans.map((s) =>
      SpanRecordSchema.parse({
        id: nextId(),
        section_path: item.section.path,
        start_line: s.start_line,
        end_line: s.end_line,
        entities: s.entities.length > 0 ? [...new Set(s.entities.map(mapSlug))] : [sectionFallbackEntity],
        access: s.access,
        holder: s.holder ? mapSlug(s.holder) : null,
        known_by: [...new Set(s.known_by.map(mapSlug))],
        hidden_from: [...new Set(s.hidden_from.map(mapSlug))],
        tier: s.tier,
        temporal: toTemporalRef(s.temporal, mapPhase),
      })
    );

    for (const [lo, hi] of groupContiguousLines(stillUncovered)) {
      uncoveredFallbackCount++;
      finalized.push(
        SpanRecordSchema.parse({
          id: nextId(),
          section_path: item.section.path,
          start_line: lo,
          end_line: hi,
          entities: [sectionFallbackEntity],
          access: 'fact',
          holder: null,
          known_by: [],
          hidden_from: [],
          tier: 'spine',
          temporal: { kind: 'untimed' },
        })
      );
    }

    return finalized;
  });

  const spans = indexedLists.flat();

  // Step 4: Determine entity introduction timing from actual verbatim spans
  const entitiesWithSpans = reg.entities
    .map((e) => {
      const matched = spans.filter((s) => s.access !== 'open_question' && s.access !== 'author_rule' && s.entities.includes(e.slug));
      const claims = matched.map((s) => {
        const lines = numberedByPath.get(s.section_path)?.lines ?? [];
        return `[${formatTemporal(s.temporal)} | ${s.access}] ${sliceSpanText(lines, s.start_line, s.end_line).slice(0, 240)}`;
      });
      return { slug: e.slug, name: e.name, role: e.role, claims };
    })
    .filter((e) => e.claims.length > 0);

  const introBySlug = new Map<string, TemporalRef>();
  if (entitiesWithSpans.length > 0) {
    const introRes = await runner.complete(
      introPrompt,
      [
        `Canonical Phases:\n${reg.phases.map((p) => `- ${p.id}: ${p.label}`).join('\n') || '(none)'}`,
        `Entities and Verbatim Spans:\n${JSON.stringify(entitiesWithSpans, null, 2)}`,
      ].join('\n\n'),
      {
        role: 'showrunner',
        temperature: 0.1,
        maxTokens: 1536,
        phase: 'span_entity_introductions',
        jsonSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['introductions'],
          properties: {
            introductions: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['slug', 'introduced'],
                properties: {
                  slug: { type: 'string' },
                  introduced: FLAT_TEMPORAL_JSON_SCHEMA,
                },
              },
            },
          },
        },
      }
    );
    const parsedIntros = IntroductionsSchema.parse(JSON.parse(introRes.content)).introductions;
    for (const item of parsedIntros) {
      const ref = toTemporalRef(item.introduced, mapPhase);
      if (ref.kind !== 'permanent') introBySlug.set(item.slug, ref);
    }
  }

  const entities: EntityRecord[] = reg.entities.map((e) =>
    EntityRecordSchema.parse({
      slug: e.slug,
      name: e.name,
      aliases: e.aliases,
      role: e.role,
      prose_match: e.prose_match,
      introduced: introBySlug.get(e.slug) ?? null,
    })
  );

  const result: SourceSpanIndex = {
    version: 1,
    archive_sha256: archiveSha,
    section_summaries: sectionSummaries,
    brainstorm_sections: brainstormSections,
    revision_sections: revisionSections,
    phases: reg.phases,
    entities,
    spans,
    uncovered_fallback_count: uncoveredFallbackCount,
  };

  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  writeTextNormalized(cachePath, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

export async function selectT0FromSpanIndex(
  runner: SpanRunner,
  index: SourceSpanIndex,
  sections: ArchiveSectionInput[],
  premise: string,
  explicitPhaseId?: string | null
): Promise<{ t0: T0Spec; selection: T0Selection }> {
  const prompt = loadPrompt(runner.promptsDir, 't0_select.md');
  const secByPath = new Map(sections.map((s) => [s.path, s.text]));
  const revisionText = index.revision_sections.map((p) => `### ${p}\n${(secByPath.get(p) ?? '').trim()}`).join('\n\n');
  const summaries = index.section_summaries
    .filter((s) => s.kind !== 'brainstorm_only' && s.kind !== 'meta')
    .map((s) => `- ${s.path} (${s.kind}): ${s.summary}`)
    .join('\n');

  const user = [
    `User Premise:\n${premise}`,
    explicitPhaseId ? `explicit_t0_phase_id: ${explicitPhaseId}` : 'explicit_t0_phase_id: null',
    `Phases:\n${JSON.stringify(index.phases, null, 2)}`,
    `Entities:\n${JSON.stringify(index.entities.map((e) => ({ slug: e.slug, name: e.name, role: e.role, introduced: e.introduced })))}`,
    `Section Summaries:\n${summaries}`,
    revisionText ? `Revision Notes (Highest Precedence):\n${revisionText}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const res = await runner.complete(prompt, user, {
    role: 'showrunner',
    temperature: 0.1,
    maxTokens: 1536,
    phase: 't0_select',
    jsonSchema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'phase_id',
        'branch',
        'premise_overrides',
        'core_premise',
        'primary_conflicts',
        'established_prior_state',
        'active_right_now',
        'deferred_future',
        'immutable_boundaries',
        'style_directives',
      ],
      properties: {
        phase_id: { type: ['string', 'null'] },
        branch: { type: ['string', 'null'] },
        premise_overrides: { type: 'array', items: { type: 'string' } },
        core_premise: { type: 'string' },
        primary_conflicts: { type: 'array', items: { type: 'string' } },
        established_prior_state: { type: 'string' },
        active_right_now: { type: 'string' },
        deferred_future: { type: 'string' },
        immutable_boundaries: { type: 'array', items: { type: 'string' } },
        style_directives: { type: 'array', items: { type: 'string' } },
      },
    },
  });

  const selection = T0SelectionSchema.parse(JSON.parse(res.content));
  const t0 = T0SpecSchema.parse({
    phase_id: explicitPhaseId ?? selection.phase_id,
    branch: selection.branch,
    premise,
    premise_overrides: selection.premise_overrides,
    selected_by: explicitPhaseId ? 'user' : 'auto_baseline',
  });
  return { t0, selection };
}

function vaultStatusTag(status: TemporalStatus, access: 'belief' | 'secret'): string {
  if (status === 'future') return access === 'belief' ? '[future - not yet held at T0] ' : '[future - not yet true/known at T0] ';
  if (status === 'ambiguous') return '[timing unverified relative to T0] ';
  if (status === 'prior') return '[prior - may no longer hold at T0] ';
  return '';
}

function formatVerbatimEntry(text: string, prefix: string, cite: string, isTexture: boolean): string {
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 1) {
    const body = lines[0]!.replace(/^[-*]\s+/, '');
    return `- ${prefix}${body}${isTexture ? ' <!-- tier:B -->' : ''} <!-- ${cite} -->`;
  }
  return [`- ${prefix}${lines[0]!.replace(/^[-*]\s+/, '')}${isTexture ? ' <!-- tier:B -->' : ''} <!-- ${cite} -->`, ...lines.slice(1).map((l) => `  ${l}`)].join('\n');
}

function isStructuralLabelLine(verbatim: string): boolean {
  const lines = verbatim.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1) return false;
  const line = lines[0]!;
  if (line === '---' || /^#{1,6}\s+/.test(line)) return true;
  return /^\*\*[^*\n]+\*\*:?$/.test(line);
}

export function materializeSpanIndexToRepo(
  repoDir: string,
  index: SourceSpanIndex,
  sections: ArchiveSectionInput[],
  t0: T0Spec,
  selection: T0Selection
): {
  lockedEntities: string[];
  warnings: string[];
} {
  const secByPath = new Map(sections.map((s) => [s.path, s.text.replace(/\r\n/g, '\n').split('\n')]));
  const warnings: string[] = [];

  const entityBySlug = new Map(index.entities.map((e) => [e.slug, e]));
  const buckets = new Map<
    string,
    {
      entity: EntityRecord;
      available: boolean;
      invariants: string[];
      stage: string[];
      showrunner: string[];
      hasSpineInvariant: boolean;
      hasSpineStage: boolean;
      sources: Set<string>;
    }
  >();

  const getBucket = (slug: string) => {
    const existing = buckets.get(slug);
    if (existing) return existing;
    const entity: EntityRecord = entityBySlug.get(slug) ?? {
      slug,
      name: slug,
      aliases: [],
      role: 'concept',
      prose_match: 'wikilink_only',
      introduced: null,
    };
    const created = {
      entity,
      available: isEntityAvailableAtT0(entity, t0.phase_id, index.phases),
      invariants: [],
      stage: [],
      showrunner: [],
      hasSpineInvariant: false,
      hasSpineStage: false,
      sources: new Set<string>(),
    };
    buckets.set(slug, created);
    return created;
  };

  const ACCESS_RANK: Record<'fact' | 'belief' | 'secret', number> = {
    fact: 1,
    belief: 2,
    secret: 3,
  };
  const STATUS_RANK: Record<TemporalStatus, number> = {
    excluded: 0,
    permanent: 1,
    active: 2,
    prior: 3,
    ambiguous: 4,
    future: 5,
  };

  interface JoinedLineSpan {
    section_path: string;
    start_line: number;
    end_line: number;
    entities: Set<string>;
    access: 'fact' | 'belief' | 'secret';
    holders: Set<string>;
    known_by: Set<string>;
    hidden_from: Set<string>;
    tier: 'spine' | 'texture';
    status: TemporalStatus;
  }

  const authorRuleEntries: string[] = [];
  const openQuestionEntries: string[] = [];
  const seenAuthorRuleCites = new Set<string>();
  const seenOpenCites = new Set<string>();
  const joinedByLine = new Map<string, JoinedLineSpan>();
  const knownEntitySlugs = new Set(index.entities.map((e) => e.slug));

  for (const span of index.spans) {
    const lines = secByPath.get(span.section_path);
    if (!lines) continue;
    const verbatim = sliceSpanText(lines, span.start_line, span.end_line);
    if (!verbatim || isStructuralLabelLine(verbatim)) continue;
    const cite = `${path.basename(span.section_path)}:L${span.start_line}-L${span.end_line}`;

    if (span.access === 'open_question') {
      if (!seenOpenCites.has(cite)) {
        seenOpenCites.add(cite);
        openQuestionEntries.push(formatVerbatimEntry(verbatim, '', cite, false));
      }
      continue;
    }
    if (span.access === 'author_rule') {
      if (!seenAuthorRuleCites.has(cite)) {
        seenAuthorRuleCites.add(cite);
        authorRuleEntries.push(formatVerbatimEntry(verbatim, '', cite, false));
      }
      continue;
    }

    const status = evalTemporal(span.temporal, t0.phase_id, index.phases);
    const lineKey = `${span.section_path}:L${span.start_line}-L${span.end_line}`;
    let entry = joinedByLine.get(lineKey);
    if (!entry) {
      entry = {
        section_path: span.section_path,
        start_line: span.start_line,
        end_line: span.end_line,
        entities: new Set(),
        access: span.access,
        holders: new Set(),
        known_by: new Set(),
        hidden_from: new Set(),
        tier: span.tier,
        status,
      };
      joinedByLine.set(lineKey, entry);
    } else {
      if (ACCESS_RANK[span.access] > ACCESS_RANK[entry.access]) entry.access = span.access;
      if (STATUS_RANK[status] > STATUS_RANK[entry.status]) entry.status = status;
      if (span.tier === 'spine') entry.tier = 'spine';
    }

    for (const slug of span.entities) {
      // Avoid creating synthetic filename-only stubs for unmapped spans.
      if (knownEntitySlugs.has(slug)) entry.entities.add(slug);
    }
    if (span.holder) entry.holders.add(span.holder);
    for (const k of span.known_by) entry.known_by.add(k);
    for (const h of span.hidden_from) entry.hidden_from.add(h);
  }

  for (const entry of joinedByLine.values()) {
    if (entry.status === 'excluded') continue;
    const lines = secByPath.get(entry.section_path);
    if (!lines) continue;
    const verbatim = sliceSpanText(lines, entry.start_line, entry.end_line);
    if (!verbatim) continue;
    const cite = `${path.basename(entry.section_path)}:L${entry.start_line}-L${entry.end_line}`;
    const targets = entry.entities.size > 0 ? [...entry.entities] : ['unassigned'];

    for (const slug of targets) {
      const bucket = getBucket(slug);
      bucket.sources.add(entry.section_path);

      if (entry.access === 'belief') {
        const holderText = [...entry.holders].join(', ') || 'unknown';
        const prefix = `[BELIEF: ${holderText}] ${vaultStatusTag(entry.status, 'belief')}`;
        bucket.showrunner.push(formatVerbatimEntry(verbatim, prefix, cite, false));
        continue;
      }
      if (entry.access === 'secret') {
        const knownList = entry.known_by.size > 0 ? [...entry.known_by] : [...entry.holders];
        const knownSet = new Set(knownList.map((k) => k.toLowerCase()));
        const overlap = [...entry.hidden_from].filter((h) => knownSet.has(h.toLowerCase()));
        if (overlap.length > 0) {
          warnings.push(`Secret knowledge conflict on ${slug} (${cite}): ${overlap.join(', ')} in both known_by and hidden_from.`);
        }
        const conflictTag = overlap.length > 0 ? `[knowledge conflict: ${overlap.join(', ')}] ` : '';
        const prefix = `[SECRET: ${knownList.join(', ') || 'unknown'}] ${conflictTag}${vaultStatusTag(entry.status, 'secret')}`;
        bucket.showrunner.push(formatVerbatimEntry(verbatim, prefix, cite, false));
        continue;
      }

      const isTexture = entry.tier === 'texture';
      if (entry.status === 'permanent') {
        bucket.invariants.push(formatVerbatimEntry(verbatim, '', cite, isTexture));
        if (!isTexture) bucket.hasSpineInvariant = true;
      } else if (entry.status === 'prior' || entry.status === 'active') {
        bucket.stage.push(formatVerbatimEntry(verbatim, '', cite, isTexture));
        if (!isTexture) bucket.hasSpineStage = true;
      } else {
        bucket.showrunner.push(formatVerbatimEntry(verbatim, `[${entry.status}] `, cite, false));
      }
    }
  }

  fs.mkdirSync(path.join(repoDir, 'entities'), { recursive: true });
  const showrunnerLinks: string[] = [];
  const stageLinks: string[] = [];
  const lockedEntities: string[] = [];

  for (const bucket of buckets.values()) {
    const hasAny = bucket.invariants.length + bucket.stage.length + bucket.showrunner.length > 0;
    if (!hasAny) continue;
    if (!bucket.available) lockedEntities.push(bucket.entity.slug);

    const sources = [...bucket.sources];
    const frontmatter = [
      '---',
      `kind: ${bucket.entity.role}`,
      'status: active',
      `prose_match: ${bucket.entity.prose_match}`,
      `aliases: ${JSON.stringify(bucket.entity.aliases)}`,
      'links: []',
      ...(sources[0] ? [`source: ${JSON.stringify(`[[${sources[0]}]]`)}`] : []),
      ...(sources.length > 0 ? [`sources: ${JSON.stringify(sources.map((s) => `[[${s}]]`))}`] : []),
      '---',
    ];

    const md = [
      ...frontmatter,
      '',
      '## Invariants',
      ...(bucket.invariants.length > 0 ? bucket.invariants : ['']),
      '',
      '## Epoch: main',
      '### Showrunner',
      ...(bucket.showrunner.length > 0 ? bucket.showrunner : ['']),
      '',
      '### Stage',
      ...(bucket.stage.length > 0 ? bucket.stage : ['']),
      '',
    ].join('\n');

    writeTextNormalized(path.join(repoDir, 'entities', `${bucket.entity.slug}.md`), md);

    const file = `entities/${bucket.entity.slug}.md`;
    if (bucket.hasSpineInvariant) showrunnerLinks.push(`- [[${file}#Invariants]]`);
    if (bucket.showrunner.length > 0) showrunnerLinks.push(`- [[${file}#main/Showrunner]]`);
    if (bucket.hasSpineStage) showrunnerLinks.push(`- [[${file}#main/Stage]]`);

    if (!bucket.available) continue;
    if (bucket.invariants.length > 0) stageLinks.push(`- [[${file}#Invariants]]`);
    if (bucket.stage.length > 0) stageLinks.push(`- [[${file}#main/Stage]]`);
  }

  // Revision overlay linked verbatim on Showrunner desk (highest precedence!)
  for (const revPath of index.revision_sections) {
    showrunnerLinks.push(`- [[${revPath}]]`);
  }

  if (index.brainstorm_sections.length > 0 || openQuestionEntries.length > 0) {
    const lines = [
      '# Brainstorm & Open Questions (Non-Canon)',
      '',
      ...index.brainstorm_sections.map((p) => `## Quarantined Section: ${p}\n\n${(secByPath.get(p) ?? []).join('\n').trim()}\n`),
      ...(openQuestionEntries.length > 0 ? ['## Unconfirmed Items From Mixed Sections', '', ...openQuestionEntries, ''] : []),
    ];
    writeTextNormalized(path.join(repoDir, 'brainstorm.md'), `${lines.join('\n').trim()}\n`);
  }

  const revisionOverlay = index.revision_sections
    .map((p) => `### ${p}\n${(secByPath.get(p) ?? []).join('\n').trim()}`)
    .join('\n\n');

  const intentDoc = [
    '## T0',
    '### Established Prior State',
    selection.established_prior_state,
    '',
    '### Active Right Now',
    selection.active_right_now,
    '',
    '### Deferred Future',
    selection.deferred_future,
    '',
    ...(t0.premise_overrides.length > 0
      ? ['### T0 Premise Overrides', ...t0.premise_overrides.map((o) => `* ${o}`), '']
      : []),
    '## Core Premise',
    selection.core_premise,
    '',
    '**Primary Conflicts**',
    ...selection.primary_conflicts.map((c) => `* ${c}`),
    '',
    '**Planned Phase Roadmap**',
    index.phases.map((p) => `[${p.id}] ${p.label}`).join('\n') || '(no sequential phases)',
    '',
    '**Non-negotiable Canon Boundaries**',
    ...selection.immutable_boundaries.map((b) => `* ${b}`),
    '',
    ...(authorRuleEntries.length > 0 ? ['**Author Rules (Verbatim)**', ...authorRuleEntries, ''] : []),
    ...(revisionOverlay ? ['**Revision Overlay (Highest Precedence, Verbatim)**', revisionOverlay, ''] : []),
    ...(selection.style_directives.length > 0
      ? ['**Style Directives**', ...selection.style_directives.map((d) => `* ${d}`), '']
      : []),
  ].join('\n');
  writeTextNormalized(path.join(repoDir, 'author_intent.md'), `${intentDoc.trim()}\n`);
  writeTextNormalized(path.join(repoDir, 'desk_showrunner.md'), `# Desk: Showrunner\n\n${showrunnerLinks.join('\n')}\n`);
  writeTextNormalized(path.join(repoDir, 'desk_stage.md'), `# Desk: Stage\n\n${stageLinks.join('\n')}\n`);

  if (index.uncovered_fallback_count > 0) {
    warnings.push(`${index.uncovered_fallback_count} uncovered line span(s) failed closed verbatim to Showrunner Vault.`);
  }

  return { lockedEntities, warnings };
}
