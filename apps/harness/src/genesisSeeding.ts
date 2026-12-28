/**
 * Story Genesis as single-job model calls: each call has one small prompt and one output,
 * and TypeScript owns the file layout, schema keys and wikilinks.
 */
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import type { LlamaClient, SlotScheduler } from '@story-harness/llm';
import {
  countTokens,
  loadDebts,
  loadEntities,
  parseEntityMarkdown,
  parseFrontmatter,
  readTextNormalized,
  writeTextNormalized,
  type ParsedEntity,
} from '@story-harness/repo';
import { DebtEntrySchema, type DebtEntry } from '@story-harness/shared';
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
}

async function call(
  ctx: GenesisCallContext,
  phase: string,
  system: string,
  user: string,
  responseFormat?: Record<string, unknown>
): Promise<string> {
  const lane = ctx.slot === undefined ? { role: 'assistant' as const }
    : ctx.slot === null ? { unpinned: true as const }
      : { slotId: ctx.slot };
  const res = await ctx.scheduler.run(
    { ...lane, priority: 'NORMAL', signal: ctx.signal },
    (signal, physicalSlotId) => ctx.client.chatCompletions({
      ...(physicalSlotId >= 0 ? { id_slot: physicalSlotId } : {}),
      cache_prompt: true,
      temperature: 0.2,
      chat_template_kwargs: { enable_thinking: false },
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
  parse: (value: unknown) => T
): Promise<T> {
  const format = { type: 'json_schema', json_schema: { name, strict: true, schema: jsonSchema } };
  let problem = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const content = await call(ctx, phase, system, problem ? `${user}\n\nYour last reply was rejected: ${problem}` : user, format);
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
    { kind: entity.kind, status: entity.status, ...(entity.source ? { source: entity.source } : {}) },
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

export const GENESIS_BATCH_TOKENS = 1800;

/** Packs sections in the given order up to `target` tokens. A section is never split; a larger one goes alone. */
export function packSections(repoDir: string, paths: string[], target = GENESIS_BATCH_TOKENS): string[][] {
  const batches: string[][] = [];
  let size = 0;
  for (const file of paths) {
    const tokens = countTokens(readTextNormalized(path.join(repoDir, file)).trim());
    if (batches.length === 0 || size + tokens > target) {
      batches.push([]);
      size = 0;
    }
    batches.at(-1)!.push(file);
    size += tokens;
  }
  return batches;
}

export function entitySlugs(repoDir: string): string[] {
  const dir = path.join(repoDir, 'entities');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => /\.md$/i.test(n) && n.toLowerCase() !== 'index.md').map((n) => n.replace(/\.md$/i, ''));
}

/** One request over preloaded files. Reads only: the caller merges the result with mergeEntities(). */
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

/** Sections an interrupted run already turned into entities. */
export function citedSources(repoDir: string): Set<string> {
  const entityDir = path.join(repoDir, 'entities');
  const cited = new Set<string>();
  if (!fs.existsSync(entityDir)) return cited;
  for (const name of fs.readdirSync(entityDir).filter((n) => /\.md$/i.test(n))) {
    try {
      const data = parseFrontmatter(readTextNormalized(path.join(entityDir, name))).data as { source?: unknown } | undefined;
      const link = typeof data?.source === 'string' ? data.source.match(/^\[\[(.+)\]\]$/)?.[1] : undefined;
      if (link) cited.add(link);
    } catch { /* the linter reports malformed frontmatter */ }
  }
  return cited;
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

/** One call assigns each entity a level of detail; both desk files are rendered here. */
export async function seedDesks(ctx: GenesisCallContext, repoDir: string): Promise<SeededDesks> {
  const entities = [...loadEntities(repoDir).entities.values()].filter((e) => !e.isRedirect);
  const slugs = entities.map((e) => e.slug);
  let lod0: string[] = [];
  let lod1: string[] = [];
  let showrunnerArchives: string[] = [];
  if (entities.length > 0) {
    const cast = entities.filter((e) => !isSettingKind(e.frontmatter.kind ?? '')).map((e) => e.slug);
    // Section bodies only: Slot 1 always gets every INDEX.md, so none is ever pinned.
    const archives = listAllArchiveSections(repoDir).map((section) => section.path);
    const user = [
      readTextNormalized(path.join(repoDir, 'entities', 'INDEX.md')).trim(),
      '',
      readTextNormalized(path.join(repoDir, 'author_intent.md')).trim(),
      ...(archives.length > 0 ? ['', 'Archive section paths:', ...archives.map((p) => `- ${p}`)] : []),
    ].join('\n');
    const picked = await callJson(ctx, 'genesis_desks', loadPrompt('genesis_desks', ctx.promptsDir), user, 'genesis_desks', DESKS_JSON_SCHEMA, (value) => {
      const parsed = DesksSchema.parse(value);
      const known = (list: string[]) => [...new Set(list.map(toSlug))].filter((s) => slugs.includes(s));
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
        archives: [...new Set(parsed.showrunner_archives.map((p) => p.trim().replace(/^\.\//, '')))].filter((p) => archives.includes(p)),
      };
    });
    lod0 = picked.full;
    lod1 = picked.invariants;
    showrunnerArchives = picked.archives;
  }
  const desks = renderDesks(repoDir, { lod0, lod1, showrunnerArchives });
  writeTextNormalized(path.join(repoDir, 'desk_showrunner.md'), desks.showrunner);
  writeTextNormalized(path.join(repoDir, 'desk_stage.md'), desks.stage);
  // Omitted slugs count as index-only, so Slot 0 never sees them early.
  return { lod0, lod1, offStage: slugs.filter((s) => !lod0.includes(s) && !lod1.includes(s)) };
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
