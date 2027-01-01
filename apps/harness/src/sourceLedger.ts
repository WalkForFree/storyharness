import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import {
  deriveAtT0,
  EntityRecordSchema,
  PhaseNodeSchema,
  SourceLedgerSchema,
  T0SpecSchema,
  type EntityRecord,
  type PartitionedEntityView,
  type SourceLedger,
  type T0Spec,
  type TemporalRef,
} from '@story-harness/shared';
import { countTokens, readTextNormalized, writeTextNormalized } from '@story-harness/repo';

export interface LedgerCompletionOptions {
  role: 'showrunner' | 'assistant';
  jsonSchema: Record<string, unknown>;
  enableThinking: boolean;
  reasoningBudgetTokens?: number;
  temperature: number;
  maxTokens?: number;
  phase: string;
}

export interface LedgerCompletionResult {
  content: string;
  finishReason?: string;
}

export interface LedgerRunner {
  complete(system: string, user: string, options: LedgerCompletionOptions): Promise<LedgerCompletionResult>;
  slotCtx(): Promise<number>;
  concurrency(): Promise<number>;
  promptsDir: string;
  stateDir: string;
}

export interface ArchiveSectionInput {
  path: string;
  text: string;
}

const LEDGER_CACHE_VERSION = 3;

const FlatTemporalSchema = z.object({
  kind: z.enum(['permanent', 'point', 'range', 'from', 'after', 'before', 'untimed']),
  phase: z.string().trim().min(1).nullable(),
  end_phase: z.string().trim().min(1).nullable(),
});

const ClassifySchema = z.object({
  section_kind: z.enum(['canon', 'mixed', 'brainstorm_only', 'revision', 'meta']),
  phases_seen: z.array(z.object({ id: z.string().trim().min(1), label: z.string().trim().min(1) })).default([]),
  entities_seen: z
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
});

const SectionExtractSchema = z.object({
  permanent_facts: z
    .array(z.object({ entity: z.string().trim().min(1), text: z.string().trim().min(1), tier: z.enum(['spine', 'texture']) }))
    .default([]),
  timed_facts: z
    .array(
      z.object({
        entity: z.string().trim().min(1),
        text: z.string().trim().min(1),
        temporal: FlatTemporalSchema,
        tier: z.enum(['spine', 'texture']),
      })
    )
    .default([]),
  beliefs: z
    .array(
      z.object({
        entity: z.string().trim().min(1),
        holder: z.string().trim().min(1),
        text: z.string().trim().min(1),
        temporal: FlatTemporalSchema,
      })
    )
    .default([]),
  secrets: z
    .array(
      z.object({
        entity: z.string().trim().min(1),
        known_by: z.array(z.string().trim().min(1)).default([]),
        hidden_from: z.array(z.string().trim().min(1)).default([]),
        text: z.string().trim().min(1),
        temporal: FlatTemporalSchema,
      })
    )
    .default([]),
  author_rules: z.array(z.string().trim().min(1)).default([]),
  open_questions: z.array(z.string().trim().min(1)).default([]),
  revisions: z.array(z.object({ text: z.string().trim().min(1), target_hint: z.string().trim().nullable() })).default([]),
});

const AliasPairSchema = z.object({ from: z.string().trim().min(1), to: z.string().trim().min(1) });
const AliasMapSchema = z.union([z.record(z.string(), z.string()), z.array(AliasPairSchema)]).default([]);

const RegistrySchema = z.object({
  phases: z.array(PhaseNodeSchema).default([]),
  phase_aliases: AliasMapSchema,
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
  slug_aliases: AliasMapSchema,
});

const ApplyRevisionsSchema = z.object({
  revisions_applied: z
    .array(
      z.object({
        revision_text: z.string().trim().min(1),
        supersedes_ids: z.array(z.string().trim().min(1)).default([]),
        replacements: z
          .array(
            z.object({
              entity: z.string().trim().min(1),
              text: z.string().trim().min(1),
              tier: z.enum(['spine', 'texture']),
              temporal: FlatTemporalSchema,
            })
          )
          .default([]),
      })
    )
    .default([]),
});

const DedupeEntitySchema = z.object({
  drop_ids: z.array(z.string().trim().min(1)).default([]),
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
  active_right_now: z.string().trim().trim().min(1),
  deferred_future: z.string().trim().min(1),
  immutable_boundaries: z.array(z.string().trim().min(1)).default([]),
  style_directives: z.array(z.string().trim().min(1)).default([]),
});

export type T0Selection = z.infer<typeof T0SelectionSchema>;

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function loadPrompt(promptsDir: string, file: string): string {
  return readTextNormalized(path.join(promptsDir, file));
}

function toEntries(raw: Record<string, string> | Array<{ from: string; to: string }>): Array<[string, string]> {
  return Array.isArray(raw) ? raw.map((p) => [p.from, p.to]) : Object.entries(raw);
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

function formatTemporal(ref: TemporalRef): string {
  if (ref.kind === 'permanent') return 'permanent';
  if (ref.kind === 'untimed') return 'untimed';
  if (ref.kind === 'range') return `range:${ref.start_phase_id}..${ref.end_phase_id}`;
  return `${ref.kind}:${ref.phase_id}`;
}

export function splitSectionCleanly(text: string): [string, string] | null {
  const lines = text.split('\n');
  if (lines.length < 4) return null;
  const mid = Math.floor(lines.length / 2);
  let splitAt = -1;
  let bestDist = Infinity;
  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i]!;
    if (line.trim() === '' || /^#{1,4}\s+/.test(line)) {
      const dist = Math.abs(i - mid);
      if (dist < bestDist) {
        bestDist = dist;
        splitAt = line.trim() === '' ? i + 1 : i;
      }
    }
  }
  if (splitAt <= 0 || splitAt >= lines.length) splitAt = mid;
  const left = lines.slice(0, splitAt).join('\n').trim();
  const right = lines.slice(splitAt).join('\n').trim();
  return left && right ? [left, right] : null;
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
  required: ['section_kind', 'phases_seen', 'entities_seen'],
  properties: {
    section_kind: { type: 'string', enum: ['canon', 'mixed', 'brainstorm_only', 'revision', 'meta'] },
    phases_seen: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label'],
        properties: { id: { type: 'string' }, label: { type: 'string' } },
      },
    },
    entities_seen: {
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
  },
};

const EXTRACT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'permanent_facts',
    'timed_facts',
    'beliefs',
    'secrets',
    'author_rules',
    'open_questions',
    'revisions',
  ],
  properties: {
    permanent_facts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['entity', 'text', 'tier'],
        properties: {
          entity: { type: 'string' },
          text: { type: 'string' },
          tier: { type: 'string', enum: ['spine', 'texture'] },
        },
      },
    },
    timed_facts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['entity', 'text', 'temporal', 'tier'],
        properties: {
          entity: { type: 'string' },
          text: { type: 'string' },
          temporal: FLAT_TEMPORAL_JSON_SCHEMA,
          tier: { type: 'string', enum: ['spine', 'texture'] },
        },
      },
    },
    beliefs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['entity', 'holder', 'text', 'temporal'],
        properties: {
          entity: { type: 'string' },
          holder: { type: 'string' },
          text: { type: 'string' },
          temporal: FLAT_TEMPORAL_JSON_SCHEMA,
        },
      },
    },
    secrets: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['entity', 'known_by', 'hidden_from', 'text', 'temporal'],
        properties: {
          entity: { type: 'string' },
          known_by: { type: 'array', items: { type: 'string' } },
          hidden_from: { type: 'array', items: { type: 'string' } },
          text: { type: 'string' },
          temporal: FLAT_TEMPORAL_JSON_SCHEMA,
        },
      },
    },
    author_rules: { type: 'array', items: { type: 'string' } },
    open_questions: { type: 'array', items: { type: 'string' } },
    revisions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'target_hint'],
        properties: {
          text: { type: 'string' },
          target_hint: { type: ['string', 'null'] },
        },
      },
    },
  },
};

async function runPool<T, R>(
  items: T[],
  maxActive: number,
  worker: (item: T, slotRole: 'showrunner' | 'assistant') => Promise<R>
): Promise<R[]> {
  const results: Array<{ idx: number; value: R }> = [];
  let cursor = 0;
  const workerCount = Math.min(maxActive, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async (_, workerIdx) => {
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

async function classifySection(
  runner: LedgerRunner,
  section: ArchiveSectionInput,
  promptText: string,
  role: 'showrunner' | 'assistant'
): Promise<z.infer<typeof ClassifySchema>> {
  const cacheFile = path.join(
    runner.stateDir,
    'archive-ir',
    `cls_${sha256(`${LEDGER_CACHE_VERSION}:${section.path}:${section.text}:${promptText}`).slice(0, 16)}.json`
  );
  if (fs.existsSync(cacheFile)) {
    const cached = ClassifySchema.safeParse(JSON.parse(readTextNormalized(cacheFile)));
    if (cached.success) return cached.data;
  }

  const res = await runner.complete(
    promptText,
    `Source Section (${section.path}):\n\n${section.text}`,
    {
      role,
      jsonSchema: CLASSIFY_JSON_SCHEMA,
      enableThinking: false,
      temperature: 0.1,
      maxTokens: 1024,
      phase: `source_classify_${path.basename(section.path, '.md')}`,
    }
  );
  const parsed = ClassifySchema.parse(JSON.parse(res.content));
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  writeTextNormalized(cacheFile, `${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}

async function extractSection(
  runner: LedgerRunner,
  section: ArchiveSectionInput,
  kind: 'canon' | 'mixed' | 'revision',
  promptText: string,
  registrySummary: string,
  role: 'showrunner' | 'assistant',
  maxInputTokens: number,
  depth = 0
): Promise<Array<z.infer<typeof SectionExtractSchema>>> {
  const tokens = countTokens(section.text);
  if (tokens > maxInputTokens && depth < 3) {
    const halves = splitSectionCleanly(section.text);
    if (halves) {
      const left = await extractSection(runner, { path: section.path, text: halves[0] }, kind, promptText, registrySummary, role, maxInputTokens, depth + 1);
      const right = await extractSection(runner, { path: section.path, text: halves[1] }, kind, promptText, registrySummary, role, maxInputTokens, depth + 1);
      return [...left, ...right];
    }
  }

  const cacheFile = path.join(
    runner.stateDir,
    'archive-ir',
    `ext_${sha256(`${LEDGER_CACHE_VERSION}:${section.path}:${section.text}:${registrySummary}:${promptText}`).slice(0, 16)}.json`
  );
  if (fs.existsSync(cacheFile)) {
    const cached = SectionExtractSchema.safeParse(JSON.parse(readTextNormalized(cacheFile)));
    if (cached.success) return [cached.data];
  }

  const res = await runner.complete(
    promptText,
    [registrySummary, `Section Kind: ${kind}`, `Source Section (${section.path}):\n\n${section.text}`].join('\n\n'),
    {
      role,
      jsonSchema: EXTRACT_JSON_SCHEMA,
      enableThinking: false,
      temperature: 0.1,
      maxTokens: 4096,
      phase: `source_extract_${path.basename(section.path, '.md')}`,
    }
  );

  if (res.finishReason === 'length' && depth < 3) {
    const halves = splitSectionCleanly(section.text);
    if (halves) {
      const left = await extractSection(runner, { path: section.path, text: halves[0] }, kind, promptText, registrySummary, role, maxInputTokens, depth + 1);
      const right = await extractSection(runner, { path: section.path, text: halves[1] }, kind, promptText, registrySummary, role, maxInputTokens, depth + 1);
      return [...left, ...right];
    }
  }

  const parsed = SectionExtractSchema.parse(JSON.parse(res.content));
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  writeTextNormalized(cacheFile, `${JSON.stringify(parsed, null, 2)}\n`);
  return [parsed];
}

export async function buildSourceLedger(
  runner: LedgerRunner,
  sections: ArchiveSectionInput[]
): Promise<SourceLedger> {
  const activeSections = sections.filter((s) => s.text.trim().length > 0);
  const archiveSha = sha256(activeSections.map((s) => `${s.path}\n${s.text}`).join('\n---\n'));
  const classifyPrompt = loadPrompt(runner.promptsDir, 'source_classify_section.md');
  const registryPrompt = loadPrompt(runner.promptsDir, 'source_reconcile_registry.md');
  const extractPrompt = loadPrompt(runner.promptsDir, 'source_read_section.md');
  const revisionsPrompt = loadPrompt(runner.promptsDir, 'source_apply_revisions.md');
  const dedupePrompt = loadPrompt(runner.promptsDir, 'source_dedupe_entity.md');
  const introductionsPrompt = loadPrompt(runner.promptsDir, 'source_entity_introductions.md');

  const ledgerCache = path.join(
    runner.stateDir,
    'archive-ir',
    `ledger_${sha256(`${LEDGER_CACHE_VERSION}:${archiveSha}:${classifyPrompt}:${registryPrompt}:${extractPrompt}:${revisionsPrompt}:${dedupePrompt}:${introductionsPrompt}`).slice(0, 16)}.json`
  );
  if (fs.existsSync(ledgerCache)) {
    const cached = SourceLedgerSchema.safeParse(JSON.parse(readTextNormalized(ledgerCache)));
    if (cached.success) return cached.data;
  }

  const slotCtx = await runner.slotCtx();
  const maxActive = Math.min(2, Math.max(1, await runner.concurrency()));
  const maxInputTokens = Math.max(1800, Math.floor(slotCtx * 0.45) - 1200);

  // Step 1A: Full-text classification + phase/entity inventory (2 slots in parallel)
  const classifications = await runPool(activeSections, maxActive, (sec, role) =>
    classifySection(runner, sec, classifyPrompt, role)
  );

  const brainstormSections: string[] = [];
  const canonInputs: Array<{ section: ArchiveSectionInput; kind: 'canon' | 'mixed' | 'revision' }> = [];
  const phasesSeen: Array<{ id: string; label: string; source: string }> = [];
  const entitiesSeen: Array<z.infer<typeof ClassifySchema>['entities_seen'][number] & { source: string }> = [];

  for (let i = 0; i < activeSections.length; i++) {
    const sec = activeSections[i]!;
    const cls = classifications[i]!;
    if (cls.section_kind === 'brainstorm_only') {
      brainstormSections.push(sec.path);
      continue;
    }
    if (cls.section_kind === 'meta') continue;
    canonInputs.push({ section: sec, kind: cls.section_kind });
    for (const p of cls.phases_seen) phasesSeen.push({ ...p, source: sec.path });
    for (const e of cls.entities_seen) entitiesSeen.push({ ...e, source: sec.path });
  }

  // Step 2A: Canonical Registry & Phase Spine BEFORE claim extraction
  const uniquePhasesMap = new Map<string, { id: string; label: string }>();
  for (const p of phasesSeen) {
    const key = `${p.id.trim().toLowerCase()}::${p.label.trim().toLowerCase()}`;
    if (!uniquePhasesMap.has(key)) uniquePhasesMap.set(key, { id: p.id.trim(), label: p.label.trim() });
  }
  type RegistryEntitySeen = z.infer<typeof ClassifySchema>['entities_seen'][number];
  const uniqueEntitiesMap = new Map<
    string,
    { slug: string; name: string; aliases: Set<string>; role: RegistryEntitySeen['role']; prose_match: RegistryEntitySeen['prose_match'] }
  >();
  for (const e of entitiesSeen) {
    const key = `${e.slug.trim().toLowerCase()}::${e.role}`;
    const existing = uniqueEntitiesMap.get(key);
    if (!existing) {
      uniqueEntitiesMap.set(key, {
        slug: e.slug.trim(),
        name: e.name.trim(),
        aliases: new Set(e.aliases.map((a) => a.trim()).filter(Boolean)),
        role: e.role,
        prose_match: e.prose_match,
      });
    } else {
      for (const a of e.aliases) if (a.trim()) existing.aliases.add(a.trim());
    }
  }
  const dedupedPhasesSeen = [...uniquePhasesMap.values()];
  const dedupedEntitiesSeen = [...uniqueEntitiesMap.values()].map((e) => ({ ...e, aliases: [...e.aliases] }));
  const registryCacheFile = path.join(
    runner.stateDir,
    'archive-ir',
    `registry_${sha256(`${LEDGER_CACHE_VERSION}:${archiveSha}:${registryPrompt}:${JSON.stringify(dedupedPhasesSeen)}:${JSON.stringify(dedupedEntitiesSeen)}`).slice(0, 16)}.json`
  );
  let reg: z.infer<typeof RegistrySchema> | undefined;
  if (fs.existsSync(registryCacheFile)) {
    const cached = RegistrySchema.safeParse(JSON.parse(readTextNormalized(registryCacheFile)));
    if (cached.success) reg = cached.data;
  }
  if (!reg) {
    const regRes = await runner.complete(
      registryPrompt,
      `Phases Seen:\n${JSON.stringify(dedupedPhasesSeen)}\n\nEntities Seen:\n${JSON.stringify(dedupedEntitiesSeen)}`,
      {
        role: 'showrunner',
        enableThinking: false,
        temperature: 0.1,
        maxTokens: 8192,
        phase: 'source_reconcile_registry',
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
    reg = RegistrySchema.parse(JSON.parse(regRes.content));
    fs.mkdirSync(path.dirname(registryCacheFile), { recursive: true });
    writeTextNormalized(registryCacheFile, `${JSON.stringify(reg, null, 2)}\n`);
  }

  const canonicalPhaseIds = new Set(reg.phases.map((p) => p.id));
  const phaseAliasMap = new Map<string, string>(
    toEntries(reg.phase_aliases)
      .filter(([from, to]) => from.trim().toLowerCase() !== to.trim().toLowerCase())
      .map(([k, v]) => [k.trim().toLowerCase(), v])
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
    toEntries(reg.slug_aliases)
      .filter(([from, to]) => from.trim().toLowerCase() !== to.trim().toLowerCase())
      .map(([k, v]) => [k.trim().toLowerCase(), v])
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

  // Step 1B: Extract structured claims using canonical phases & entity slugs (2 slots in parallel)
  const extractedPerInput = await runPool(canonInputs, maxActive, (item, role) =>
    extractSection(runner, item.section, item.kind, extractPrompt, registrySummary, role, maxInputTokens)
  );

  let seq = 1;
  const nextId = () => `c_${String(seq++).padStart(3, '0')}`;

  const permanent_facts: SourceLedger['permanent_facts'] = [];
  const timed_facts: SourceLedger['timed_facts'] = [];
  const beliefs: SourceLedger['beliefs'] = [];
  const secrets: SourceLedger['secrets'] = [];
  const author_rules: SourceLedger['author_rules'] = [];
  const open_questions: SourceLedger['open_questions'] = [];
  const rawRevisions: Array<{ text: string; target_hint: string | null }> = [];

  for (let i = 0; i < canonInputs.length; i++) {
    const source = canonInputs[i]!.section.path;
    for (const ext of extractedPerInput[i]!) {
      for (const f of ext.permanent_facts) {
        permanent_facts.push({ id: nextId(), entity: mapSlug(f.entity), text: f.text, tier: f.tier, sources: [source] });
      }
      for (const f of ext.timed_facts) {
        const temporal = toTemporalRef(f.temporal, mapPhase);
        if (temporal.kind === 'permanent') {
          permanent_facts.push({ id: nextId(), entity: mapSlug(f.entity), text: f.text, tier: f.tier, sources: [source] });
        } else {
          timed_facts.push({ id: nextId(), entity: mapSlug(f.entity), text: f.text, temporal, tier: f.tier, sources: [source] });
        }
      }
      for (const b of ext.beliefs) {
        beliefs.push({
          id: nextId(),
          entity: mapSlug(b.entity),
          holder: mapSlug(b.holder),
          text: b.text,
          temporal: toTemporalRef(b.temporal, mapPhase),
          sources: [source],
        });
      }
      for (const s of ext.secrets) {
        secrets.push({
          id: nextId(),
          entity: mapSlug(s.entity),
          known_by: s.known_by.map(mapSlug),
          hidden_from: s.hidden_from.map(mapSlug),
          text: s.text,
          temporal: toTemporalRef(s.temporal, mapPhase),
          sources: [source],
        });
      }
      for (const r of ext.author_rules) author_rules.push({ id: nextId(), text: r, sources: [source] });
      for (const q of ext.open_questions) open_questions.push({ id: nextId(), text: q, sources: [source] });
      for (const rev of ext.revisions) rawRevisions.push(rev);
    }
  }

  // Step 2B: Apply explicit ID-based revisions (only if revisions exist)
  const revisions_applied: SourceLedger['revisions_applied'] = [];
  if (rawRevisions.length > 0) {
    const candidateLines = [
      ...permanent_facts.map((c) => `${c.id} [${c.entity} | permanent | ${c.tier}] ${c.text}`),
      ...timed_facts.map((c) => `${c.id} [${c.entity} | ${formatTemporal(c.temporal)} | ${c.tier}] ${c.text}`),
    ];
    const revRes = await runner.complete(
      revisionsPrompt,
      `Revisions:\n${JSON.stringify(rawRevisions, null, 2)}\n\nCandidate Claims:\n${candidateLines.join('\n')}`,
      {
        role: 'showrunner',
        enableThinking: false,
        temperature: 0.1,
        maxTokens: 4096,
        phase: 'source_apply_revisions',
        jsonSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['revisions_applied'],
          properties: {
            revisions_applied: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['revision_text', 'supersedes_ids', 'replacements'],
                properties: {
                  revision_text: { type: 'string' },
                  supersedes_ids: { type: 'array', items: { type: 'string' } },
                  replacements: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['entity', 'text', 'tier', 'temporal'],
                      properties: {
                        entity: { type: 'string' },
                        text: { type: 'string' },
                        tier: { type: 'string', enum: ['spine', 'texture'] },
                        temporal: FLAT_TEMPORAL_JSON_SCHEMA,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }
    );
    const applied = ApplyRevisionsSchema.parse(JSON.parse(revRes.content)).revisions_applied;
    const superseded = new Set<string>(applied.flatMap((r) => r.supersedes_ids));
    const filterSuperseded = <T extends { id: string }>(arr: T[]) => {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (superseded.has(arr[i]!.id)) arr.splice(i, 1);
      }
    };
    filterSuperseded(permanent_facts);
    filterSuperseded(timed_facts);

    for (const rev of applied) {
      const replacementIds: string[] = [];
      for (const rep of rev.replacements) {
        const id = nextId();
        replacementIds.push(id);
        const tRef = toTemporalRef(rep.temporal, mapPhase);
        if (tRef.kind === 'permanent') {
          permanent_facts.push({ id, entity: mapSlug(rep.entity), text: rep.text, tier: rep.tier, sources: ['revision'] });
        } else {
          timed_facts.push({ id, entity: mapSlug(rep.entity), text: rep.text, temporal: tRef, tier: rep.tier, sources: ['revision'] });
        }
      }
      revisions_applied.push({
        revision_text: rev.revision_text,
        supersedes_ids: rev.supersedes_ids,
        replacement_ids: replacementIds,
      });
    }
  }

  // Step 2C: Small per-entity deduplication (2 parallel slots)
  const entitySlugs = [...new Set([
    ...permanent_facts.map((c) => c.entity),
    ...timed_facts.map((c) => c.entity),
    ...beliefs.map((c) => c.entity),
    ...secrets.map((c) => c.entity),
  ])];

  const multiClaimEntities = entitySlugs.filter((slug) => {
    const count =
      permanent_facts.filter((c) => c.entity === slug).length +
      timed_facts.filter((c) => c.entity === slug).length +
      beliefs.filter((c) => c.entity === slug).length +
      secrets.filter((c) => c.entity === slug).length;
    return count >= 2;
  });

  const dropResults = await runPool(multiClaimEntities, maxActive, async (slug, role) => {
    const lines = [
      ...permanent_facts.filter((c) => c.entity === slug).map((c) => `${c.id} [permanent] ${c.text}`),
      ...timed_facts.filter((c) => c.entity === slug).map((c) => `${c.id} [${formatTemporal(c.temporal)}] ${c.text}`),
      ...beliefs.filter((c) => c.entity === slug).map((c) => `${c.id} [belief(${c.holder}) | ${formatTemporal(c.temporal)}] ${c.text}`),
      ...secrets.filter((c) => c.entity === slug).map((c) => `${c.id} [secret | ${formatTemporal(c.temporal)}] ${c.text}`),
    ];
    const res = await runner.complete(dedupePrompt, `Entity: ${slug}\n\n${lines.join('\n')}`, {
      role,
      enableThinking: false,
      temperature: 0.1,
      maxTokens: 1024,
      phase: `source_dedupe_${slug}`,
      jsonSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['drop_ids'],
        properties: { drop_ids: { type: 'array', items: { type: 'string' } } },
      },
    });
    return DedupeEntitySchema.parse(JSON.parse(res.content)).drop_ids;
  });

  const dropIds = new Set(dropResults.flat());
  const keptPermanent = permanent_facts.filter((c) => !dropIds.has(c.id));
  const keptTimed = timed_facts.filter((c) => !dropIds.has(c.id));
  const keptBeliefs = beliefs.filter((c) => !dropIds.has(c.id));
  const keptSecrets = secrets.filter((c) => !dropIds.has(c.id));

  // Step 2D: Derive entity introduction timing strictly from surviving claims.
  const entitiesWithClaims = reg.entities
    .map((e) => ({
      slug: e.slug,
      name: e.name,
      role: e.role,
      claims: [
        ...keptPermanent.filter((c) => c.entity === e.slug).map((c) => `[permanent] ${c.text}`),
        ...keptTimed.filter((c) => c.entity === e.slug).map((c) => `[${formatTemporal(c.temporal)}] ${c.text}`),
        ...keptBeliefs.filter((c) => c.entity === e.slug).map((c) => `[belief | ${formatTemporal(c.temporal)}] ${c.text}`),
        ...keptSecrets.filter((c) => c.entity === e.slug).map((c) => `[secret | ${formatTemporal(c.temporal)}] ${c.text}`),
      ],
    }))
    .filter((e) => e.claims.length > 0);

  const introBySlug = new Map<string, TemporalRef>();
  if (entitiesWithClaims.length > 0) {
    const introRes = await runner.complete(
      introductionsPrompt,
      [
        `Canonical Phases:\n${reg.phases.map((p) => `- ${p.id}: ${p.label}`).join('\n') || '(none)'}`,
        `Entities and Surviving Claims:\n${JSON.stringify(entitiesWithClaims, null, 2)}`,
      ].join('\n\n'),
      {
        role: 'showrunner',
        enableThinking: false,
        temperature: 0.1,
        maxTokens: 4096,
        phase: 'source_entity_introductions',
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
    const expectedSlugs = new Set(entitiesWithClaims.map((e) => e.slug));
    const seenSlugs = new Set<string>();
    for (const item of parsedIntros) {
      if (!expectedSlugs.has(item.slug)) {
        throw new Error(`Entity introductions returned an unknown slug: ${item.slug}`);
      }
      if (seenSlugs.has(item.slug)) {
        throw new Error(`Entity introductions returned duplicate slug: ${item.slug}`);
      }
      seenSlugs.add(item.slug);
      const ref = toTemporalRef(item.introduced, mapPhase);
      if (ref.kind !== 'permanent') introBySlug.set(item.slug, ref);
    }
    const missingSlugs = [...expectedSlugs].filter((slug) => !seenSlugs.has(slug));
    if (missingSlugs.length > 0) {
      throw new Error(`Entity introductions omitted slugs: ${missingSlugs.join(', ')}`);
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

  const ledger: SourceLedger = SourceLedgerSchema.parse({
    version: 1,
    archive_sha256: archiveSha,
    phases: reg.phases,
    entities,
    permanent_facts: keptPermanent,
    timed_facts: keptTimed,
    beliefs: keptBeliefs,
    secrets: keptSecrets,
    author_rules,
    open_questions,
    brainstorm_sections: brainstormSections,
    revisions_applied,
  });

  fs.mkdirSync(path.dirname(ledgerCache), { recursive: true });
  writeTextNormalized(ledgerCache, `${JSON.stringify(ledger, null, 2)}\n`);
  return ledger;
}

export async function selectT0FromLedger(
  runner: LedgerRunner,
  ledger: SourceLedger,
  premise: string,
  explicitPhaseId?: string | null
): Promise<{ t0: T0Spec; selection: T0Selection }> {
  const prompt = loadPrompt(runner.promptsDir, 't0_select.md');
  const compactEntities = ledger.entities.map((e) => ({ slug: e.slug, name: e.name, role: e.role, introduced: e.introduced }));
  const spinePreview = [
    ...ledger.permanent_facts.filter((f) => f.tier === 'spine').map((f) => `[${f.entity}] ${f.text}`),
    ...ledger.timed_facts.filter((f) => f.tier === 'spine').slice(0, 40).map((f) => `[${f.entity} | ${JSON.stringify(f.temporal)}] ${f.text}`),
  ].join('\n');

  const user = [
    `User Premise:\n${premise}`,
    explicitPhaseId ? `explicit_t0_phase_id: ${explicitPhaseId}` : 'explicit_t0_phase_id: null',
    `Phases:\n${JSON.stringify(ledger.phases, null, 2)}`,
    `Entities:\n${JSON.stringify(compactEntities)}`,
    `Author Rules:\n${ledger.author_rules.map((r) => `- ${r.text}`).join('\n') || '(none)'}`,
    `Core Ledger Summary:\n${spinePreview}`,
  ].join('\n\n');

  const res = await runner.complete(prompt, user, {
    role: 'showrunner',
    enableThinking: false,
    temperature: 0.1,
    maxTokens: 4096,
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
  const phaseId = explicitPhaseId ?? selection.phase_id;
  const t0 = T0SpecSchema.parse({
    phase_id: phaseId,
    branch: selection.branch,
    premise,
    premise_overrides: selection.premise_overrides,
    selected_by: explicitPhaseId ? 'user' : 'auto_baseline',
  });
  return { t0, selection };
}

function vaultTagForStatus(status: string, kind: 'belief' | 'secret'): string {
  if (status === 'future') return kind === 'belief' ? '[future â€” not yet held at T0] ' : '[future â€” not yet true/known at T0] ';
  if (status === 'ambiguous') return '[timing unverified relative to T0] ';
  if (status === 'prior') return '[prior â€” may no longer hold at T0] ';
  return '';
}

export function materializeLedgerToRepo(
  repoDir: string,
  ledger: SourceLedger,
  sections: ArchiveSectionInput[],
  t0: T0Spec,
  selection: T0Selection
): {
  lockedEntities: string[];
  views: PartitionedEntityView[];
  warnings: string[];
} {
  const { entities, lockedEntities } = deriveAtT0(ledger, t0, 'serialized_horizon');
  const secByPath = new Map(sections.map((s) => [s.path, s.text]));
  const warnings: string[] = [];

  fs.mkdirSync(path.join(repoDir, 'entities'), { recursive: true });
  for (const view of entities) {
    const claimCount =
      view.invariants.length +
      view.stage.length +
      view.showrunner_facts.length +
      view.beliefs.length +
      view.secrets.length;
    if (claimCount === 0) continue;

    const allSources = [
      ...new Set([
        ...view.invariants.flatMap((i) => i.sources),
        ...view.stage.flatMap((i) => i.sources),
        ...view.showrunner_facts.flatMap((i) => i.sources),
        ...view.beliefs.flatMap((i) => i.sources),
        ...view.secrets.flatMap((i) => i.sources),
      ]),
    ].filter((s) => s !== 'revision');

    const invariants = view.invariants.map((i) => `- ${i.text}${i.tier === 'texture' ? ' <!-- tier:B -->' : ''}`);
    const stage = view.stage.map((s) => `- ${s.text}${s.tier === 'texture' ? ' <!-- tier:B -->' : ''}`);
    const showrunner = [
      ...view.showrunner_facts.map((f) => `- [${f.status}] ${f.text}`),
      ...view.beliefs.map((b) => `- [BELIEF: ${b.holder}] ${vaultTagForStatus(b.status, 'belief')}${b.text}`),
      ...view.secrets.map((s) => {
        const knownSet = new Set(s.known_by.map((k) => k.toLowerCase()));
        const overlap = s.hidden_from.filter((h) => knownSet.has(h.toLowerCase()));
        if (overlap.length > 0) {
          warnings.push(
            `Secret knowledge conflict on ${view.entity.slug} (${s.id}): ${overlap.join(', ')} listed in both known_by and hidden_from.`
          );
        }
        const conflictTag = overlap.length > 0 ? `[knowledge conflict: ${overlap.join(', ')}] ` : '';
        return `- [SECRET: ${s.known_by.join(', ') || 'unknown'}] ${conflictTag}${vaultTagForStatus(s.status, 'secret')}${s.text}`;
      }),
    ];

    const frontmatter = [
      '---',
      `kind: ${view.entity.role}`,
      'status: active',
      `prose_match: ${view.entity.prose_match}`,
      `aliases: ${JSON.stringify(view.entity.aliases)}`,
      'links: []',
      ...(allSources[0] ? [`source: ${JSON.stringify(`[[${allSources[0]}]]`)}`] : []),
      ...(allSources.length > 0 ? [`sources: ${JSON.stringify(allSources.map((s) => `[[${s}]]`))}`] : []),
      '---',
    ];

    const md = [
      ...frontmatter,
      '',
      '## Invariants',
      ...(invariants.length > 0 ? invariants : ['']),
      '',
      '## Epoch: main',
      '### Showrunner',
      ...(showrunner.length > 0 ? showrunner : ['']),
      '',
      '### Stage',
      ...(stage.length > 0 ? stage : ['']),
      '',
    ].join('\n');

    writeTextNormalized(path.join(repoDir, 'entities', `${view.entity.slug}.md`), md);
  }

  if (ledger.brainstorm_sections.length > 0 || ledger.open_questions.length > 0) {
    const lines = [
      '# Brainstorm & Open Questions (Non-Canon)',
      '',
      ...ledger.brainstorm_sections.map((p) => `## Quarantined Section: ${p}\n\n${(secByPath.get(p) ?? '').trim()}\n`),
      ...(ledger.open_questions.length > 0
        ? ['## Unconfirmed Items From Mixed Sections', '', ...ledger.open_questions.map((q) => `- ${q.text}`), '']
        : []),
    ];
    writeTextNormalized(path.join(repoDir, 'brainstorm.md'), `${lines.join('\n').trim()}\n`);
  }

  const roadmap = ledger.phases.map((p) => `[${p.id}] ${p.label}`).join('\n');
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
    roadmap || '(no sequential phases)',
    '',
    '**Non-negotiable Canon Boundaries**',
    ...selection.immutable_boundaries.map((b) => `* ${b}`),
    '',
    ...(ledger.author_rules.length > 0
      ? ['**Author Rules (Verbatim)**', ...ledger.author_rules.map((r) => `* ${r.text}`), '']
      : []),
    ...(selection.style_directives.length > 0
      ? ['**Style Directives**', ...selection.style_directives.map((d) => `* ${d}`), '']
      : []),
  ].join('\n');
  writeTextNormalized(path.join(repoDir, 'author_intent.md'), `${intentDoc.trim()}\n`);

  const showrunnerLinks: string[] = [];
  const stageLinks: string[] = [];
  for (const view of entities) {
    const file = `entities/${view.entity.slug}.md`;
    if (view.invariants.some((i) => i.tier === 'spine')) showrunnerLinks.push(`- [[${file}#Invariants]]`);
    if (view.showrunner_facts.length > 0 || view.beliefs.length > 0 || view.secrets.length > 0) {
      showrunnerLinks.push(`- [[${file}#main/Showrunner]]`);
    }
    if (view.stage.some((s) => s.tier === 'spine')) showrunnerLinks.push(`- [[${file}#main/Stage]]`);

    if (!view.available_at_t0) continue;
    if (view.invariants.length > 0) stageLinks.push(`- [[${file}#Invariants]]`);
    if (view.stage.length > 0) stageLinks.push(`- [[${file}#main/Stage]]`);
  }
  writeTextNormalized(path.join(repoDir, 'desk_showrunner.md'), `# Desk: Showrunner\n\n${showrunnerLinks.join('\n')}\n`);
  writeTextNormalized(path.join(repoDir, 'desk_stage.md'), `# Desk: Stage\n\n${stageLinks.join('\n')}\n`);

  return { lockedEntities, views: entities, warnings };
}
