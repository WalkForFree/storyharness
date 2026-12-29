/**
 * Story Genesis as single-job model calls: each call has one small prompt and one output,
 * and TypeScript owns the file layout, schema keys and wikilinks.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import type { LlamaClient, SlotScheduler } from '@story-harness/llm';
import {
  countTokens,
  DESK_BUDGETS,
  loadDebts,
  loadEntities,
  parseEntityMarkdown,
  parseFrontmatter,
  readTextNormalized,
  resolvePointerTarget,
  writeTextNormalized,
  type ParsedEntity,
} from '@story-harness/repo';
import {
  ArchiveBriefSchema,
  CLAIM_TAGS,
  DebtEntrySchema,
  MapChunkOutputSchema,
  ProjectedClaimIdsSchema,
  ProjectionSpecSchema,
  type ArchiveBrief,
  type DebtEntry,
  type GenesisTaxonomyConfig,
  type MapChunkOutput,
  type MapClaim,
  type ProjectedClaimIds,
  type ProjectionSpec,
} from '@story-harness/shared';
import { loadPrompt } from './prompts.ts';

export const GENESIS_UNIT_ID = 'unit_00';

export interface GenesisCallContext {
  client: LlamaClient;
  scheduler: SlotScheduler;
  promptsDir?: string;
  signal?: AbortSignal;
  storyId?: string;
  /** Physical slot for a parallel worker, or null to send no id_slot. Unset: the assistant slot. */
  slot?: number | null;
  /** Desk limits Genesis packs within; the DESK_BUDGETS defaults apply when unset. */
  deskBudgets?: { showrunner: number; stage: number };
}

interface CallOptions {
  temperature?: number;
  maxTokens?: number;
  enableThinking?: boolean;
  reasoningBudgetTokens?: number;
}

async function call(
  ctx: GenesisCallContext,
  phase: string,
  system: string,
  user: string,
  responseFormat?: Record<string, unknown>,
  options: CallOptions = {}
): Promise<string> {
  const lane = ctx.slot === undefined ? { role: 'assistant' as const }
    : ctx.slot === null ? { unpinned: true as const }
      : { slotId: ctx.slot };
  const enableThinking = options.enableThinking ?? false;
  const res = await ctx.scheduler.run(
    { ...lane, priority: 'NORMAL', signal: ctx.signal },
    (signal, physicalSlotId) => ctx.client.chatCompletions({
      ...(physicalSlotId >= 0 ? { id_slot: physicalSlotId } : {}),
      cache_prompt: true,
      temperature: options.temperature ?? 0.2,
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      chat_template_kwargs: { enable_thinking: enableThinking },
      ...(enableThinking && options.reasoningBudgetTokens !== undefined
        ? { reasoning_budget_tokens: options.reasoningBudgetTokens }
        : {}),
      ...(responseFormat ? { response_format: responseFormat } : {}),
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      signal,
      traceMeta: { storyId: ctx.storyId, phase },
    })
  );
  return res.content;
}

async function callJson<T>(
  ctx: GenesisCallContext,
  phase: string,
  system: string,
  user: string,
  name: string,
  jsonSchema: Record<string, unknown>,
  parse: (value: unknown) => T,
  options: CallOptions = {}
): Promise<T> {
  const format = { type: 'json_schema', json_schema: { name, strict: true, schema: jsonSchema } };
  let problem = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const content = await call(ctx, phase, system, problem ? `${user}\n\nYour last reply was rejected: ${problem}` : user, format, options);
    try {
      const fenced = content.trim().match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
      return parse(JSON.parse(fenced ? fenced[1]! : content.trim()));
    } catch (error) {
      problem = (error as Error).message.slice(0, 300);
    }
  }
  throw new Error(`${phase} returned invalid JSON after one retry: ${problem}`);
}

const stringArray = { type: 'array', items: { type: 'string' } };
const stripLinks = (text: string) => text.replace(/\[\[([^\]]*)\]\]/g, '$1');
const toSlug = (value: string) => value.toLowerCase().replace(/\.md$/, '').replace(/^.*\//, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

// ---------------------------------------------------------------------------
// Archive section selection
// ---------------------------------------------------------------------------

export interface ArchiveSection {
  heading: string;
  /** Repo-relative POSIX path. */
  path: string;
}

/** Files listed in archives/<name>/INDEX.md, else every source file in the directory. */
export function listArchiveSections(repoDir: string, archiveRelDir: string): ArchiveSection[] {
  const dir = path.join(repoDir, archiveRelDir);
  if (!fs.existsSync(dir)) return [];
  const indexFile = path.join(dir, 'INDEX.md');
  const listed = fs.existsSync(indexFile)
    ? [...readTextNormalized(indexFile).matchAll(/^- \[(.+)\]\(\.\/([^)]+)\)/gm)]
      .map((m) => ({ heading: m[1]!, path: `${archiveRelDir}/${m[2]!}` }))
      .filter((section) => fs.existsSync(path.join(repoDir, section.path)))
    : [];
  if (listed.length > 0) return listed;
  return fs.readdirSync(dir)
    .filter((name) => /\.(md|txt)$/i.test(name) && name.toLowerCase() !== 'index.md')
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ heading: name, path: `${archiveRelDir}/${name}` }));
}

/** Every archive's sections, directory by directory, in plain document order. */
export function listAllArchiveSections(repoDir: string): ArchiveSection[] {
  return listArchiveDirs(repoDir).flatMap((dir) => listArchiveSections(repoDir, dir));
}

export function listArchiveDirs(repoDir: string): string[] {
  const root = path.join(repoDir, 'archives');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `archives/${entry.name}`)
    .sort((a, b) => a.localeCompare(b));
}

const SectionPicksSchema = z.object({ sections: z.array(z.string()) });
const SECTION_PICKS_JSON_SCHEMA = {
  type: 'object',
  properties: { sections: stringArray },
  required: ['sections'],
  additionalProperties: false,
};

/** Used only when the archive does not fit: the model names the sections needed to fix T0. */
export async function selectIntentSections(
  ctx: GenesisCallContext,
  repoDir: string,
  premise: string,
  indexText: string
): Promise<ArchiveSection[]> {
  const sections = listAllArchiveSections(repoDir);
  const user = [
    `Premise:\n${premise.trim() || '(none)'}`,
    '',
    indexText,
    '',
    'Section paths:',
    ...sections.map((section) => `- ${section.path}`),
  ].join('\n');
  return callJson(ctx, 'genesis_intent_select', loadPrompt('genesis_select', ctx.promptsDir), user, 'genesis_select', SECTION_PICKS_JSON_SCHEMA, (value) => {
    const picks = SectionPicksSchema.parse(value).sections.map((p) => p.trim().replace(/^\.\//, ''));
    const chosen = sections.filter((section) => picks.includes(section.path));
    if (picks.length > 0 && chosen.length === 0) throw new Error('None of the returned paths exist; copy them exactly from "Section paths".');
    return chosen;
  });
}

const T0_ANCHOR_TOKENS = 600;

/** The `## T0` section of author_intent.md, or its opening lines when there is none. */
export function extractT0Anchor(authorIntent: string): string {
  const lines = stripLinks(authorIntent).trim().split('\n');
  const start = lines.findIndex((line) => /^##\s+T0\b/i.test(line));
  let block = lines;
  if (start >= 0) {
    const end = lines.findIndex((line, i) => i > start && /^#{1,2}\s/.test(line));
    block = lines.slice(start, end < 0 ? undefined : end);
  }
  const kept: string[] = [];
  for (const line of block) {
    if (countTokens([...kept, line].join('\n')) > T0_ANCHOR_TOKENS) break;
    kept.push(line);
  }
  // A single very long opening line is cut by characters rather than dropped.
  return (kept.join('\n') || block.join('\n').slice(0, T0_ANCHOR_TOKENS * 3)).trim();
}

// ---------------------------------------------------------------------------
// Entity seeding
// ---------------------------------------------------------------------------

export interface SeededEntity {
  slug: string;
  kind: string;
  status: string;
  source?: string;
  aliases?: string[];
  /** Opening epoch when the section names one; `main` otherwise. */
  epoch?: string;
  invariants: string[];
  showrunner: string[];
  stage: string[];
}

const SECTION_KEYS = ['invariants', 'showrunner', 'stage'] as const;
const BULLET_MARKER = /^\s*(?:[-*+]|\d+\.)(?:\s+|$)/;

/** A line saying nothing: a horizontal rule, an empty bullet, `""`, "None.", "None stated." or "N/A". */
function isPlaceholder(line: string): boolean {
  // A Markdown rule (***, ---, ___) echoed from the source.
  if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) return true;
  const text = line.replace(BULLET_MARKER, '').trim().replace(/^["'([]+|["')\].]+$/g, '').trim();
  return /^(?:none(?: stated)?|n\/a)?$/i.test(text);
}

const indentOf = (line: string) => line.length - line.trimStart().length;

const bulletKey = (item: string) =>
  item.split('\n').map((l) => l.replace(BULLET_MARKER, '').replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim().toLowerCase()).join('\n');

/**
 * Drops placeholders and repeats. An item is a bullet with its indented lines, so a child
 * that recurs under another parent is kept. Comparison ignores only case, spacing, marker and bold.
 */
function cleanBullets(entries: string[]): string[] {
  const items: string[] = [];
  for (const line of entries.flatMap((entry) => entry.split('\n'))) {
    if (isPlaceholder(line)) continue;
    // A child is indented further than its parent; a list indented as a whole is still flat.
    if (items.length > 0 && indentOf(line) > indentOf(items.at(-1)!)) items[items.length - 1] += `\n${line}`;
    else items.push(line);
  }
  const seen = new Map<string, string>();
  for (const item of items) {
    const key = bulletKey(item);
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()].map((item) => item.split('\n').map((line) => line.slice(indentOf(item))).join('\n'));
}

/** `active` is also what an omitted status parses to, so it never replaces a stated one. */
const isDefaultStatus = (status: string) => status.trim().toLowerCase() === 'active';

/** Adds `from`'s bullets to `into`, keeping the first spelling of each. */
function mergeBullets(into: SeededEntity, from: SeededEntity): void {
  into.source ??= from.source;
  into.epoch ??= from.epoch;
  if (isDefaultStatus(into.status)) into.status = from.status;
  for (const key of SECTION_KEYS) into[key] = cleanBullets([...into[key], ...from[key]]);
}

const isWellFormed = (entity: SeededEntity) => entity.invariants.length > 0;

/** Keeps an epoch id usable inside a `#<epoch>/Stage` pointer. */
const toEpochId = (value: string) => value.trim().replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '');

/** One entity per slug: a reply may split an entity over several blocks. */
function parseEntityBlocks(reply: string, sources: string[]): SeededEntity[] {
  const parts = reply.replace(/^```.*$/gm, '').split(/^===\s*FILE:\s*(.+?)(?:\s*={2,})?\s*$/m);
  const entities = new Map<string, SeededEntity>();
  for (let i = 1; i < parts.length; i += 2) {
    const slug = toSlug(parts[i]!);
    if (!slug || slug === 'index') continue;
    const block = parts[i + 1]!.trim();
    const frontmatter = block.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
    const field = (name: string) => frontmatter.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'))?.[1]?.replace(/^["']|["']$/g, '').trim();
    // One section: the harness knows the source. Several: trust the model only if it names one of them.
    const cited = field('source')?.replace(/^\[\[|\]\]$/g, '');
    const source = sources.length === 1 ? sources[0] : sources.find((path) => path === cited);
    const entity: SeededEntity = {
      slug,
      kind: field('kind') ?? 'character',
      status: field('status') ?? 'active',
      source: source && `[[${source}]]`,
      invariants: [],
      showrunner: [],
      stage: [],
    };
    let current: string[] | undefined;
    for (const line of block.replace(/^---\n[\s\S]*?\n---/, '').split('\n')) {
      const heading = line.match(/^#{1,6}\s+(.+?)\s*$/)?.[1];
      if (heading) {
        const epoch = toEpochId(heading.match(/^epoch:(.*)$/i)?.[1] ?? '');
        if (epoch && epoch !== 'main') entity.epoch ??= epoch;
        current = /^invariants/i.test(heading) ? entity.invariants
          : /^showrunner/i.test(heading) ? entity.showrunner
            : /^stage/i.test(heading) ? entity.stage
              : undefined;
      } else if (line.trim()) current?.push(stripLinks(line.trimEnd()));
    }
    const earlier = entities.get(slug) ?? entity;
    mergeBullets(earlier, entity);
    entities.set(slug, earlier);
  }
  return [...entities.values()];
}

function renderEntity(entity: SeededEntity): string {
  const frontmatter = YAML.stringify(
    {
      kind: entity.kind,
      status: entity.status,
      ...(entity.aliases?.length ? { aliases: entity.aliases } : {}),
      ...(entity.source ? { source: entity.source } : {}),
    },
    { lineWidth: 0 }
  ).trimEnd();
  return [
    '---', frontmatter, '---',
    '## Invariants', ...entity.invariants,
    `## Epoch: ${entity.epoch ?? 'main'}`,
    '### Showrunner', ...entity.showrunner,
    '### Stage', ...entity.stage,
    '',
  ].join('\n');
}

export function entitySlugs(repoDir: string): string[] {
  const dir = path.join(repoDir, 'entities');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => /\.md$/i.test(n) && n.toLowerCase() !== 'index.md').map((n) => n.replace(/\.md$/i, ''));
}

/** Zero-archive seeding: one request over preloaded files. Reads only: the caller merges with mergeEntities(). */
export async function extractEntities(
  ctx: GenesisCallContext,
  repoDir: string,
  relPaths: string[],
  { citeSource = true, t0Anchor = '', known = entitySlugs(repoDir) } = {}
): Promise<SeededEntity[]> {
  const user = [
    ...(t0Anchor ? ['T0 anchor:', t0Anchor, ''] : []),
    `Known slugs: ${known.join(', ') || '(none)'}`,
    ...relPaths.flatMap((file) => [
      '',
      `SOURCE: ${citeSource ? `[[${file}]]` : '(none: omit the source line)'}`,
      readTextNormalized(path.join(repoDir, file)).trim(),
    ]),
  ].join('\n');
  const system = loadPrompt('genesis_entities', ctx.promptsDir);

  // A retry only adds to or repairs the first reply: well-formed blocks are never lost.
  const found = new Map<string, SeededEntity>();
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await call(ctx, 'genesis_entities', system, attempt === 0 ? user
      : `${user}\n\nYour last reply was rejected. Use the exact "=== FILE: entities/<slug>.md ===" format with a non-empty ## Invariants, and put ### Showrunner and ### Stage under ## Epoch: <id>, or reply NONE.`);
    if (/^\s*NONE\.?\s*$/i.test(reply)) {
      if (found.size === 0) return [];
      break;
    }
    const parsed = parseEntityBlocks(reply, citeSource ? relPaths : []);
    for (const entity of parsed) {
      const earlier = found.get(entity.slug);
      if (!earlier || !isWellFormed(earlier)) {
        if (earlier) mergeBullets(entity, earlier);
        found.set(entity.slug, entity);
      }
    }
    // An entity absent at T0 may legitimately have nothing under ### Stage.
    if (parsed.length > 0 && [...found.values()].every(isWellFormed)) break;
  }
  if (found.size === 0) throw new Error(`Entity seeding returned no entity files for ${relPaths.join(', ')}.`);
  return [...found.values()];
}

/** Index of the next heading of `level` or higher, else `end`. */
function sectionEnd(lines: string[], from: number, end: number, level: number): number {
  for (let i = from + 1; i < end; i++) {
    const marks = lines[i]!.match(/^(#{1,6})\s/)?.[1];
    if (marks && marks.length <= level) return i;
  }
  return end;
}

/**
 * Adds only the new bullets to an entity file, leaving everything else as written: extra
 * headings and later epochs included. Frontmatter changes only as mergeFrontmatter() allows.
 */
function appendToEntityText(text: string, entity: SeededEntity): string {
  const lines = text.replace(/\n+$/, '').split('\n');
  const find = (heading: RegExp, from: number, to: number) => lines.findIndex((line, i) => i >= from && i < to && heading.test(line));
  /** Appends to the section starting at `start`, which ends before `limit` at the latest. */
  const append = (start: number, limit: number, level: number, added: string[]) => {
    const end = sectionEnd(lines, start, limit, level);
    const body = lines.slice(start + 1, end);
    const present = new Set(cleanBullets(body).map(bulletKey));
    const fresh = cleanBullets(added).filter((item) => !present.has(bulletKey(item)));
    if (fresh.length === 0) return;
    const kept = body.filter((line) => !line.trim() || !isPlaceholder(line));
    while (kept.length > 0 && !kept.at(-1)!.trim()) kept.pop();
    const gap = end < lines.length && body.length > 0 && !body.at(-1)!.trim() ? [''] : [];
    lines.splice(start + 1, end - start - 1, ...kept, ...fresh, ...gap);
  };
  const epochStart = () => find(/^##\s+Epoch:/i, 0, lines.length);

  if (entity.invariants.length > 0) {
    let start = find(/^##\s+Invariants/i, 0, lines.length);
    if (start < 0) {
      start = epochStart() < 0 ? lines.length : epochStart();
      lines.splice(start, 0, '## Invariants');
    }
    append(start, lines.length, 2, entity.invariants);
  }
  for (const [title, added] of [['Showrunner', entity.showrunner], ['Stage', entity.stage]] as const) {
    if (added.length === 0) continue;
    let epoch = epochStart();
    if (epoch < 0) epoch = lines.push(`## Epoch: ${entity.epoch ?? 'main'}`) - 1;
    const limit = sectionEnd(lines, epoch, lines.length, 2);
    let start = find(new RegExp(`^###\\s+${title}`, 'i'), epoch, limit);
    if (start < 0) {
      start = limit;
      lines.splice(start, 0, `### ${title}`);
    }
    append(start, sectionEnd(lines, epoch, lines.length, 2), 3, added);
  }
  return mergeFrontmatter(`${lines.join('\n')}\n`, entity);
}

/** Fills a missing `source:` and records a stated status over `active`; other lines stay as written. */
function mergeFrontmatter(text: string, entity: SeededEntity): string {
  return text.replace(/^---\n([\s\S]*?)\n---/, (_, body: string) => {
    const lines = body.split('\n');
    const statusAt = lines.findIndex((line) => /^status:/.test(line));
    if (!isDefaultStatus(entity.status)) {
      const line = YAML.stringify({ status: entity.status }, { lineWidth: 0 }).trimEnd();
      if (statusAt < 0) lines.push(line);
      else if (/^status:\s*["']?active["']?\s*$/i.test(lines[statusAt]!)) lines[statusAt] = line;
    }
    if (entity.source && !lines.some((line) => /^source:/.test(line))) {
      lines.push(YAML.stringify({ source: entity.source }, { lineWidth: 0 }).trimEnd());
    }
    return `---\n${lines.join('\n')}\n---`;
  });
}

/**
 * Writes parsed entities, synchronously so merges cannot interleave. Only slugs in
 * `mergeable` are added to when the file exists; other files on disk are never touched.
 */
export function mergeEntities(repoDir: string, entities: SeededEntity[], mergeable: Set<string>): void {
  for (const entity of entities) {
    const file = path.join(repoDir, 'entities', `${entity.slug}.md`);
    if (!fs.existsSync(file)) {
      writeTextNormalized(file, renderEntity(entity));
      mergeable.add(entity.slug);
      continue;
    }
    if (!mergeable.has(entity.slug)) continue;
    const text = readTextNormalized(file);
    let redirect = false;
    try { redirect = parseEntityMarkdown(entity.slug, text).isRedirect; } catch { /* the linter reports it */ }
    if (redirect) continue;
    const next = appendToEntityText(text, entity);
    if (next !== text) writeTextNormalized(file, next);
  }
}

export async function seedEntitiesFromFile(
  ctx: GenesisCallContext,
  repoDir: string,
  relPath: string,
  mergeable: Set<string>,
  options: { citeSource?: boolean; t0Anchor?: string } = {}
): Promise<void> {
  mergeEntities(repoDir, await extractEntities(ctx, repoDir, [relPath], options), mergeable);
}

// ---------------------------------------------------------------------------
// Compiler Layer 1A: Archive Reading Brief (T0-independent)
// ---------------------------------------------------------------------------

export const IR_SCHEMA_VERSION = 2;

const BRIEF_JSON_SCHEMA = {
  type: 'object',
  properties: {
    entity_kinds: stringArray,
    time_scheme: { type: 'string' },
    epistemic_cues: { type: 'string' },
    seed_entities: {
      type: 'array',
      items: {
        type: 'object',
        properties: { slug: { type: 'string' }, kind: { type: 'string' }, aliases: stringArray },
        required: ['slug', 'kind'],
        additionalProperties: false,
      },
    },
  },
  required: ['entity_kinds', 'time_scheme', 'epistemic_cues', 'seed_entities'],
  additionalProperties: false,
};

export function taxonomyBlock(taxonomy?: GenesisTaxonomyConfig, includeT0 = true): string {
  if (!taxonomy) return '';
  const lines = [
    taxonomy.entity_kinds?.length ? `entity_kinds: ${taxonomy.entity_kinds.join(', ')}` : '',
    includeT0 && taxonomy.t0_override ? `t0_override: ${taxonomy.t0_override}` : '',
    taxonomy.epistemic_notes ? `epistemic_notes: ${taxonomy.epistemic_notes}` : '',
    taxonomy.time_notes ? `time_notes: ${taxonomy.time_notes}` : '',
  ].filter(Boolean);
  return lines.length > 0 ? ['User taxonomy (overrides your own reading):', ...lines].join('\n') : '';
}

/** User config wins over the model's reading, whatever the model returned. */
function applyTaxonomy(brief: ArchiveBrief, taxonomy?: GenesisTaxonomyConfig): ArchiveBrief {
  const join = (...parts: Array<string | undefined>) => parts.filter(Boolean).join(' ');
  return {
    ...brief,
    entity_kinds: taxonomy?.entity_kinds?.length ? taxonomy.entity_kinds : brief.entity_kinds,
    time_scheme: join(brief.time_scheme, taxonomy?.time_notes),
    epistemic_cues: join(brief.epistemic_cues, taxonomy?.epistemic_notes),
  };
}

export async function seedWorkBrief(
  ctx: GenesisCallContext,
  user: string,
  taxonomy?: GenesisTaxonomyConfig
): Promise<ArchiveBrief> {
  const brief = await callJson(ctx, 'genesis_brief', loadPrompt('genesis_brief', ctx.promptsDir), user, 'genesis_brief', BRIEF_JSON_SCHEMA,
    (value) => ArchiveBriefSchema.parse(value), { maxTokens: 2048 });
  return applyTaxonomy(brief, taxonomy);
}

export function emptyBrief(): ArchiveBrief {
  return { entity_kinds: [], time_scheme: '', epistemic_cues: '', seed_entities: [] };
}

export function mergeBriefs(briefs: ArchiveBrief[]): ArchiveBrief {
  if (briefs.length === 0) return emptyBrief();
  if (briefs.length === 1) return briefs[0]!;
  const kinds = [...new Set(briefs.flatMap((b) => b.entity_kinds).filter(Boolean))];
  const timeScheme = [...new Set(briefs.map((b) => b.time_scheme.trim()).filter(Boolean))].join('; ');
  const epistemicCues = [...new Set(briefs.map((b) => b.epistemic_cues.trim()).filter(Boolean))].join('; ');
  const seeds = new Map<string, ArchiveBrief['seed_entities'][number]>();
  for (const brief of briefs) {
    for (const seed of brief.seed_entities) {
      const slug = toSlug(seed.slug);
      if (!slug || slug === 'index') continue;
      const existing = seeds.get(slug);
      if (!existing) {
        seeds.set(slug, { slug, kind: seed.kind, ...(seed.aliases?.length ? { aliases: [...new Set(seed.aliases)] } : {}) });
      } else {
        const aliases = [...new Set([...(existing.aliases ?? []), ...(seed.aliases ?? [])])];
        seeds.set(slug, {
          slug,
          kind: existing.kind || seed.kind,
          ...(aliases.length ? { aliases } : {}),
        });
      }
    }
  }
  return { entity_kinds: kinds, time_scheme: timeScheme, epistemic_cues: epistemicCues, seed_entities: [...seeds.values()] };
}

// ---------------------------------------------------------------------------
// Per-Archive Layer 1 Cache (apps/harness/.state/archive-ir/<sha256>.json)
// ---------------------------------------------------------------------------

const DEFAULT_ARCHIVE_CACHE_DIR = path.resolve(import.meta.dir, '../.state/archive-ir');

export function resolveArchiveCacheDir(cacheDir?: string): string {
  return cacheDir ?? DEFAULT_ARCHIVE_CACHE_DIR;
}

const ArchiveLayer1CacheSchema = z.object({
  version: z.literal(IR_SCHEMA_VERSION),
  brief: ArchiveBriefSchema,
  map_ir: z.record(z.string(), MapChunkOutputSchema),
});

export function computeArchiveCacheKey(
  repoDir: string,
  archiveDir: string,
  promptsDir?: string,
  taxonomy?: GenesisTaxonomyConfig,
  maxChunkTokens = MAP_CHUNK_TOKENS
): string {
  const sections = listArchiveSections(repoDir, archiveDir)
    .map((s) => ({
      rel: s.path.slice(archiveDir.length + 1).replace(/\\/g, '/'),
      content: readTextNormalized(path.join(repoDir, s.path)),
    }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const briefPrompt = loadPrompt('genesis_brief', promptsDir);
  const mapPrompt = loadPrompt('genesis_map', promptsDir);
  const nonT0Taxonomy = taxonomy
    ? {
        entity_kinds: taxonomy.entity_kinds ?? [],
        epistemic_notes: taxonomy.epistemic_notes ?? '',
        time_notes: taxonomy.time_notes ?? '',
      }
    : null;
  const payload = JSON.stringify({
    version: IR_SCHEMA_VERSION,
    maxChunkTokens,
    briefPrompt,
    mapPrompt,
    nonT0Taxonomy,
    sections,
  });
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function readArchiveLayer1Cache(
  cacheDir: string,
  key: string,
  archiveDir: string,
  expectedSectionPaths: string[]
): { brief: ArchiveBrief; map_ir: Record<string, MapChunkOutput> } | undefined {
  const file = path.join(cacheDir, `${key}.json`);
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed = ArchiveLayer1CacheSchema.safeParse(JSON.parse(readTextNormalized(file)));
    if (!parsed.success) return undefined;
    const prefix = `${archiveDir}/`;
    const map_ir: Record<string, MapChunkOutput> = {};
    for (const [rel, ir] of Object.entries(parsed.data.map_ir)) {
      map_ir[`${prefix}${rel}`] = ir;
    }
    if (!expectedSectionPaths.every((p) => p in map_ir)) return undefined;
    return { brief: parsed.data.brief, map_ir };
  } catch {
    return undefined;
  }
}

export function writeArchiveLayer1Cache(
  cacheDir: string,
  key: string,
  archiveDir: string,
  brief: ArchiveBrief,
  mapIr: Record<string, MapChunkOutput>
): void {
  const prefix = `${archiveDir}/`;
  const relativeIr: Record<string, MapChunkOutput> = {};
  for (const [fullPath, ir] of Object.entries(mapIr)) {
    if (fullPath.startsWith(prefix)) {
      relativeIr[fullPath.slice(prefix.length).replace(/\\/g, '/')] = ir;
    }
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  writeTextNormalized(
    path.join(cacheDir, `${key}.json`),
    JSON.stringify({ version: IR_SCHEMA_VERSION, brief, map_ir: relativeIr }, null, 2) + '\n'
  );
}

// ---------------------------------------------------------------------------
// Compiler Layer 1B: T0-independent sub-chunked map
// ---------------------------------------------------------------------------

export const MAP_CHUNK_TOKENS = 950;
const MAP_MAX_TOKENS = 4096;

const MAP_JSON_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        properties: { entities: stringArray, claim: { type: 'string' }, tag: { type: 'string', enum: CLAIM_TAGS } },
        required: ['entities', 'claim', 'tag'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'claims'],
  additionalProperties: false,
};

/** Cuts one oversized block at lines, then sentences, then characters. */
function splitBlock(text: string, max: number): string[] {
  if (countTokens(text) <= max) return [text];
  for (const [pattern, glue] of [[/\n/, '\n'], [/(?<=[.!?。！？])\s+/, ' ']] as const) {
    const parts = text.split(pattern);
    if (parts.length < 2) continue;
    const out: string[] = [];
    let current = '';
    for (const part of parts.flatMap((p) => splitBlock(p, max))) {
      const next = current ? `${current}${glue}${part}` : part;
      if (current && countTokens(next) > max) {
        out.push(current);
        current = part;
      } else current = next;
    }
    return current ? [...out, current] : out;
  }
  const size = max * 2;
  return Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
}

/**
 * Splits a section in memory on paragraph boundaries. Every continuation chunk repeats the
 * headings in force, so a later-phase passage never loses the heading that says it is later.
 */
export function splitIntoChunks(text: string, max = MAP_CHUNK_TOKENS): string[] {
  if (countTokens(text) <= max) return [text];
  const headings: Array<{ level: number; line: string }> = [];
  const blocks: Array<{ text: string; context: string[] }> = [];
  for (const paragraph of text.split(/\n\s*\n|\n(?=#{1,6}\s)/)) {
    if (!paragraph.trim()) continue;
    const context = headings.map((h) => h.line);
    const own = paragraph.match(/^\s*(#{1,6})\s/)?.[1]?.length;
    for (const [i, part] of splitBlock(paragraph, max).entries()) {
      blocks.push({ text: part, context: i === 0 ? context.filter((_, j) => !own || headings[j]!.level < own) : headings.map((h) => h.line) });
      for (const line of part.split('\n')) {
        const level = line.match(/^(#{1,6})\s/)?.[1]?.length;
        if (!level) continue;
        while (headings.length > 0 && headings.at(-1)!.level >= level) headings.pop();
        headings.push({ level, line });
      }
    }
  }
  const chunks: string[] = [];
  let current: string[] = [];
  for (const block of blocks) {
    if (current.length > 0 && countTokens([...current, block.text].join('\n\n')) > max) {
      chunks.push(current.join('\n\n'));
      current = [];
    }
    if (current.length === 0 && block.context.length > 0) current.push(block.context.join('\n'));
    current.push(block.text);
  }
  if (current.length > 0) chunks.push(current.join('\n\n'));
  return chunks;
}

const oneLine = (text: string) => stripLinks(text).replace(/\s+/g, ' ').trim().replace(/^(?:#+|[-*+])\s+/, '');

/** Trims a summary at a clause or sentence boundary, never mid-phrase. */
export function trimSummaryAtBoundary(text: string, maxWords = 40): string {
  const cleaned = text.replace(/[\[\]{}]/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length <= maxWords) return cleaned;
  const sliced = words.slice(0, maxWords).join(' ');
  const minPos = Math.floor(sliced.length * 0.4);
  let cut = -1;
  for (const re of [/[.!?。！？;](?=\s|$)/g, /,(?=\s|$)/g]) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(sliced)) !== null) {
      if (match.index >= minPos) cut = match.index + (match[0] === ',' || match[0] === ';' ? 0 : 1);
    }
    if (cut > 0) break;
  }
  return (cut > 0 ? sliced.slice(0, cut) : sliced).replace(/[,;:\s]+$/, '').trim();
}

/** Maps one on-disk section; its chunks' summaries and claims are merged back under its path. */
export async function mapSection(
  ctx: GenesisCallContext,
  repoDir: string,
  section: ArchiveSection,
  brief: ArchiveBrief
): Promise<MapChunkOutput> {
  const chunks = splitIntoChunks(readTextNormalized(path.join(repoDir, section.path)).trim());
  const system = loadPrompt('genesis_map', ctx.promptsDir);
  const summaries: string[] = [];
  const claims: MapClaim[] = [];
  for (const [i, chunk] of chunks.entries()) {
    // Shared context first, so parallel calls can reuse the slot's prefix cache.
    const user = [
      `ArchiveBrief:\n${JSON.stringify(brief)}`,
      '',
      `SOURCE: ${section.path} — ${section.heading}${chunks.length > 1 ? ` (chunk ${i + 1} of ${chunks.length})` : ''}`,
      chunk,
    ].join('\n');
    const result = await callJson(ctx, 'genesis_map', system, user, 'genesis_map', MAP_JSON_SCHEMA,
      (value) => MapChunkOutputSchema.parse(value), { temperature: 0.15, maxTokens: MAP_MAX_TOKENS, enableThinking: false });
    const summary = trimSummaryAtBoundary(oneLine(result.summary), 28);
    if (summary) summaries.push(summary);
    claims.push(...result.claims.map((c) => ({ ...c, claim: oneLine(c.claim) })).filter((c) => c.claim));
  }
  const combined = summaries.length <= 1
    ? (summaries[0] ?? '')
    : trimSummaryAtBoundary(summaries.map((s) => s.replace(/[.;]+$/, '')).join('; '), 45);
  return { summary: combined, claims };
}

// ---------------------------------------------------------------------------
// Layer 2: Temporal / Branch Projection (T0 Lens)
// ---------------------------------------------------------------------------

export const PROJECT_CLAIMS_BATCH_SIZE = 50;
const PROJECT_EXCERPT_TOKENS = 1500;
const intArray = { type: 'array', items: { type: 'integer', minimum: 0 } };

const PROJECTION_SPEC_JSON_SCHEMA = {
  type: 'object',
  properties: {
    t0_state: { type: 'string' },
    established_prior_and_now: stringArray,
    deferred_after_t0: stringArray,
    excluded_by_premise: stringArray,
    projection_notes: { type: 'string' },
  },
  required: ['t0_state', 'established_prior_and_now', 'deferred_after_t0', 'excluded_by_premise', 'projection_notes'],
  additionalProperties: false,
};

const PROJECTED_CLAIM_IDS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    active_ids: intArray,
    deferred_ids: intArray,
    excluded_ids: intArray,
  },
  required: ['active_ids', 'deferred_ids', 'excluded_ids'],
  additionalProperties: false,
};

export interface ProjectionResult {
  spec: ProjectionSpec;
  activeIds: Set<number>;
  deferredIds: Set<number>;
  excludedIds: Set<number>;
  stats: {
    activeCount: number;
    deferredCount: number;
    excludedCount: number;
    unresolvedFailClosedCount: number;
  };
}

export interface IndexedProjectableClaim {
  id: number;
  source: string;
  claim: MapClaim;
}

const phaseMarkers = (text: string) => text.match(/\[[^\[\]]{0,12}\d[^\[\]]{0,12}\]/g) ?? [];

/** Collects all FACT and OVERRIDE claims in document order with deterministic integer IDs 0..N-1. */
export function collectProjectableClaims(mapped: Array<[string, MapChunkOutput]>): IndexedProjectableClaim[] {
  const out: IndexedProjectableClaim[] = [];
  for (const [source, ir] of mapped) {
    for (const claim of ir.claims) {
      if (claim.tag === 'FACT' || claim.tag === 'OVERRIDE') {
        out.push({ id: out.length, source, claim });
      }
    }
  }
  return out;
}

/** Layer 2A: projects User Premise + Author Intent onto the archive's timeline/branches. */
export async function projectWork(
  ctx: GenesisCallContext,
  repoDir: string,
  premise: string,
  authorIntent: string,
  mapped: Array<[string, MapChunkOutput]>,
  taxonomy?: GenesisTaxonomyConfig
): Promise<ProjectionSpec> {
  const indexSummaries = listArchiveDirs(repoDir)
    .map((dir) => {
      const indexFile = path.join(repoDir, dir, 'INDEX.md');
      return fs.existsSync(indexFile) ? `### ${dir}/INDEX.md\n${readTextNormalized(indexFile).trim()}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
  const mapSummaries = mapped
    .filter(([, ir]) => ir.summary.trim().length > 0)
    .map(([src, ir]) => `- ${src}: ${ir.summary.trim()}`)
    .join('\n');

  const temporalClaims: string[] = [];
  for (const [, ir] of mapped) {
    for (const c of ir.claims) {
      if (c.tag === 'IDEA' || c.tag === 'CRAFT') continue;
      if (c.tag === 'OVERRIDE' || phaseMarkers(c.claim).length > 0) {
        const line = `- [${c.tag}] ${c.claim}`;
        if (countTokens([...temporalClaims, line].join('\n')) > PROJECT_EXCERPT_TOKENS) break;
        temporalClaims.push(line);
      }
    }
  }

  const user = [
    `User Premise (sovereign):\n${premise.trim() || '(none)'}`,
    ...(taxonomy?.t0_override ? ['', `T0 override (binding): ${taxonomy.t0_override}`] : []),
    '',
    `author_intent.md:\n${stripLinks(authorIntent).trim() || '(none)'}`,
    ...(indexSummaries ? ['', `Archive INDEX:\n${indexSummaries}`] : mapSummaries ? ['', `Archive summaries:\n${mapSummaries}`] : []),
    ...(temporalClaims.length > 0 ? ['', `Temporal / milestone claims excerpt:\n${temporalClaims.join('\n')}`] : []),
  ].join('\n');

  return callJson(
    ctx,
    'genesis_project',
    loadPrompt('genesis_project', ctx.promptsDir),
    user,
    'genesis_project',
    PROJECTION_SPEC_JSON_SCHEMA,
    (value) => ProjectionSpecSchema.parse(value),
    { temperature: 0.2, maxTokens: 2048, enableThinking: true, reasoningBudgetTokens: 1024 }
  );
}

/**
 * Validates explicit coverage of every ID 0..batchSize-1.
 * Out-of-range IDs are ignored; missing or conflicting IDs are returned in `unresolved`.
 */
export function validateClaimPartition(
  batchSize: number,
  raw: ProjectedClaimIds
): { active: Set<number>; deferred: Set<number>; excluded: Set<number>; unresolved: number[] } {
  const inRange = (ids: number[]) => new Set(ids.filter((id) => Number.isInteger(id) && id >= 0 && id < batchSize));
  const rawActive = inRange(raw.active_ids);
  const rawDeferred = inRange(raw.deferred_ids);
  const rawExcluded = inRange(raw.excluded_ids);

  const active = new Set<number>();
  const deferred = new Set<number>();
  const excluded = new Set<number>();
  const unresolved: number[] = [];

  for (let id = 0; id < batchSize; id++) {
    const inA = rawActive.has(id);
    const inD = rawDeferred.has(id);
    const inE = rawExcluded.has(id);
    const count = Number(inA) + Number(inD) + Number(inE);
    if (count !== 1) {
      unresolved.push(id);
    } else if (inA) {
      active.add(id);
    } else if (inD) {
      deferred.add(id);
    } else {
      excluded.add(id);
    }
  }
  return { active, deferred, excluded, unresolved };
}

/** Layer 2B: partitions one batch of 40–60 claims with 1 retry on missing/conflicting IDs, failing closed to deferred. */
export async function projectClaimBatch(
  ctx: GenesisCallContext,
  spec: ProjectionSpec,
  batch: IndexedProjectableClaim[]
): Promise<{ active: number[]; deferred: number[]; excluded: number[]; unresolvedFailClosedCount: number }> {
  if (batch.length === 0) return { active: [], deferred: [], excluded: [], unresolvedFailClosedCount: 0 };
  const system = loadPrompt('genesis_project_claims', ctx.promptsDir);
  const runBatch = async (items: IndexedProjectableClaim[]) => {
    const user = [
      `ProjectionSpec:\n${JSON.stringify(spec)}`,
      '',
      `Claims (${items.length}):`,
      ...items.map((item, idx) => `[${idx}] [${item.claim.tag}] ${item.claim.claim}`),
    ].join('\n');
    const parsed = await callJson(
      ctx,
      'genesis_project_claims',
      system,
      user,
      'genesis_project_claims',
      PROJECTED_CLAIM_IDS_JSON_SCHEMA,
      (value) => ProjectedClaimIdsSchema.parse(value),
      { temperature: 0.15, maxTokens: 2048, enableThinking: true, reasoningBudgetTokens: 768 }
    );
    return validateClaimPartition(items.length, parsed);
  };

  const first = await runBatch(batch);
  const active = [...first.active].map((idx) => batch[idx]!.id);
  const deferred = [...first.deferred].map((idx) => batch[idx]!.id);
  const excluded = [...first.excluded].map((idx) => batch[idx]!.id);
  let unresolvedFailClosedCount = 0;

  if (first.unresolved.length > 0) {
    const retryItems = first.unresolved.map((idx) => batch[idx]!);
    const second = await runBatch(retryItems);
    for (const idx of second.active) active.push(retryItems[idx]!.id);
    for (const idx of second.deferred) deferred.push(retryItems[idx]!.id);
    for (const idx of second.excluded) excluded.push(retryItems[idx]!.id);
    // Fail closed: any ID still unresolved after one retry goes to deferred (Call B), NEVER active (Call A).
    for (const idx of second.unresolved) {
      deferred.push(retryItems[idx]!.id);
      unresolvedFailClosedCount += 1;
    }
  }

  return { active, deferred, excluded, unresolvedFailClosedCount };
}

// ---------------------------------------------------------------------------
// Deterministic routing: firewalls and slug normalization
// ---------------------------------------------------------------------------

export interface EntityBucket {
  slug: string;
  kind: string;
  aliases: string[];
  /** Active FACT and OVERRIDE claims at T0: the only claims Invariants/Stage reduce ever sees. */
  open: MapClaim[];
  /** SECRET, BELIEF, and deferred (post-T0) claims: reach ### Showrunner only. */
  withheld: MapClaim[];
  /** Claim count per source section. */
  sources: Map<string, number>;
}

export interface RoutedClaims {
  buckets: Map<string, EntityBucket>;
  craft: string[];
  future: string[];
  sectionSlugs: Map<string, string[]>;
  /** Phase markers such as "[P7]" that only deferred/post-T0 claims carry. */
  futureMarkers: string[];
}

/** Articles and plurals do not make a different entity. */
export function slugKey(slug: string): string {
  const bare = slug.replace(/^(?:the|a|an)_(?=.)/, '');
  return bare.length > 3 && /[^s]s$/.test(bare) ? bare.slice(0, -1) : bare;
}

export function routeClaims(
  mapped: Array<[string, MapChunkOutput]>,
  brief: ArchiveBrief,
  existingSlugs: string[] = [],
  projection?: Pick<ProjectionResult, 'activeIds' | 'deferredIds' | 'excludedIds'>
): RoutedClaims {
  const exact = new Map<string, string>();
  const byKey = new Map<string, string>();
  const known = (name: string, slug: string) => {
    if (!exact.has(name)) exact.set(name, slug);
    if (!byKey.has(slugKey(name))) byKey.set(slugKey(name), slug);
  };
  const seeds = new Map<string, ArchiveBrief['seed_entities'][number]>();
  for (const seed of brief.seed_entities) {
    const slug = toSlug(seed.slug);
    if (!slug || slug === 'index') continue;
    seeds.set(slug, seed);
    known(slug, slug);
  }
  for (const [slug, seed] of seeds) for (const alias of seed.aliases ?? []) if (toSlug(alias)) known(toSlug(alias), slug);
  for (const slug of existingSlugs) known(slug, slug);

  // New entities take the shortest article-less spelling seen anywhere.
  const fresh = new Map<string, string>();
  for (const [, ir] of mapped) {
    for (const name of ir.claims.flatMap((c) => c.entities).map(toSlug)) {
      if (!name || name === 'index' || exact.has(name) || byKey.has(slugKey(name))) continue;
      const bare = name.replace(/^(?:the|a|an)_(?=.)/, '');
      const best = fresh.get(slugKey(name));
      if (!best || bare.length < best.length) fresh.set(slugKey(name), bare);
    }
  }
  const canonical = (raw: string) => {
    const name = toSlug(raw);
    if (!name || name === 'index') return '';
    return exact.get(name) ?? byKey.get(slugKey(name)) ?? fresh.get(slugKey(name)) ?? name;
  };

  const buckets = new Map<string, EntityBucket>();
  const bucket = (slug: string) => {
    let found = buckets.get(slug);
    if (!found) {
      const seed = seeds.get(slug);
      found = {
        slug,
        kind: seed?.kind.trim() || (slug === 'world' ? 'setting' : ''),
        aliases: seed?.aliases ?? [],
        open: [],
        withheld: [],
        sources: new Map(),
      };
      buckets.set(slug, found);
    }
    return found;
  };

  const craft: string[] = [];
  const future: string[] = [];
  const openMarkers = new Set<string>();
  const laterMarkers = new Set<string>();
  const sectionSlugs = new Map<string, string[]>();
  let factIdx = 0;

  for (const [source, ir] of mapped) {
    const touched = new Set<string>();
    for (const claim of ir.claims) {
      // Unconfirmed ideas stay in archives/ and nowhere else.
      if (claim.tag === 'IDEA') continue;
      if (claim.tag === 'CRAFT') {
        craft.push(claim.claim);
        continue;
      }

      const isProjectable = claim.tag === 'FACT' || claim.tag === 'OVERRIDE';
      let isDeferred = false;
      if (isProjectable) {
        const id = factIdx++;
        if (projection?.excludedIds.has(id)) continue;
        isDeferred = projection ? projection.deferredIds.has(id) : false;
        if (isDeferred) {
          future.push(claim.claim);
          phaseMarkers(claim.claim).forEach((m) => laterMarkers.add(m));
        } else {
          phaseMarkers(claim.claim).forEach((m) => openMarkers.add(m));
        }
      }

      let targets = [...new Set(claim.entities.map(canonical).filter(Boolean))];
      // A belief is only its believer's (listed first), never a fact about the world.
      if (claim.tag === 'BELIEF') targets = targets.filter((slug) => slug !== 'world').slice(0, 1);
      // A rule with no named owner belongs to the world; a post-T0 event without one is roadmap only.
      else if (targets.length === 0 && !isDeferred) targets = [canonical('world')];

      const goesToOpen = isProjectable && !isDeferred;
      for (const slug of targets) {
        const entry = bucket(slug);
        (goesToOpen ? entry.open : entry.withheld).push(claim);
        entry.sources.set(source, (entry.sources.get(source) ?? 0) + 1);
        touched.add(slug);
      }
    }
    sectionSlugs.set(source, [...touched].sort());
  }
  return { buckets, craft, future, sectionSlugs, futureMarkers: [...laterMarkers].filter((m) => !openMarkers.has(m)) };
}

// ---------------------------------------------------------------------------
// Compiler Pass 3: per-entity reduce
// ---------------------------------------------------------------------------

export const REDUCE_BATCH_TOKENS = 2500;

const reduceSchema = (keys: string[], extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: { ...extra, ...Object.fromEntries(keys.map((key) => [key, stringArray])) },
  required: [...Object.keys(extra), ...keys],
  additionalProperties: false,
});
const OPEN_JSON_SCHEMA = reduceSchema(['invariants', 'stage'], { kind: { type: 'string' } });
const SHOWRUNNER_JSON_SCHEMA = reduceSchema(['showrunner']);
const OpenSchema = z.object({ kind: z.string().default(''), invariants: z.array(z.string()), stage: z.array(z.string()) });
const ShowrunnerSchema = z.object({ showrunner: z.array(z.string()) });

const claimLine = (claim: MapClaim) => `- [${claim.tag}] ${claim.claim}`;
const bullets = (entries: string[]) => cleanBullets(entries.map(oneLine).filter(Boolean).map((text) => `- ${text}`));

function uniqueClaims(claims: MapClaim[]): MapClaim[] {
  const seen = new Map<string, MapClaim>();
  for (const claim of claims) {
    const key = `${claim.tag}\n${bulletKey(claim.claim)}`;
    if (!seen.has(key)) seen.set(key, claim);
  }
  return [...seen.values()];
}

/** Batches within the token target. Overrides join every batch, so none is applied to only part. */
function claimBatches(claims: MapClaim[]): MapClaim[][] {
  const overrides = claims.filter((c) => c.tag === 'OVERRIDE');
  const base = countTokens(overrides.map(claimLine).join('\n'));
  const batches: MapClaim[][] = [];
  let size = 0;
  for (const claim of claims.filter((c) => c.tag !== 'OVERRIDE')) {
    const tokens = countTokens(claimLine(claim));
    if (batches.length === 0 || (size + tokens > REDUCE_BATCH_TOKENS && batches.at(-1)!.length > overrides.length)) {
      batches.push([...overrides]);
      size = base;
    }
    batches.at(-1)!.push(claim);
    size += tokens;
  }
  return batches.length > 0 ? batches : [overrides];
}

/** Reduces in batches until one request holds everything, or a round stops shrinking. */
async function treeReduce<T>(
  claims: MapClaim[],
  run: (batch: MapClaim[]) => Promise<T>,
  asClaims: (result: T) => MapClaim[],
  concat: (results: T[]) => T
): Promise<T> {
  let pending = claims;
  for (;;) {
    const batches = claimBatches(pending);
    if (batches.length === 1) return run(batches[0]!);
    const results: T[] = [];
    for (const batch of batches) results.push(await run(batch));
    const next = uniqueClaims([...pending.filter((c) => c.tag === 'OVERRIDE'), ...results.flatMap(asClaims)]);
    if (countTokens(next.map(claimLine).join('\n')) >= countTokens(pending.map(claimLine).join('\n'))) return concat(results);
    pending = next;
  }
}

/**
 * One entity, two isolated requests: Invariants/Stage is written from open claims alone, so
 * nothing secret, believed or later than T0 can reach it; Showrunner gets the rest.
 */
export async function reduceEntity(
  ctx: GenesisCallContext,
  bucket: EntityBucket,
  premise: string,
  brief: ArchiveBrief,
  futureMarkers: string[] = [],
  t0State = ''
): Promise<SeededEntity> {
  const system = loadPrompt('genesis_reduce_entity', ctx.promptsDir);
  const request = (sections: string, claims: MapClaim[]) => [
    `User Premise (sovereign):\n${premise.trim() || '(none)'}`,
    '',
    `t0_state: ${t0State || '(none)'}`,
    `entity_slug: ${bucket.slug}`,
    `kind: ${bucket.kind || `(choose one: ${brief.entity_kinds.join(', ') || 'character, setting, faction, item, rule'})`}`,
    `Sections: ${sections}`,
    '',
    'Claims:',
    ...claims.map(claimLine),
  ].join('\n');

  const open = uniqueClaims(bucket.open);
  const openResult = open.length === 0 ? { kind: '', invariants: [], stage: [] } : await treeReduce(
    open,
    (claims) => callJson(ctx, 'genesis_reduce_entity', system, request('Invariants, Stage', claims), 'genesis_reduce_open', OPEN_JSON_SCHEMA,
      (value) => OpenSchema.parse(value), { maxTokens: 2048 }),
    (r) => [
      ...r.invariants.map((claim) => ({ entities: [bucket.slug], claim, tag: 'FACT' as const })),
      ...r.stage.map((claim) => ({ entities: [bucket.slug], claim: `(state at T0) ${claim.replace(/^\(state at T0\)\s*/i, '')}`, tag: 'FACT' as const })),
    ],
    (all) => ({ kind: all[0]?.kind ?? '', invariants: all.flatMap((r) => r.invariants), stage: all.flatMap((r) => r.stage) })
  );

  const withheld = uniqueClaims(bucket.withheld);
  const hidden = withheld.length === 0 ? { showrunner: [] } : await treeReduce(
    withheld,
    (claims) => callJson(ctx, 'genesis_reduce_entity', system, request('Showrunner', claims), 'genesis_reduce_showrunner', SHOWRUNNER_JSON_SCHEMA,
      (value) => ShowrunnerSchema.parse(value), { maxTokens: 2048 }),
    (r) => r.showrunner.map((claim) => ({ entities: [bucket.slug], claim, tag: 'SECRET' as const })),
    (all) => ({ showrunner: all.flatMap((r) => r.showrunner) })
  );

  // Belt and braces: the open reply may not repeat a withheld claim or carry a later phase marker.
  const barred = new Set(withheld.map((c) => bulletKey(c.claim)));
  const safe = (entries: string[]) => bullets(entries)
    .filter((item) => !barred.has(bulletKey(item)) && !futureMarkers.some((marker) => item.includes(marker)));
  const invariants = safe(openResult.invariants);
  const stage = safe(openResult.stage);
  // A present entity needs an Invariants line for the stage desk to link.
  if (invariants.length === 0 && stage.length > 0) invariants.push(stage.shift()!);

  const [source] = [...bucket.sources].sort((a, b) => b[1] - a[1])[0] ?? [];
  return {
    slug: bucket.slug,
    kind: bucket.kind || openResult.kind.trim() || 'character',
    status: 'active',
    aliases: bucket.aliases,
    source: source && `[[${source}]]`,
    invariants,
    showrunner: bullets(hidden.showrunner),
    stage,
  };
}

/** What the compiler last wrote for an entity, so it may replace its own file but no one else's. */
export interface WrittenEntity {
  file: string;
  /** Hash of the claims behind it; unchanged claims are not reduced again. */
  claims: string;
}

const hash = (text: string) => Bun.hash(text).toString(36);
export const claimsHash = (bucket: EntityBucket) => hash([...bucket.open, ...bucket.withheld].map(claimLine).join('\n'));
const entityPath = (repoDir: string, slug: string) => path.join(repoDir, 'entities', `${slug}.md`);

/** True unless the file holds hand-written or edited text, or is already built from these claims. */
export function needsCompile(repoDir: string, bucket: EntityBucket, written: Record<string, WrittenEntity>): boolean {
  const file = entityPath(repoDir, bucket.slug);
  if (!fs.existsSync(file)) return true;
  const last = written[bucket.slug];
  return !!last && last.file === hash(readTextNormalized(file)) && last.claims !== claimsHash(bucket);
}

export function writeCompiledEntity(repoDir: string, entity: SeededEntity, claims: string): WrittenEntity {
  const file = entityPath(repoDir, entity.slug);
  writeTextNormalized(file, renderEntity(entity));
  return { file: hash(readTextNormalized(file)), claims };
}

/**
 * The claims as they stand, without a model call: what a paused run leaves on disk. The same
 * firewall applies, and the next run replaces it with a reduced file.
 */
export function provisionalEntity(bucket: EntityBucket, futureMarkers: string[]): SeededEntity {
  const [source] = [...bucket.sources].sort((a, b) => b[1] - a[1])[0] ?? [];
  return {
    slug: bucket.slug,
    kind: bucket.kind || 'character',
    status: 'active',
    aliases: bucket.aliases,
    source: source && `[[${source}]]`,
    invariants: bullets(bucket.open.map((c) => c.claim)).filter((item) => !futureMarkers.some((m) => item.includes(m))),
    showrunner: bullets(bucket.withheld.map((c) => c.claim)),
    stage: [],
  };
}

// ---------------------------------------------------------------------------
// Compiler Pass 4: semantic archive INDEX.md
// ---------------------------------------------------------------------------

const INDEX_ENTRY = /^- \[(.+)\]\(\.\/([^)]+)\)(.*)$/;
const SUMMARY_WORDS = 40;

/** Adds each section's summary, entities and size to its INDEX.md entry. Safe to run again. */
export function enrichArchiveIndexes(
  repoDir: string,
  mapped: Array<[string, MapChunkOutput]>,
  sectionSlugs: Map<string, string[]>
): void {
  const irs = new Map(mapped);
  for (const dir of listArchiveDirs(repoDir)) {
    const indexFile = path.join(repoDir, dir, 'INDEX.md');
    const sections = listArchiveSections(repoDir, dir);
    if (sections.length === 0) continue;
    const describe = (relPath: string, suffix: string) => {
      const ir = irs.get(`${dir}/${relPath}`);
      const base = suffix.split(' :: ')[0]!;
      if (!ir) return suffix;
      const size = /\btok\b/.test(base) ? '' : ` — ~${countTokens(readTextNormalized(path.join(repoDir, dir, relPath)))} tok`;
      const summary = trimSummaryAtBoundary(ir.summary, SUMMARY_WORDS);
      const slugs = sectionSlugs.get(`${dir}/${relPath}`) ?? [];
      return `${base}${size} :: ${summary}${slugs.length > 0 ? ` {${slugs.join(', ')}}` : ''}`;
    };
    const lines = fs.existsSync(indexFile) ? readTextNormalized(indexFile).replace(/\n+$/, '').split('\n') : ['# Archive INDEX'];
    const listed = new Set<string>();
    const next = lines.map((line) => {
      const match = line.match(INDEX_ENTRY);
      if (!match) return line;
      listed.add(match[2]!);
      return `- [${match[1]}](./${match[2]})${describe(match[2]!, match[3]!)}`;
    });
    if (listed.size === 0) {
      next.push('', '## Section map', ...sections.map((s) => {
        const rel = s.path.slice(dir.length + 1);
        return `- [${s.heading}](./${rel})${describe(rel, '')}`;
      }));
    }
    writeTextNormalized(indexFile, `${next.join('\n')}\n`);
  }
}

// ---------------------------------------------------------------------------
// Open threads and reader taste
// ---------------------------------------------------------------------------

const DEBT_TYPES = ['UNEXPLAINED_DEBT', 'FORWARD_PREREQUISITE', 'DEFERRED'] as const;

const ThreadsSchema = z.object({
  debts: z.array(z.object({
    debt_id: z.string().min(1),
    type: z.enum(DEBT_TYPES),
    summary: z.string().min(1),
    entities: z.array(z.string()).default([]),
  })),
  extracted_reader_taste: z.string().default(''),
});

const THREADS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    debts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { debt_id: { type: 'string' }, type: { type: 'string', enum: DEBT_TYPES }, summary: { type: 'string' }, entities: stringArray },
        required: ['debt_id', 'type', 'summary', 'entities'],
        additionalProperties: false,
      },
    },
    extracted_reader_taste: { type: 'string' },
  },
  required: ['debts', 'extracted_reader_taste'],
  additionalProperties: false,
};

export function hasReaderTaste(repoDir: string): boolean {
  const file = path.join(repoDir, 'reader_taste.md');
  return fs.existsSync(file) && readTextNormalized(file).replace(/^#{1,6}\s.*$/gm, '').trim().length > 0;
}

export function writeReaderTaste(repoDir: string, taste: string): void {
  writeTextNormalized(path.join(repoDir, 'reader_taste.md'), `# Reader Taste\n\n${stripLinks(taste).trim()}\n`);
}

/** Writes debts.yaml and, only when the user has not supplied any, reader_taste.md. */
export async function seedThreadsAndTaste(ctx: GenesisCallContext, repoDir: string, context: string): Promise<void> {
  const slugs = [...loadEntities(repoDir).entities.keys()];
  const result = await callJson(
    ctx,
    'genesis_threads',
    loadPrompt('genesis_threads', ctx.promptsDir),
    `Known slugs: ${slugs.join(', ') || '(none)'}\n\n${context}`,
    'genesis_threads',
    THREADS_JSON_SCHEMA,
    (value) => ThreadsSchema.parse(value)
  );

  const existing = loadDebts(repoDir);
  if (existing.error) throw new Error(`debts.yaml is invalid: ${existing.error}`);
  const debts: DebtEntry[] = [...existing.debts];
  for (const raw of result.debts) {
    const debtId = toSlug(raw.debt_id);
    if (!debtId || debts.some((d) => d.debt_id === debtId) || /\b(TBD|undecided|brainstorm)\b/i.test(raw.summary)) continue;
    debts.push(DebtEntrySchema.parse({
      debt_id: debtId,
      type: raw.type,
      summary: stripLinks(raw.summary).trim(),
      entities: raw.entities.map(toSlug).filter((s) => slugs.includes(s)).map((s) => `[[entities/${s}.md]]`),
      status: raw.type === 'DEFERRED' ? 'DEFERRED' : 'OPEN',
      created_unit: GENESIS_UNIT_ID,
    }));
  }
  writeTextNormalized(path.join(repoDir, 'debts.yaml'), YAML.stringify({ debts }, { lineWidth: 0 }));

  if (!hasReaderTaste(repoDir) && result.extracted_reader_taste.trim()) writeReaderTaste(repoDir, result.extracted_reader_taste);
}

// ---------------------------------------------------------------------------
// Desks
// ---------------------------------------------------------------------------

const DesksSchema = z.object({
  lod0_full: z.array(z.string()),
  lod1_invariants: z.array(z.string()),
  lod2_index_only: z.array(z.string()),
  showrunner_archives: z.array(z.string()).default([]),
});
const DESKS_JSON_SCHEMA = {
  type: 'object',
  properties: { lod0_full: stringArray, lod1_invariants: stringArray, lod2_index_only: stringArray, showrunner_archives: stringArray },
  required: ['lod0_full', 'lod1_invariants', 'lod2_index_only'],
  additionalProperties: false,
};

export const isSettingKind = (kind: string) => ['setting', 'world', 'location', 'rule'].includes(kind.toLowerCase());

/** True when a section holds something other than blank lines and "(none)" style placeholders. */
function hasRealContent(section: string | undefined): boolean {
  return (section ?? '').split('\n').some((line) => {
    const text = line.replace(/^\s*(?:[-*+]|\d+\.)(?:\s+|$)/, '').trim();
    return text !== '' && !/^#/.test(text) && !/^[([]?\s*(?:none(?: yet)?|n\/a|tbd|empty|-+)\s*[)\]]?\.?$/i.test(text);
  });
}

/** The first epoch holding a non-empty section; freshly seeded entities only have `main`. */
function epochWith(entity: ParsedEntity, section: string): string | undefined {
  const main = entity.epochs.find((e) => e.id === 'main' && hasRealContent(e.sections[section]));
  return (main ?? entity.epochs.find((e) => hasRealContent(e.sections[section])))?.id;
}

export interface DeskTiers {
  /** #Invariants and #<epoch>/Stage on desk_stage.md; on desk_showrunner.md too. */
  lod0: string[];
  /** #Invariants only on desk_stage.md; on desk_showrunner.md too. */
  lod1: string[];
  /** Repo-relative archive paths for desk_showrunner.md. */
  showrunnerArchives?: string[];
}

export function renderDesks(repoDir: string, tiers: DeskTiers): { showrunner: string; stage: string } {
  const entities = [...loadEntities(repoDir).entities.values()]
    .filter((e) => !e.isRedirect)
    .sort((a, b) => a.slug.localeCompare(b.slug));
  const link = (target: string) => `- [[${target}]]`;

  // Index-only entities stay off both desks; entities/INDEX.md is how the planner finds them.
  const showrunner = ['# Desk: Showrunner', ''];
  for (const entity of entities) {
    if (!tiers.lod0.includes(entity.slug) && !tiers.lod1.includes(entity.slug)) continue;
    const file = `entities/${entity.slug}.md`;
    showrunner.push(link(entity.invariantsRaw.trim() ? `${file}#Invariants` : file));
    const epoch = epochWith(entity, 'Showrunner');
    if (epoch) showrunner.push(link(`${file}#${epoch}/Showrunner`));
  }
  for (const debt of loadDebts(repoDir).debts) {
    if (debt.status !== 'RESOLVED') showrunner.push(link(`debts.yaml#${debt.debt_id}`));
  }
  for (const archivePath of tiers.showrunnerArchives ?? []) showrunner.push(link(archivePath));

  const stage = ['# Desk: Stage', ''];
  for (const entity of entities) {
    const full = tiers.lod0.includes(entity.slug);
    if (!full && !tiers.lod1.includes(entity.slug)) continue;
    const file = `entities/${entity.slug}.md`;
    if (entity.invariantsRaw.trim()) stage.push(link(`${file}#Invariants`));
    const epoch = full ? epochWith(entity, 'Stage') : undefined;
    if (epoch) stage.push(link(`${file}#${epoch}/Stage`));
  }
  return { showrunner: `${showrunner.join('\n')}\n`, stage: `${stage.join('\n')}\n` };
}

export interface SeededDesks {
  lod0: string[];
  lod1: string[];
  offStage: string[];
}

const MAX_SHOWRUNNER_ARCHIVES = 2;

/**
 * Picks what fits each desk, in priority order, then renders both. Stage: lod0 (Invariants
 * and Stage), then lod1 Invariants; an entity that no longer fits is demoted, never cut in half
 * unseen. Showrunner: lod0, debts, lod1, then archive pointers while room remains.
 */
export function writeSeededDesks(
  repoDir: string,
  tiers: Required<DeskTiers>,
  budgets: { showrunner: number; stage: number }
): { lod0: string[]; lod1: string[] } {
  const ctx = { repoDir, entities: loadEntities(repoDir).entities, debtMap: loadDebts(repoDir).debtMap };
  const cost = (target: string) => {
    const resolved = resolvePointerTarget(ctx, target);
    return resolved.ok ? countTokens(`### [[${resolved.resolvedPointer}]]\n${resolved.content}\n\n`) : 0;
  };
  const linksOf = (desk: string) => [...desk.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]!);

  const lod0: string[] = [];
  const lod1: string[] = [];
  let used = 0;
  const stageCost = (slug: string, full: boolean) =>
    linksOf(renderDesks(repoDir, { lod0: full ? [slug] : [], lod1: full ? [] : [slug] }).stage)
      .filter((target) => target.startsWith(`entities/${slug}.md`))
      .reduce((sum, target) => sum + cost(target), 0);
  for (const [slug, wantsFull] of [...tiers.lod0.map((s) => [s, true] as const), ...tiers.lod1.map((s) => [s, false] as const)]) {
    const full = wantsFull && used + stageCost(slug, true) <= budgets.stage;
    const tokens = stageCost(slug, full);
    // The opening scene always keeps at least one entity, however large.
    if (used + tokens > budgets.stage && lod0.length + lod1.length > 0) {
      console.warn(`[Genesis] ${slug} does not fit desk_stage.md (${budgets.stage} tok); left off stage.`);
      continue;
    }
    const keepFull = full || (wantsFull && lod0.length + lod1.length === 0);
    (keepFull ? lod0 : lod1).push(slug);
    used += stageCost(slug, keepFull);
  }

  const desk = renderDesks(repoDir, { lod0: tiers.lod0, lod1: tiers.lod1, showrunnerArchives: tiers.showrunnerArchives });
  const all = linksOf(desk.showrunner);
  const ofTier = (slugs: string[]) => slugs.flatMap((slug) => all.filter((target) => target.startsWith(`entities/${slug}.md`)));
  const priority = [
    ...ofTier(tiers.lod0),
    ...all.filter((target) => target.startsWith('debts.yaml#')),
    ...ofTier(tiers.lod1),
    ...all.filter((target) => target.startsWith('archives/')),
  ];
  const kept = new Set<string>();
  let spent = 0;
  for (const target of priority) {
    const tokens = cost(target);
    if (spent + tokens > budgets.showrunner) continue;
    kept.add(target);
    spent += tokens;
  }
  const showrunner = desk.showrunner.split('\n').filter((line) => {
    const target = line.match(/\[\[([^\]]+)\]\]/)?.[1];
    return !target || kept.has(target);
  }).join('\n');

  writeTextNormalized(path.join(repoDir, 'desk_showrunner.md'), showrunner);
  writeTextNormalized(path.join(repoDir, 'desk_stage.md'), renderDesks(repoDir, { lod0, lod1 }).stage);
  return { lod0, lod1 };
}

/**
 * One call assigns each entity a level of detail; both desk files are rendered here.
 * `compiled` names compiler-written entities, whose tiers are held to what their files contain.
 */
export async function seedDesks(ctx: GenesisCallContext, repoDir: string, compiled: string[] = []): Promise<SeededDesks> {
  const entities = [...loadEntities(repoDir).entities.values()].filter((e) => !e.isRedirect);
  const slugs = entities.map((e) => e.slug);
  // Nothing open at T0 (only secrets or later arcs): there is nothing Slot 0 may see.
  const hidden = new Set(entities
    .filter((e) => compiled.includes(e.slug) && !hasRealContent(e.invariantsRaw) && !epochWith(e, 'Stage'))
    .map((e) => e.slug));
  const stageless = new Set(entities.filter((e) => compiled.includes(e.slug) && !epochWith(e, 'Stage')).map((e) => e.slug));
  let lod0: string[] = [];
  let lod1: string[] = [];
  let showrunnerArchives: string[] = [];
  if (entities.length > 0) {
    const cast = entities.filter((e) => !isSettingKind(e.frontmatter.kind ?? '') && !hidden.has(e.slug)).map((e) => e.slug);
    const archives = listAllArchiveSections(repoDir).map((section) => section.path);
    const user = [
      readTextNormalized(path.join(repoDir, 'entities', 'INDEX.md')).trim(),
      '',
      readTextNormalized(path.join(repoDir, 'author_intent.md')).trim(),
      ...(archives.length > 0 ? ['', 'Archive section paths:', ...archives.map((p) => `- ${p}`)] : []),
    ].join('\n');
    const picked = await callJson(ctx, 'genesis_desks', loadPrompt('genesis_desks', ctx.promptsDir), user, 'genesis_desks', DESKS_JSON_SCHEMA, (value) => {
      const parsed = DesksSchema.parse(value);
      const known = (list: string[]) => [...new Set(list.map(toSlug))].filter((s) => slugs.includes(s) && !hidden.has(s));
      // Higher detail wins when a slug is listed in more than one tier.
      const full = known(parsed.lod0_full);
      const invariants = known(parsed.lod1_invariants).filter((s) => !full.includes(s));
      const indexOnly = known(parsed.lod2_index_only).filter((s) => !full.includes(s) && !invariants.includes(s));
      if (cast.some((s) => !indexOnly.includes(s)) && !full.some((s) => cast.includes(s))) {
        throw new Error('lod0_full must name at least one entity from the cast.');
      }
      return {
        full,
        invariants,
        archives: [...new Set(parsed.showrunner_archives.map((p) => p.trim().replace(/^\.\//, '')))]
          .filter((p) => archives.includes(p))
          .slice(0, MAX_SHOWRUNNER_ARCHIVES),
      };
    });
    lod0 = picked.full.filter((s) => !stageless.has(s));
    lod1 = [...picked.invariants, ...picked.full.filter((s) => stageless.has(s))];
    showrunnerArchives = picked.archives;
  }
  const budgets = ctx.deskBudgets ?? { showrunner: DESK_BUDGETS['desk_showrunner.md'], stage: DESK_BUDGETS['desk_stage.md'] };
  const fitted = writeSeededDesks(repoDir, { lod0, lod1, showrunnerArchives }, budgets);
  // Omitted slugs count as index-only, so Slot 0 never sees them early.
  return { ...fitted, offStage: slugs.filter((s) => !fitted.lod0.includes(s) && !fitted.lod1.includes(s)) };
}

// ---------------------------------------------------------------------------
// unit_00
// ---------------------------------------------------------------------------

/**
 * The first paragraph under the "Core Premise" heading or label, or nothing. Section titles
 * come in too many shapes to find the section's end reliably, and what follows is planning.
 */
function extractCorePremise(authorIntent: string): string {
  const lines = stripLinks(authorIntent).split('\n');
  const title = /^\s*(?:#{1,6}\s*)?(?:\d+[.)]\s*)?(?:\*\*)?core premise(?:\s*:)?(?:\*\*)?(?:\s*:)?\s*/i;
  // The title stands alone on its line, or is a "Core Premise:" label with text after it.
  const start = lines.findIndex((line) => title.test(line) && (!line.replace(title, '') || /core premise\**\s*:/i.test(line)));
  if (start < 0) return '';
  const paragraph: string[] = [];
  for (const line of [lines[start]!.replace(title, ''), ...lines.slice(start + 1)]) {
    // A heading, list item, bold title or rule ends the paragraph, blank line before it or not.
    const boundary = !line.trim() || /^\s*(?:#|[-*+]\s|\d+[.)]\s|\*\*|___|---)/.test(line);
    if (!boundary) paragraph.push(line.trim());
    else if (paragraph.length > 0 || line.trim()) break;
  }
  return paragraph.join(' ');
}

/**
 * The reader's story summary: the Core Premise as written at genesis, never the rest of the
 * intent, which holds plans and secrets. Slot 0 and Slot 1 skip this unit.
 */
export function renderGenesisUnit(authorIntent: string): string {
  const frontmatter = YAML.stringify({ strand: 'main', meaning: 'Story opens.' }, { lineWidth: 0 }).trimEnd();
  const premise = extractCorePremise(authorIntent);
  return `---\n${frontmatter}\n---\n${premise ? `${premise}\n` : ''}`;
}
