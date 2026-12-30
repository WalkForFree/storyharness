/**
 * Eager Full Genesis: three model passes split by job.
 *   Pass 0 routes numbered paragraph blocks to entities   (projection-invariant)
 *   Pass 1 distills each entity's passages into bullets   (projection-invariant)
 *   Pass 2 sorts those bullets at T0                      (depends on the projection)
 * TypeScript owns block numbering, coverage, dedupe and the secret/later firewall.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { countTokens, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { CLAIM_TAGS, type ArchiveBrief, type ClaimTag, type ProjectionSpec, type SectionRoute } from '@story-harness/shared';
import {
  bulletKey,
  call,
  hashText,
  phaseMarkers,
  splitBlock,
  stripLinks,
  toSlug,
  type ArchiveSection,
  type GenesisCallContext,
  type SeededEntity,
} from './genesisSeeding.ts';
import { loadPrompt } from './prompts.ts';

export const BLOCK_TOKENS = 350;
export const ROUTE_CHUNK_TOKENS = 3000;
export const ROUTE_TINY_TOKENS = 400;
const ROUTE_GROUP_TOKENS = 1500;
export const DISTILL_CHUNK_TOKENS = 1800;
export const SORT_BATCH_BULLETS = 40;

// ---------------------------------------------------------------------------
// Cache: one JSON file per result, keyed by a hash of everything that produced it
// ---------------------------------------------------------------------------

export const cacheKey = (...parts: string[]) => new Bun.CryptoHasher('sha256').update(JSON.stringify(parts)).digest('hex');

export function readCache<T>(dir: string, key: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): T | undefined {
  try {
    return schema.parse(JSON.parse(readTextNormalized(path.join(dir, `${key}.json`))));
  } catch {
    return undefined;
  }
}

export function writeCache(dir: string, key: string, value: unknown): void {
  fs.mkdirSync(dir, { recursive: true });
  writeTextNormalized(path.join(dir, `${key}.json`), `${JSON.stringify(value)}\n`);
}

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

export interface Block {
  /** 1-based, in document order. */
  id: number;
  text: string;
  /** Headings in force above the block. */
  headings: string[];
  /** Router modifiers, set per entity. */
  open?: boolean;
  override?: boolean;
}

const HEADING = /^(#{1,6})\s/;
const TOP_ITEM = /^(?:[-*+]|\d+[.)])\s/;

/**
 * Paragraphs and top-level list items, numbered. Headings are not numbered: every block carries
 * the ones above it, so a passage never loses the heading that says it is later.
 */
export function numberBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const headings: Array<{ level: number; line: string }> = [];
  let pending: string[] = [];
  let fenced = false;
  const flush = () => {
    const body = pending.join('\n').trimEnd();
    pending = [];
    if (!body.trim() || /^\s*(?:[-*_]\s*){3,}$/.test(body)) return;
    for (const part of splitBlock(body, BLOCK_TOKENS)) {
      blocks.push({ id: blocks.length + 1, text: part, headings: headings.map((h) => h.line) });
    }
  };
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const level = fenced ? undefined : line.match(HEADING)?.[1]?.length;
    if (level) {
      flush();
      while (headings.length > 0 && headings.at(-1)!.level >= level) headings.pop();
      headings.push({ level, line: line.trim() });
    } else if (!fenced && !line.trim()) flush();
    else {
      if (!fenced && TOP_ITEM.test(line)) flush();
      pending.push(line);
    }
  }
  flush();
  return blocks;
}

const blockId = (id: number) => `B${String(id).padStart(2, '0')}`;

/** Blocks as text, repeating a heading only when the trail changes. */
function renderBlocks(blocks: Block[], numbered: boolean): string {
  let shown: string[] = [];
  const lines: string[] = [];
  for (const block of blocks) {
    let same = 0;
    while (same < block.headings.length && block.headings[same] === shown[same]) same++;
    lines.push(...block.headings.slice(same));
    shown = block.headings;
    const marks = `${block.open ? '[open] ' : ''}${block.override ? '[override] ' : ''}`;
    lines.push(numbered ? `[${blockId(block.id)}] ${block.text}` : `${marks}${block.text}`);
  }
  return lines.join('\n');
}

/** Windows of at most `max` tokens that repeat the previous window's last block. */
function windows(blocks: Block[], max: number): Block[][] {
  const out: Block[][] = [];
  let current: Block[] = [];
  for (const block of blocks) {
    if (current.length > 0 && countTokens(renderBlocks([...current, block], true)) > max) {
      out.push(current);
      current = current.length > 1 ? [current.at(-1)!] : [];
    }
    current.push(block);
  }
  if (current.length > 0) out.push(current);
  return out;
}

// ---------------------------------------------------------------------------
// Pass 0: block-range router
// ---------------------------------------------------------------------------

export interface RouteSection extends ArchiveSection {
  blocks: Block[];
  hash: string;
  tokens: number;
}

export function readRouteSection(repoDir: string, section: ArchiveSection): RouteSection {
  const text = readTextNormalized(path.join(repoDir, section.path)).trim();
  return { ...section, blocks: numberBlocks(text), hash: hashText(text), tokens: countTokens(text) };
}

/** Consecutive tiny sections share one call; every other section has its own. */
export function groupSections(sections: RouteSection[]): RouteSection[][] {
  const groups: RouteSection[][] = [];
  let size = 0;
  let open = false;
  for (const section of sections) {
    const tiny = section.tokens < ROUTE_TINY_TOKENS;
    if (tiny && open && size + section.tokens <= ROUTE_GROUP_TOKENS) {
      groups.at(-1)!.push(section);
      size += section.tokens;
    } else {
      groups.push([section]);
      size = section.tokens;
      open = tiny;
    }
  }
  return groups;
}

function entityList(brief: ArchiveBrief): string {
  return brief.seed_entities
    .map((s) => `- ${toSlug(s.slug)}${s.aliases?.length ? ` (also: ${s.aliases.join(', ')})` : ''}`)
    .concat(brief.seed_entities.some((s) => toSlug(s.slug) === 'world') ? [] : ['- world'])
    .join('\n');
}

export const routeCacheKey = (section: RouteSection, brief: ArchiveBrief, promptsDir?: string) =>
  cacheKey('route', loadPrompt('genesis_route', promptsDir), entityList(brief), section.path, section.hash);

/** `B01-B05, B12` as ids within 1..max. */
export function parseRanges(text: string, max: number): number[] {
  const ids = new Set<number>();
  for (const match of text.matchAll(/B?(\d+)(?:\s*(?:-|–|—|\.\.|to)\s*B?(\d+))?/gi)) {
    const [a, b] = [Number(match[1]), Number(match[2] ?? match[1])].sort((x, y) => x - y) as [number, number];
    for (let id = Math.max(1, a); id <= Math.min(max, b); id++) ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
}

type Modifier = 'open' | 'override';

interface ParsedRoute {
  buckets: Map<string, Set<number>>;
  open: Map<string, Set<number>>;
  override: Map<string, Set<number>>;
  recognised: number;
}

const emptyRoute = (): ParsedRoute => ({ buckets: new Map(), open: new Map(), override: new Map(), recognised: 0 });

function addIds(map: Map<string, Set<number>>, name: string, ids: Iterable<number>): void {
  const set = map.get(name) ?? new Set<number>();
  for (const id of ids) set.add(id);
  if (set.size > 0) map.set(name, set);
}

/** Reads `bucket [modifier]: ranges` lines; anything else in the reply is ignored. */
function parseRoute(reply: string, max: number, into: ParsedRoute): void {
  for (const raw of reply.split('\n')) {
    const bare = raw.replace(/\*\*|`/g, '').replace(/^\s*[-*]\s+/, '').trim();
    // Modifiers are accepted on either side of the colon.
    const modifiers = [...bare.matchAll(/\[\s*(open|override)\s*\]/gi)].map((m) => m[1]!.toLowerCase() as Modifier);
    const line = bare.replace(/\[\s*(?:open|override)\s*\]/gi, '').trim();
    const match = line.match(/^((?:new\s*:\s*)?[\p{L}\p{N}_' -]{1,60}?)\s*:\s*((?:B\s*)?\d.*)$/iu);
    if (!match) continue;
    const name = match[1]!.replace(/^new\s*:\s*/i, '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
    const ids = parseRanges(match[2]!, max);
    if (!name || ids.length === 0) continue;
    addIds(into.buckets, name, ids);
    for (const modifier of modifiers) addIds(into[modifier], name, ids);
    into.recognised += 1;
  }
}

function splitBySection(reply: string, count: number): string[] {
  if (count === 1) return [reply];
  const parts = reply.split(/^\s*=+\s*SECTION\s+(\d+)\b.*$/gim);
  const out = Array.from({ length: count }, () => '');
  for (let i = 1; i < parts.length; i += 2) {
    const index = Number(parts[i]) - 1;
    if (index >= 0 && index < count) out[index] = out[index]! + parts[i + 1]!;
  }
  return out;
}

const uncovered = (blocks: Block[], route: ParsedRoute) =>
  blocks.filter((b) => ![...route.buckets.values()].some((ids) => ids.has(b.id)));

/** One group of sections. Missed blocks are asked for once more, then filed under world. */
export async function routeGroup(
  ctx: GenesisCallContext,
  brief: ArchiveBrief,
  group: RouteSection[]
): Promise<Array<[RouteSection, SectionRoute]>> {
  const system = loadPrompt('genesis_route', ctx.promptsDir);
  const head = `Entities:\n${entityList(brief)}`;
  const parsed: ParsedRoute[] = group.map(emptyRoute);

  const ask = async (targets: Array<{ index: number; blocks: Block[] }>) => {
    const body = targets.map(({ index, blocks }, i) => [
      ...(targets.length > 1 ? [`=== SECTION ${i + 1} ===`] : []),
      `SOURCE: ${group[index]!.path} — ${group[index]!.heading}`,
      renderBlocks(blocks, true),
    ].join('\n'));
    const reply = await call(ctx, 'genesis_route', system, [head, ...body].join('\n\n'), undefined,
      { temperature: 0.1, maxTokens: 1024 });
    splitBySection(reply, targets.length).forEach((part, i) => {
      const { index, blocks } = targets[i]!;
      // Only ids the call actually showed count.
      const got = emptyRoute();
      parseRoute(part, blocks.at(-1)!.id, got);
      const shown = new Set(blocks.map((b) => b.id));
      parsed[index]!.recognised += got.recognised;
      for (const key of ['buckets', 'open', 'override'] as const) {
        for (const [name, ids] of got[key]) addIds(parsed[index]![key], name, [...ids].filter((id) => shown.has(id)));
      }
    });
  };

  const present = group.map((section, index) => ({ index, blocks: section.blocks })).filter((t) => t.blocks.length > 0);
  if (present.length === 1 && group[present[0]!.index]!.tokens > ROUTE_CHUNK_TOKENS) {
    for (const blocks of windows(present[0]!.blocks, ROUTE_CHUNK_TOKENS)) await ask([{ index: present[0]!.index, blocks }]);
  } else if (present.length > 0) await ask(present);

  const missed = group
    .map((section, index) => ({ index, blocks: uncovered(section.blocks, parsed[index]!) }))
    .filter((t) => t.blocks.length > 0);
  if (missed.length > 0) {
    for (const target of missed) {
      for (const blocks of windows(target.blocks, ROUTE_CHUNK_TOKENS)) await ask([{ index: target.index, blocks }]);
    }
  }

  return group.map((section, index) => {
    const route = parsed[index]!;
    if (section.blocks.length > 0 && route.recognised === 0) {
      throw new Error(`genesis_route returned no routing lines for ${section.path} after one retry.`);
    }
    const left = uncovered(section.blocks, route);
    if (left.length > 0) {
      console.warn(`[genesis_route] ${section.path}: ${left.map((b) => blockId(b.id)).join(', ')} unassigned after retry; filed under world.`);
      const world = route.buckets.get('world') ?? new Set<number>();
      left.forEach((b) => world.add(b.id));
      route.buckets.set('world', world);
    }
    const plain = (map: Map<string, Set<number>>) =>
      Object.fromEntries([...map].map(([name, ids]) => [name, [...ids].sort((a, b) => a - b)]));
    return [section, { hash: section.hash, buckets: plain(route.buckets), open: plain(route.open), override: plain(route.override) }];
  });
}

// ---------------------------------------------------------------------------
// Deterministic merge of routes into per-entity passages
// ---------------------------------------------------------------------------

/** Articles and plurals do not make a different entity. */
export function slugKey(slug: string): string {
  const bare = slug.replace(/^(?:the|a|an)_(?=.)/, '');
  return bare.length > 3 && /[^s]s$/.test(bare) ? bare.slice(0, -1) : bare;
}

export interface Slice {
  source: string;
  blocks: Block[];
}

export interface EntityPassages {
  slug: string;
  kind: string;
  aliases: string[];
  /** Document order, with overriding passages last. */
  slices: Slice[];
}

export interface MergedRoutes {
  entities: Map<string, EntityPassages>;
  /** Author rules and undecided author rules that no entity claims, verbatim. */
  craft: Slice[];
  openCraft: Slice[];
  sectionSlugs: Map<string, string[]>;
}

const overrides = (slice: Slice) => Number(slice.blocks.some((b) => b.override));

export function mergeRoutes(
  routed: Array<[RouteSection, SectionRoute]>,
  brief: ArchiveBrief,
  existingSlugs: string[] = []
): MergedRoutes {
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

  const reserved = new Set(['craft', 'meta']);
  // New entities take the shortest article-less spelling seen anywhere.
  const fresh = new Map<string, string>();
  for (const [, route] of routed) {
    for (const name of Object.keys(route.buckets)) {
      if (reserved.has(name) || name === 'index' || exact.has(name) || byKey.has(slugKey(name))) continue;
      const bare = name.replace(/^(?:the|a|an)_(?=.)/, '');
      const best = fresh.get(slugKey(name));
      if (!best || bare.length < best.length) fresh.set(slugKey(name), bare);
    }
  }
  const canonical = (name: string) => exact.get(name) ?? byKey.get(slugKey(name)) ?? fresh.get(slugKey(name)) ?? name;

  const merged: MergedRoutes = { entities: new Map(), craft: [], openCraft: [], sectionSlugs: new Map() };
  for (const [section, route] of routed) {
    const targets = new Map<string, { ids: Set<number>; open: Set<number>; override: Set<number> }>();
    for (const [name, ids] of Object.entries(route.buckets)) {
      const slug = canonical(name);
      if (reserved.has(name) || !slug || slug === 'index') continue;
      const target = targets.get(slug) ?? { ids: new Set<number>(), open: new Set<number>(), override: new Set<number>() };
      ids.forEach((id) => target.ids.add(id));
      route.open[name]?.forEach((id) => target.open.add(id));
      route.override[name]?.forEach((id) => target.override.add(id));
      targets.set(slug, target);
    }
    const pick = (ids: number[]) => ids.sort((a, b) => a - b).flatMap((id) => section.blocks[id - 1] ?? []);
    const claimed = new Set([...targets.values()].flatMap((t) => [...t.ids]));
    const craft = (route.buckets.craft ?? []).filter((id) => !claimed.has(id));
    const openCraft = new Set(route.open.craft ?? []);
    for (const [list, ids] of [[merged.craft, craft.filter((id) => !openCraft.has(id))], [merged.openCraft, craft.filter((id) => openCraft.has(id))]] as const) {
      if (ids.length > 0) list.push({ source: section.path, blocks: pick([...ids]) });
    }

    for (const [slug, target] of targets) {
      const blocks = pick([...target.ids]).map((b) => ({ ...b, open: target.open.has(b.id), override: target.override.has(b.id) }));
      if (blocks.length === 0) continue;
      let entity = merged.entities.get(slug);
      if (!entity) {
        const seed = seeds.get(slug);
        entity = { slug, kind: seed?.kind.trim() || (slug === 'world' ? 'setting' : ''), aliases: seed?.aliases ?? [], slices: [] };
        merged.entities.set(slug, entity);
      }
      // Overriding blocks get their own slice, so they can be pinned last.
      for (const override of [false, true]) {
        const part = blocks.filter((b) => b.override === override);
        if (part.length > 0) entity.slices.push({ source: section.path, blocks: part });
      }
    }
    merged.sectionSlugs.set(section.path, [...targets.keys()].sort());
  }
  for (const entity of merged.entities.values()) entity.slices.sort((a, b) => overrides(a) - overrides(b));
  return merged;
}

/** The section holding most of an entity's blocks: its `source:`. */
export function mainSource(entity: EntityPassages): string | undefined {
  const counts = new Map<string, number>();
  for (const slice of entity.slices) counts.set(slice.source, (counts.get(slice.source) ?? 0) + slice.blocks.length);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

const BRAINSTORM_HEADER = '# Brainstorm (undecided, not canon)';

/** Undecided statements, by entity or source. A file the user has rewritten is left alone. */
export function writeBrainstorm(repoDir: string, notes: Array<[title: string, lines: string[]]>): void {
  const file = path.join(repoDir, 'brainstorm.md');
  const body = notes.filter(([, lines]) => lines.length > 0)
    .map(([title, lines]) => `## ${title}\n${lines.map((l) => `- ${stripLinks(l).replace(/\s+/g, ' ').trim()}`).join('\n')}`);
  if (body.length === 0) return;
  if (fs.existsSync(file) && !readTextNormalized(file).startsWith(BRAINSTORM_HEADER)) return;
  writeTextNormalized(file, `${[BRAINSTORM_HEADER, ...body].join('\n\n')}\n`);
}

const CRAFT_HEADING = '## Craft Constraints (from archive)';
const CRAFT_TOKENS = 1200;

export function stripCraftSection(intent: string): string {
  const at = intent.indexOf(CRAFT_HEADING);
  return (at < 0 ? intent : intent.slice(0, at)).trim();
}

/** Author rules go to the end of author_intent.md; the section is replaced on each compile. */
export function writeCraftConstraints(repoDir: string, lines: string[]): void {
  const file = path.join(repoDir, 'author_intent.md');
  if (!fs.existsSync(file)) return;
  const kept: string[] = [];
  for (const line of new Set(lines.map((l) => stripLinks(l).replace(/\s+/g, ' ').trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '')))) {
    if (countTokens([...kept, `- ${line}`].join('\n')) > CRAFT_TOKENS) {
      console.warn('[genesis] craft constraints exceed the cap; the rest stay in archives/ only.');
      break;
    }
    kept.push(`- ${line}`);
  }
  const before = readTextNormalized(file);
  const base = stripCraftSection(before);
  const next = `${base}${kept.length > 0 ? `\n\n${CRAFT_HEADING}\n${kept.join('\n')}` : ''}\n`;
  if (next !== before) writeTextNormalized(file, next);
}

export const sliceText = (slice: Slice) => renderBlocks(slice.blocks, false);

/** Index description without a model call: the section's headings, else its first lines. */
export function describeSection(section: RouteSection): string {
  const headings = [...new Set(section.blocks.flatMap((b) => b.headings))].map((h) => h.replace(HEADING, ''));
  return stripLinks(headings.length > 0 ? headings.join('; ') : (section.blocks[0]?.text ?? '')).replace(/\s+/g, ' ');
}

/**
 * What a paused run leaves on disk, without a model call: the routed passages, unsorted. T0 is
 * not yet known, so they go to Showrunner only; the next run replaces the file.
 */
export function provisionalEntity(passages: EntityPassages): SeededEntity {
  const source = mainSource(passages);
  return {
    slug: passages.slug,
    kind: passages.kind || 'character',
    status: 'active',
    aliases: passages.aliases,
    source: source && `[[${source}]]`,
    invariants: [],
    showrunner: passages.slices.flatMap((s) => s.blocks.map((b) =>
      `- ${stripLinks(b.text).replace(/\s+/g, ' ').trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '')}`)),
    stage: [],
  };
}

// ---------------------------------------------------------------------------
// Pass 1: per-entity distill
// ---------------------------------------------------------------------------

export interface Bullet {
  tag: ClaimTag;
  text: string;
  /** Who believes it (BELIEF, required) or knows it (SECRET, optional). */
  holder?: string;
  override?: boolean;
}

export const BulletsSchema = z.array(z.object({
  tag: z.enum(CLAIM_TAGS), text: z.string(), holder: z.string().optional(), override: z.boolean().optional(),
}));

function renderSlice(slice: Slice): string {
  const ids = slice.blocks.map((b) => b.id);
  const ranges: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const from = ids[i]!;
    while (ids[i + 1] === ids[i]! + 1) i++;
    ranges.push(ids[i] === from ? blockId(from) : `${blockId(from)}-${blockId(ids[i]!)}`);
  }
  return `### Source: ${slice.source.replace(/^archives\//, '')} (${ranges.join(', ')})\n${sliceText(slice)}`;
}

/** One request body per chunk of at most DISTILL_CHUNK_TOKENS of passages. */
export function distillRequests(entity: EntityPassages, brief: ArchiveBrief): string[] {
  const chunks: string[][] = [];
  let size = 0;
  const add = (text: string) => {
    const tokens = countTokens(text);
    if (chunks.length === 0 || size + tokens > DISTILL_CHUNK_TOKENS) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(text);
    size += tokens;
  };
  for (const slice of entity.slices) {
    let part: Block[] = [];
    for (const block of slice.blocks) {
      if (part.length > 0 && countTokens(renderSlice({ ...slice, blocks: [...part, block] })) > DISTILL_CHUNK_TOKENS) {
        add(renderSlice({ ...slice, blocks: part }));
        part = [];
      }
      part.push(block);
    }
    if (part.length > 0) add(renderSlice({ ...slice, blocks: part }));
  }
  const notes = [brief.time_scheme && `time: ${brief.time_scheme}`, brief.epistemic_cues && `secrets and revisions: ${brief.epistemic_cues}`]
    .filter(Boolean).join('\n');
  const head = [
    `Entity: ${entity.slug}${entity.kind ? ` (${entity.kind})` : ''}${entity.aliases.length ? `; also: ${entity.aliases.join(', ')}` : ''}`,
    ...(notes ? [`Reading notes:\n${notes}`] : []),
  ].join('\n');
  return chunks.map((chunk) => [head, ...chunk].join('\n\n'));
}

const UNKNOWN_HOLDER = 'unknown';

export function parseBullets(reply: string): Bullet[] {
  const out: Bullet[] = [];
  for (const line of reply.split('\n')) {
    const match = line.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)?\**(FACT|BELIEF|SECRET|CRAFT|OPEN)\**\s*(?:\(([^)|]*)\))?\s*(\[override\])?\s*\**\s*\|\s*(\[override\]\s*)?(.+?)\s*$/i);
    if (!match) continue;
    let tag = match[1]!.toUpperCase() as ClaimTag;
    let text = stripLinks(match[5]!).replace(/\s+/g, ' ').replace(/^[-*+]\s+/, '').trim();
    // A passage marker copied into the line still applies: a proposal must not pass as fact.
    const copied = text.match(/^(?:\[(?:open|override)\]\s*)+/i)?.[0] ?? '';
    text = text.slice(copied.length).replace(/^[-*+]\s+/, '');
    if (/\[open\]/i.test(copied)) tag = 'OPEN';
    if (!text || /^(?:\.{3}|none\.?|n\/a)$/i.test(text)) continue;
    const holder = tag === 'BELIEF' || tag === 'SECRET' ? match[2]?.trim() || (tag === 'BELIEF' ? UNKNOWN_HOLDER : undefined) : undefined;
    out.push({ tag, text, ...(holder ? { holder } : {}), ...(match[3] || match[4] || /\[override\]/i.test(copied) ? { override: true } : {}) });
  }
  return out;
}

const holderless = (bullets: Bullet[]) => bullets.some((b) => b.tag === 'BELIEF' && b.holder === UNKNOWN_HOLDER);

export async function distill(ctx: GenesisCallContext, request: string): Promise<Bullet[]> {
  const system = loadPrompt('genesis_distill', ctx.promptsDir);
  let problem = '';
  let usable: Bullet[] | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await call(ctx, 'genesis_distill', system, problem ? `${request}\n\nYour last reply was rejected: ${problem}` : request,
      undefined, { maxTokens: 2048 });
    const bullets = parseBullets(reply);
    if (bullets.length === 0 && !/^\s*NONE\.?\s*$/i.test(reply)) {
      problem = 'every line must be KIND|text, or reply NONE.';
      continue;
    }
    if (!holderless(bullets)) return bullets;
    usable = bullets;
    problem = 'every BELIEF needs its holder, as BELIEF(holder)|text.';
  }
  // A belief still without a holder stays a belief: it can only reach Showrunner.
  if (usable) return usable;
  throw new Error('genesis_distill returned no KIND|text lines after one retry.');
}

/** The more restrictive kind wins when a line repeats, so a secret or proposal is never also public. */
const TAG_RANK: Record<ClaimTag, number> = { SECRET: 4, BELIEF: 3, OPEN: 2, CRAFT: 1, FACT: 0 };

/** Exact and normalised dedupe across chunks, overrides last. */
export function dedupeBullets(bullets: Bullet[]): Bullet[] {
  const seen = new Map<string, Bullet>();
  for (const bullet of bullets) {
    const key = bulletKey(bullet.text.replace(/[.;]+$/, ''));
    const earlier = seen.get(key);
    if (!earlier) {
      seen.set(key, bullet);
      continue;
    }
    // A later decision settles an earlier proposal.
    const settles = (a: Bullet, b: Bullet) => a.override && a.tag !== 'OPEN' && b.tag === 'OPEN' && !b.override;
    const winner = settles(bullet, earlier) ? bullet : settles(earlier, bullet) ? earlier
      : TAG_RANK[bullet.tag] > TAG_RANK[earlier.tag] ? bullet : earlier;
    const holders = [...new Set([earlier, bullet].filter((b) => b.tag === winner.tag).flatMap((b) => b.holder?.split(', ') ?? []))];
    const named = holders.filter((h) => h !== UNKNOWN_HOLDER);
    const holder = (named.length > 0 ? named : holders).join(', ');
    seen.set(key, {
      tag: winner.tag,
      text: earlier.text,
      ...(holder ? { holder } : {}),
      ...(earlier.override || bullet.override ? { override: true } : {}),
    });
  }
  const all = [...seen.values()];
  return [...all.filter((b) => !b.override), ...all.filter((b) => b.override)];
}

/** Only in-world statements are sorted; CRAFT and OPEN have their own destinations. */
export const inWorld = (bullet: Bullet) => bullet.tag === 'FACT' || bullet.tag === 'BELIEF' || bullet.tag === 'SECRET';

const label = (b: Bullet) => `${b.tag}${b.holder ? `(${b.holder})` : ''}${b.override ? ' [override]' : ''}`;

/** An entity file line: who believes or knows stays attached. */
function bulletLine(b: Bullet): string {
  if (b.tag === 'BELIEF') return `- (Belief: ${b.holder ?? UNKNOWN_HOLDER}) ${b.text}`;
  if (b.tag === 'SECRET') return `- (Secret${b.holder ? `, known to ${b.holder}` : ''}) ${b.text}`;
  return `- ${b.text}`;
}

// ---------------------------------------------------------------------------
// Pass 2: per-entity T0 sort
// ---------------------------------------------------------------------------

export interface SortContext {
  premise: string;
  authorIntent: string;
  spec?: ProjectionSpec;
  entityKinds: string[];
}

export interface SortedEntity {
  entity: SeededEntity;
  /** Settled facts placed after T0 or hidden: what the thread call is told about later arcs. */
  withheld: string[];
}

type Place = 'INV' | 'STAGE' | 'SHOW' | 'DROP';

/** A number listed twice fails closed: SHOW beats the open sections, and only a lone DROP drops. */
function parseSort(reply: string, max: number): Map<number, Place> {
  const listed = new Map<number, Set<Place>>();
  for (const line of reply.split('\n')) {
    const match = line.replace(/\*\*|`/g, '').match(/^\s*(INV|STAGE|SHOW|DROP)\w*\s*:(.*)$/i);
    if (!match) continue;
    for (const id of parseRanges(match[2]!, max)) {
      const places = listed.get(id) ?? new Set<Place>();
      places.add(match[1]!.toUpperCase() as Place);
      listed.set(id, places);
    }
  }
  return new Map([...listed].map(([id, places]) => [id,
    places.size === 1 ? [...places][0]! : places.has('SHOW') || places.has('DROP') ? 'SHOW' : places.has('STAGE') ? 'STAGE' : 'INV']));
}

export async function sortEntity(
  ctx: GenesisCallContext,
  passages: EntityPassages,
  bullets: Bullet[],
  input: SortContext
): Promise<SortedEntity> {
  const system = loadPrompt('genesis_sort', ctx.promptsDir);
  const pinned = bullets.filter((b) => b.override);
  const rest = bullets.filter((b) => !b.override);
  // Overrides close every batch, so none is applied to only part of the entity.
  const room = Math.max(10, SORT_BATCH_BULLETS - pinned.length);
  const batches: Bullet[][] = [];
  for (let i = 0; i < rest.length || batches.length === 0; i += room) batches.push([...rest.slice(i, i + room), ...pinned]);

  const places = new Map<Bullet, Place>();
  let kind = passages.kind;
  for (const batch of batches) {
    const user = [
      `User Premise (sovereign):\n${input.premise.trim() || '(none)'}`,
      '',
      `author_intent.md:\n${stripLinks(input.authorIntent).trim() || '(none)'}`,
      '',
      `ProjectionSpec:\n${input.spec ? JSON.stringify(input.spec) : '(none)'}`,
      '',
      `entity_slug: ${passages.slug}`,
      `kind: ${kind || `(add a KIND line, one of: ${input.entityKinds.join(', ') || 'character, setting, faction, item, rule'})`}`,
      '',
      'Bullets:',
      ...batch.map((b, i) => `${i + 1}. ${label(b)}|${b.text}`),
    ].join('\n');
    const hasSettled = batch.some((b) => b.tag === 'FACT');
    let problem = '';
    let best = new Map<number, Place>();
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await call(ctx, 'genesis_sort', system, problem ? `${user}\n\nYour last reply was rejected: ${problem}` : user,
        undefined, { maxTokens: 1024 });
      kind ||= toSlug(reply.match(/^\s*KIND\s*:\s*(.+)$/im)?.[1] ?? '');
      const sorted = parseSort(reply, batch.length);
      const merged = new Map([...best, ...sorted]);
      best = merged;
      const missing = batch.length - best.size;
      const empty = hasSettled && ![...best.values()].some((p) => p === 'INV' || p === 'STAGE');
      if (missing === 0 && !empty) break;
      problem = empty ? 'INV and STAGE are both empty.' : `${missing} numbers are not listed.`;
    }
    if (best.size === 0) throw new Error(`genesis_sort returned no INV/STAGE/SHOW/DROP lines for ${passages.slug}.`);
    // Unlisted bullets fail closed to Showrunner. An earlier batch's verdict on a repeated override stands.
    batch.forEach((bullet, i) => { if (!places.has(bullet)) places.set(bullet, best.get(i + 1) ?? 'SHOW'); });
  }

  // Markers the projection puts after T0, unless it also lists them as already reached.
  const reached = new Set((input.spec?.established_prior_and_now ?? []).flatMap(phaseMarkers));
  const later = (input.spec?.deferred_after_t0 ?? []).flatMap(phaseMarkers).filter((m) => !reached.has(m));
  const open = (b: Bullet) => b.tag !== 'SECRET' && b.tag !== 'BELIEF' && !later.some((m) => b.text.includes(m));
  const invariants: string[] = [];
  const stage: string[] = [];
  const showrunner: string[] = [];
  const withheld: string[] = [];
  for (const bullet of bullets) {
    const place = places.get(bullet)!;
    if (place === 'DROP') continue;
    const line = bulletLine(bullet);
    if (place !== 'SHOW' && open(bullet)) (place === 'INV' ? invariants : stage).push(line);
    else {
      showrunner.push(line);
      if (bullet.tag === 'FACT') withheld.push(bullet.text);
    }
  }
  const source = mainSource(passages);
  return {
    entity: {
      slug: passages.slug,
      kind: kind || 'character',
      status: 'active',
      aliases: passages.aliases,
      source: source && `[[${source}]]`,
      invariants,
      showrunner,
      stage,
    },
    withheld,
  };
}
