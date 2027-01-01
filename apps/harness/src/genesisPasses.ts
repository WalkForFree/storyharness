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
  callRaw,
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
export const DISTILL_CHUNK_TOKENS = 1800;
/** Ceiling on the earlier bullets shown to a later chunk of the same entity. */
export const RECORDED_TOKENS = 1500;
export const SORT_BATCH_BULLETS = 40;
/** Above this many canon bullets an entity gets the delete-only duplicate pass. */
export const DEDUPE_BULLETS = 32;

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
/** A line that is one bold span, optionally followed by a colon. */
const BOLD_LINE = /^(\*\*|__)(?!\s)((?:(?!\1).)+?)(?<!\s)\1\s*:?\s*$/;
const BOLD_HEADING_CHARS = 80;
/** Below every `#` level, so any ATX heading ends it. */
const BOLD_LEVEL = 7;

/** An unindented short bold title with no sentence in it. */
function isBoldHeading(line: string): boolean {
  if (line.trimEnd().length > BOLD_HEADING_CHARS) return false;
  const inner = line.match(BOLD_LINE)?.[2];
  return !!inner && !/[.!?。！？]$/.test(inner);
}

/** A heading line without its Markdown marks. */
export const headingText = (line: string) => line.replace(HEADING, '').replace(BOLD_LINE, '$2').replace(/\s*:$/, '').trim();

/**
 * Paragraphs and top-level list items, numbered. `#` headings and standalone bold titles are not
 * numbered: every block carries the ones above it, so a passage never loses the heading that
 * says it is later. A bold title with nothing under it is kept as a block, so no text is lost.
 */
export function numberBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const headings: Array<{ level: number; line: string; used: boolean }> = [];
  let pending: string[] = [];
  let fenced = false;
  const push = (body: string) => {
    for (const part of splitBlock(body, BLOCK_TOKENS)) {
      blocks.push({ id: blocks.length + 1, text: part, headings: headings.map((h) => h.line) });
    }
    for (const heading of headings) heading.used = true;
  };
  const flush = () => {
    const body = pending.join('\n').trimEnd();
    pending = [];
    if (!body.trim() || /^\s*(?:[-*_]\s*){3,}$/.test(body)) return;
    push(body);
  };
  const close = (level: number) => {
    while (headings.length > 0 && headings.at(-1)!.level >= level) {
      const gone = headings.pop()!;
      if (gone.level === BOLD_LEVEL && !gone.used) push(gone.line);
    }
  };
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const level = fenced ? undefined : line.match(HEADING)?.[1]?.length ?? (isBoldHeading(line) ? BOLD_LEVEL : undefined);
    if (level) {
      flush();
      close(level);
      headings.push({ level, line: line.trim(), used: false });
    } else if (!fenced && !line.trim()) flush();
    else {
      if (!fenced && TOP_ITEM.test(line)) flush();
      pending.push(line);
    }
  }
  flush();
  close(BOLD_LEVEL);
  return blocks;
}

/** Every distinct heading trail of the archive, in order, up to a token cap. */
export function outlineOf(sections: RouteSection[], maxTokens: number): string[] {
  const out: string[] = [];
  for (const section of sections) {
    for (const block of section.blocks) {
      const trail = block.headings.map(headingText).filter(Boolean).join(' > ');
      if (!trail || out.includes(`- ${trail}`)) continue;
      if (countTokens([...out, `- ${trail}`].join('\n')) > maxTokens) return out;
      out.push(`- ${trail}`);
    }
  }
  return out;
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

/** New buckets are refused only when the brief saw the whole work and named its entities. */
export const isClosedRoute = (brief: ArchiveBrief) => brief.full_bible_seen && brief.seed_entities.length > 0;

const sortedSeeds = (brief: ArchiveBrief) => brief.seed_entities
  .map((s) => ({ slug: toSlug(s.slug), aliases: [...(s.aliases ?? [])].sort() }))
  .sort((a, b) => a.slug.localeCompare(b.slug));

function entityList(brief: ArchiveBrief): string {
  const seeds = sortedSeeds(brief);
  return seeds
    .map((s) => `- ${s.slug}${s.aliases.length ? ` (also: ${s.aliases.join(', ')})` : ''}`)
    .concat(seeds.some((s) => s.slug === 'world') ? [] : ['- world'])
    .join('\n');
}

export const routeCacheKey = (section: RouteSection, brief: ArchiveBrief, promptsDir?: string, modelId = '') =>
  cacheKey('route', loadPrompt('genesis_route', promptsDir), modelId, entityList(brief), String(isClosedRoute(brief)), section.path, section.hash);

export const routeMaxTokens = (blocks: number) => Math.min(1024, 180 + blocks * 12);

/** `[none]`, `craft: none` or `meta:` — a bucket with nothing in it. */
const EMPTY_LINE = /^(?:[-*]\s+)?(?:[\p{L}\p{N}_' -]+(?:\[\w+\]\s*)?:\s*)?(?:\[\s*(?:none|n\/a)?\s*\]|\(?(?:none|n\/a)\)?|-)?$/iu;

/**
 * A reply that was cut off or is looping. A block about several entities earns a line in each,
 * so the line ceiling never drops below one per bucket.
 */
export function isRunawayRoute(reply: string, finishReason: string | null, blocks: number, buckets: number): boolean {
  if (finishReason === 'length') return true;
  let total = 0;
  const seen = new Map<string, number>();
  for (const line of reply.split('\n').map((l) => l.trim())) {
    if (line.startsWith('```') || EMPTY_LINE.test(line)) continue;
    total += 1;
    seen.set(line, (seen.get(line) ?? 0) + 1);
    if (seen.get(line)! > 3) return true;
  }
  return total > Math.max(2.5 * blocks, buckets);
}

/** Resolves a bucket name to the seed (or existing file) it spells, or undefined when it is new. */
function slugResolver(brief: ArchiveBrief, existingSlugs: string[] = []): (name: string) => string | undefined {
  const exact = new Map<string, string>();
  const byKey = new Map<string, string>();
  const known = (name: string, slug: string) => {
    if (!exact.has(name)) exact.set(name, slug);
    if (!byKey.has(slugKey(name))) byKey.set(slugKey(name), slug);
  };
  const seeds = brief.seed_entities.filter((s) => toSlug(s.slug) && toSlug(s.slug) !== 'index');
  for (const seed of seeds) known(toSlug(seed.slug), toSlug(seed.slug));
  for (const seed of seeds) for (const alias of seed.aliases ?? []) if (toSlug(alias)) known(toSlug(alias), toSlug(seed.slug));
  for (const slug of existingSlugs) known(slug, slug);
  return (name) => exact.get(name) ?? byKey.get(slugKey(name));
}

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

const uncovered = (blocks: Block[], route: ParsedRoute) =>
  blocks.filter((b) => ![...route.buckets.values()].some((ids) => ids.has(b.id)));

/** Buckets that may swallow a whole narrative section. Entities and items never count. */
const CATCH_ALL = ['world', 'craft', 'meta'];
const GREEDY_MIN_BLOCKS = 10;
const GREEDY_MIN_OTHERS = 3;

const otherEntities = (route: ParsedRoute, name: string) =>
  [...route.buckets.keys()].filter((other) => other !== name && other !== 'craft' && other !== 'meta').length;
const claimsAll = (route: ParsedRoute, name: string, blocks: Block[]) => route.buckets.get(name)?.size === blocks.length;

/**
 * One section per call. Missed blocks are asked for once more, then filed under world. A catch-all
 * bucket claiming all of a large section beside several entities gets one stricter retry, then is
 * dropped.
 */
export async function routeSection(
  ctx: GenesisCallContext,
  brief: ArchiveBrief,
  section: RouteSection
): Promise<SectionRoute> {
  const system = loadPrompt('genesis_route', ctx.promptsDir);
  const closed = isClosedRoute(brief);
  const seedOf = slugResolver(brief);
  const allowed = (name: string) => !closed || name === 'world' || name === 'craft' || name === 'meta' || seedOf(name) !== undefined;
  const head = `Entities:\n${entityList(brief)}\n\nnew: buckets: ${closed ? 'not allowed; use only the entities above, craft and meta' : 'allowed'}`;
  const bucketCount = brief.seed_entities.length + 3;

  const ask = async (parsed: ParsedRoute, blocks: Block[], correction: string) => {
    const user = [
      head,
      `SOURCE: ${section.path} — ${section.heading}\n${renderBlocks(blocks, true)}`,
      ...(correction ? [correction] : []),
    ].join('\n\n');
    let res = await callRaw(ctx, 'genesis_route', system, user, undefined,
      { temperature: 0.1, maxTokens: routeMaxTokens(blocks.length) });
    if (isRunawayRoute(res.content, res.finishReason, blocks.length, bucketCount)) {
      res = await callRaw(ctx, 'genesis_route', system, user, undefined, { temperature: 0.25, maxTokens: 1024 });
    }
    // The last line of a cut-off reply may hold half an id.
    const reply = res.finishReason === 'length' ? res.content.slice(0, Math.max(0, res.content.lastIndexOf('\n'))) : res.content;
    // Only ids the call actually showed count.
    const got = emptyRoute();
    parseRoute(reply, blocks.at(-1)!.id, got);
    const shown = new Set(blocks.map((b) => b.id));
    parsed.recognised += got.recognised;
    for (const key of ['buckets', 'open', 'override'] as const) {
      for (const [name, ids] of got[key]) if (allowed(name)) addIds(parsed[key], name, [...ids].filter((id) => shown.has(id)));
    }
  };

  const pass = async (correction = '') => {
    const parsed = emptyRoute();
    const all = section.tokens > ROUTE_CHUNK_TOKENS ? windows(section.blocks, ROUTE_CHUNK_TOKENS) : [section.blocks];
    for (const blocks of all) if (blocks.length > 0) await ask(parsed, blocks, correction);
    const missed = uncovered(section.blocks, parsed);
    if (missed.length > 0) {
      for (const blocks of windows(missed, ROUTE_CHUNK_TOKENS)) await ask(parsed, blocks, correction);
    }
    return parsed;
  };

  let route = await pass();
  if (section.blocks.length > 0 && route.recognised === 0) {
    throw new Error(`genesis_route returned no routing lines for ${section.path} after one retry.`);
  }
  const greedy = section.blocks.length < GREEDY_MIN_BLOCKS ? [] : CATCH_ALL.filter((name) =>
    claimsAll(route, name, section.blocks) && otherEntities(route, name) >= GREEDY_MIN_OTHERS);
  if (greedy.length > 0) {
    const names = greedy.map((name) => `"${name}"`).join(' and ');
    const retry = await pass(`Your last reply listed every block under ${names}. That bucket takes only the blocks that are specifically about it, never a whole narrative section. Route the section again.`);
    // A retry that names nothing else is worse than the first reply.
    if (retry.recognised > 0 && greedy.every((name) => !claimsAll(retry, name, section.blocks) || otherEntities(retry, name) > 0)) route = retry;
    for (const name of greedy) {
      if (!claimsAll(route, name, section.blocks)) continue;
      console.warn(`[genesis_route] ${section.path}: "${name}" still claims every block; dropped.`);
      for (const key of ['buckets', 'open', 'override'] as const) route[key].delete(name);
    }
  }

  const left = uncovered(section.blocks, route);
  if (left.length > 0) {
    console.warn(`[genesis_route] ${section.path}: ${left.map((b) => blockId(b.id)).join(', ')} unassigned after retry; filed under world.`);
    addIds(route.buckets, 'world', left.map((b) => b.id));
  }
  const plain = (map: Map<string, Set<number>>) =>
    Object.fromEntries([...map].map(([name, ids]) => [name, [...ids].sort((a, b) => a - b)]));
  return { hash: section.hash, buckets: plain(route.buckets), open: plain(route.open), override: plain(route.override) };
}

// ---------------------------------------------------------------------------
// Deterministic merge of routes into per-entity passages
// ---------------------------------------------------------------------------

/** Articles and plurals do not make a different entity. */
export function slugKey(slug: string): string {
  const bare = slug.replace(/^(?:the|a|an)_(?=.)/, '');
  return bare.length > 3 && /[^aious]s$/.test(bare) ? bare.slice(0, -1) : bare;
}

export interface Slice {
  source: string;
  blocks: Block[];
  /** Position of the source section in document order. */
  order?: number;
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
  existingSlugs: string[] = [],
  /** New bucket name to the entity it is only a part of, from normalizeSlugs(). */
  renames: Record<string, string> = {}
): MergedRoutes {
  const resolve = slugResolver(brief, existingSlugs);
  const seeds = new Map<string, ArchiveBrief['seed_entities'][number]>();
  for (const seed of brief.seed_entities) {
    const slug = toSlug(seed.slug);
    if (!slug || slug === 'index') continue;
    seeds.set(slug, seed);
  }

  const reserved = new Set(['craft', 'meta']);
  // New entities take the shortest article-less spelling seen anywhere.
  const fresh = new Map<string, string>();
  for (const [, route] of routed) {
    for (const bucket of Object.keys(route.buckets)) {
      const name = renames[bucket] ?? bucket;
      if (reserved.has(name) || name === 'index' || resolve(name) !== undefined) continue;
      const bare = name.replace(/^(?:the|a|an)_(?=.)/, '');
      const best = fresh.get(slugKey(name));
      if (!best || bare.length < best.length) fresh.set(slugKey(name), bare);
    }
  }
  const canonical = (bucket: string) => {
    const name = renames[bucket] ?? bucket;
    return resolve(name) ?? fresh.get(slugKey(name)) ?? name;
  };

  const merged: MergedRoutes = { entities: new Map(), craft: [], openCraft: [], sectionSlugs: new Map() };
  for (const [order, [section, route]] of routed.entries()) {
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
    // `meta` wins over `craft`: a note on how to use the document is not a story rule.
    const meta = new Set(route.buckets.meta ?? []);
    const craft = (route.buckets.craft ?? []).filter((id) => !claimed.has(id) && !meta.has(id));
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
        if (part.length > 0) entity.slices.push({ source: section.path, blocks: part, order });
      }
    }
    merged.sectionSlugs.set(section.path, [...targets.keys()].sort());
  }
  for (const entity of merged.entities.values()) entity.slices.sort((a, b) => overrides(a) - overrides(b));
  return merged;
}

export interface NewSlug {
  slug: string;
  /** Heading or opening words of its first block, so the model can tell a subheading from a thing. */
  evidence: string;
}

/** Bucket names the router made up: neither a seed, an alias, an existing file nor reserved. */
export function newSlugs(routed: Array<[RouteSection, SectionRoute]>, brief: ArchiveBrief, existingSlugs: string[] = []): NewSlug[] {
  const resolve = slugResolver(brief, existingSlugs);
  const found = new Map<string, string>();
  for (const [section, route] of routed) {
    for (const [name, ids] of Object.entries(route.buckets)) {
      if (['craft', 'meta', 'world', 'index'].includes(name) || resolve(name) !== undefined || found.has(name)) continue;
      const block = section.blocks[ids[0]! - 1];
      const heading = block && headingText(block.headings.at(-1) ?? '');
      const opening = block?.text.replace(/\s+/g, ' ').slice(0, 100) ?? '';
      found.set(name, heading ? `${heading}: ${opening}` : opening);
    }
  }
  return [...found].map(([slug, evidence]) => ({ slug, evidence })).sort((a, b) => a.slug.localeCompare(b.slug));
}

export const slugsRequest = (candidates: NewSlug[], brief: ArchiveBrief) => [
  `Entities:\n${entityList(brief)}`,
  '',
  'New names:',
  ...candidates.map((c) => `- ${c.slug} :: ${c.evidence}`),
].join('\n');

/** Folds aspect and possessive subheadings into their parent. Anything unsaid or unreadable stays. */
export async function normalizeSlugs(
  ctx: GenesisCallContext,
  candidates: NewSlug[],
  brief: ArchiveBrief
): Promise<Record<string, string>> {
  const reply = await call(ctx, 'genesis_slugs', loadPrompt('genesis_slugs', ctx.promptsDir), slugsRequest(candidates, brief),
    undefined, { temperature: 0.1, maxTokens: 512 });
  const fresh = new Set(candidates.map((c) => c.slug));
  const parents = new Set([...brief.seed_entities.map((s) => toSlug(s.slug)), 'world', ...fresh]);
  const picked = new Map<string, string>();
  for (const line of reply.split('\n')) {
    const match = line.replace(/\*\*|`/g, '').replace(/^\s*[-*]\s+/, '').match(/^\s*([\p{L}\p{N}_]+)\s*(?:->|→)\s*([\p{L}\p{N}_]+)\s*$/u);
    if (match && fresh.has(match[1]!) && parents.has(match[2]!) && match[1] !== match[2]) picked.set(match[1]!, match[2]!);
  }
  const renames: Record<string, string> = {};
  for (const name of picked.keys()) {
    const seen = new Set([name]);
    let parent = picked.get(name)!;
    while (picked.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      parent = picked.get(parent)!;
    }
    // A cycle names no parent.
    if (!seen.has(parent)) renames[name] = parent;
  }
  return renames;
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

/** A heading, a short bold title, or a lead-in whose list is elsewhere: no rule by itself. */
function isStub(line: string): boolean {
  const bare = line.replace(/\*\*|__/g, '').trim();
  if (!bare || /^#{1,6}\s/.test(line) || bare.endsWith(':')) return true;
  return /^(?:\*\*|__)[^*_]+(?:\*\*|__)$/.test(line) && !/[.!?]$/.test(bare) && bare.split(' ').length <= 8;
}

/** Author rules go to the end of author_intent.md; the section is replaced on each compile. */
export function writeCraftConstraints(repoDir: string, lines: string[]): void {
  const file = path.join(repoDir, 'author_intent.md');
  if (!fs.existsSync(file)) return;
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of lines) {
    const line = stripLinks(raw).replace(/\s+/g, ' ').trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '');
    const key = bulletKey(line);
    if (!key || seen.has(key) || isStub(line)) continue;
    seen.add(key);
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

/** Index description without a model call: the section's headings, else its first lines. */
export function describeSection(section: RouteSection): string {
  const headings = [...new Set(section.blocks.flatMap((b) => b.headings))].map(headingText);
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

const stripMarkers = (text: string) => phaseMarkers(text).reduce((out, marker) => out.replaceAll(marker, ''), text).replace(/\s+/g, ' ').trim();

interface Passage {
  source: string;
  order: number;
  block: Block;
}

/**
 * Passages under `### Source: <file> > <heading trail>`, one header per trail and `---` between
 * blocks that were not adjacent. A heading's phase marker is hidden over a block with its own.
 */
function renderPassages(passages: Passage[]): string {
  const parts: string[] = [];
  let shown: string | undefined;
  let last = 0;
  for (const { source, block } of passages) {
    const own = phaseMarkers(block.text).length > 0;
    const trail = block.headings.map((h) => (own ? stripMarkers(headingText(h)) : headingText(h))).filter(Boolean);
    const header = `### Source: ${[source.replace(/^archives\//, ''), ...trail].join(' > ')}`;
    const key = JSON.stringify([source, block.headings, header]);
    if (key !== shown) parts.push(header);
    else if (block.id !== last + 1) parts.push('---');
    shown = key;
    last = block.id;
    parts.push(`${block.open ? '[open] ' : ''}${block.override ? '[override] ' : ''}${block.text}`);
  }
  return parts.join('\n');
}

export interface DistillPlan {
  /** Identical for every chunk of the entity, so it stays in the server's prompt cache. */
  head: string;
  /** Passages in document order, at most DISTILL_CHUNK_TOKENS each. */
  chunks: string[];
  tokens: number;
}

export function distillPlan(entity: EntityPassages, brief: ArchiveBrief): DistillPlan {
  const ordered = entity.slices
    .flatMap((s) => s.blocks.map((block): Passage => ({ source: s.source, order: s.order ?? 0, block })))
    .sort((a, b) => a.order - b.order || a.block.id - b.block.id);
  const groups: Passage[][] = [];
  for (const passage of ordered) {
    const current = groups.at(-1);
    if (current && countTokens(renderPassages([...current, passage])) <= DISTILL_CHUNK_TOKENS) current.push(passage);
    else groups.push([passage]);
  }
  const chunks = groups.map(renderPassages);
  const notes = [brief.time_scheme && `time: ${brief.time_scheme}`, brief.epistemic_cues && `secrets and revisions: ${brief.epistemic_cues}`]
    .filter(Boolean).join('\n');
  const head = [
    `Entity: ${entity.slug}${entity.kind ? ` (${entity.kind})` : ''}${entity.aliases.length ? `; also: ${entity.aliases.join(', ')}` : ''}`,
    ...(notes ? [`Reading notes:\n${notes}`] : []),
  ].join('\n');
  return { head, chunks, tokens: chunks.reduce((sum, chunk) => sum + countTokens(chunk), 0) };
}

/** Earlier bullets as a read-only list. Over the cap, OPEN lines go first, then the oldest. */
function recordedBlock(recorded: Bullet[]): string {
  const lines = recorded.map((b) => ({ tag: b.tag, text: `- ${label(b)}|${b.text}` }));
  const sized = (list: typeof lines) => list.map((l) => ({ ...l, tokens: countTokens(`${l.text}\n`) }));
  let kept = sized(lines);
  let total = kept.reduce((sum, l) => sum + l.tokens, 0);
  if (total > RECORDED_TOKENS) {
    kept = kept.filter((l) => l.tag !== 'OPEN');
    total = kept.reduce((sum, l) => sum + l.tokens, 0);
    let from = 0;
    while (total > RECORDED_TOKENS) total -= kept[from++]!.tokens;
    kept = kept.slice(from);
  }
  return kept.length === 0 ? '' : ['Already recorded (read-only):', ...kept.map((l) => l.text)].join('\n');
}

/** The request for one chunk, given what earlier chunks of the same entity already wrote. */
export const distillRequest = (plan: DistillPlan, chunk: number, recorded: Bullet[] = []): string =>
  [plan.head, recordedBlock(recorded), plan.chunks[chunk]!].filter(Boolean).join('\n\n');

/** Each chunk's request without earlier bullets. */
export function distillRequests(entity: EntityPassages, brief: ArchiveBrief): string[] {
  const plan = distillPlan(entity, brief);
  return plan.chunks.map((_, i) => distillRequest(plan, i));
}

const UNKNOWN_HOLDER = 'unknown';

/** Words the prompt uses where a name goes. */
const PLACEHOLDER_HOLDER = /^(?:holder|who_knows)$/i;
/** `Elias believes…`: the sentence's subject holds the belief. */
const BELIEF_SUBJECT = /^(?:\[[^\]]*\]\s*)?(\p{Lu}[\p{L}'’-]+)\s+(?:still\s+|wrongly\s+)?(?:believes|thinks|assumes|suspects|fears|feels|sees|reads|is (?:sure|convinced))\b/u;
const NOT_A_NAME = /^(?:he|she|they|it|we|i|you|one|this|that|everyone|nobody|someone)$/i;
/** `[B09, B11]` or `(B01-B05)` copied from a passage; `[B2]` stays, as a work may label phases so. */
const BLOCK_TAGS = /\s*[\[(]\s*B\d{2,}(?:\s*(?:[-–—,]|\.\.)\s*B?\d+)*\s*[\])]/g;

const BULLET_LINE_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?\**(FACT|BELIEF|SECRET|CRAFT|OPEN)\**\s*(?:\(([^)|]*)\))?\s*(\[override\])?\s*\**\s*\|\s*(\[override\]\s*)?(.+?)\s*$/i;

export function parseBullets(reply: string): Bullet[] {
  const out: Bullet[] = [];
  for (const line of reply.split('\n')) {
    const match = line.match(BULLET_LINE_RE);
    if (!match) continue;
    let tag = match[1]!.toUpperCase() as ClaimTag;
    let text = stripLinks(match[5]!).replace(/\s+/g, ' ').replace(/^[-*+]\s+/, '').trim();
    // A passage marker copied into the line still applies: a proposal must not pass as fact.
    const copied = text.match(/^(?:\[(?:open|override)\]\s*)+/i)?.[0] ?? '';
    text = text.slice(copied.length).replace(/^[-*+]\s+/, '');
    if (/\[open\]/i.test(copied)) tag = 'OPEN';
    text = text.replace(BLOCK_TAGS, '').replace(/^[\s|]+|[\s|]+$/g, '').replace(/\s*\|+\s*/g, '; ').trim();
    if (!text || /^(?:\.{3}|none\.?|n\/a)$/i.test(text)) continue;
    let named = match[2]?.trim();
    if (named && PLACEHOLDER_HOLDER.test(named)) {
      const subject = text.match(BELIEF_SUBJECT)?.[1];
      named = subject && !NOT_A_NAME.test(subject) ? subject : undefined;
    }
    const holder = tag === 'BELIEF' || tag === 'SECRET' ? named || (tag === 'BELIEF' ? UNKNOWN_HOLDER : undefined) : undefined;
    out.push({ tag, text, ...(holder ? { holder } : {}), ...(match[3] || match[4] || /\[override\]/i.test(copied) ? { override: true } : {}) });
  }
  return out;
}

export function parseBulletsDetailed(raw: string): {
  bullets: Bullet[];
  droppedImportant: string[];
} {
  const bullets = parseBullets(raw);
  const parsedLines = new Set(bullets.map((b) => b.text));
  const droppedImportant: string[] = [];
  for (const rawLine of raw.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim().replace(/^[-*•]\s+|^\d+[.)]\s+/, '');
    if (!line || BULLET_LINE_RE.test(rawLine)) continue;
    if (/\[override\]/i.test(line) || phaseMarkers(line).length > 0) {
      if (!parsedLines.has(line)) droppedImportant.push(line);
    }
  }
  return { bullets, droppedImportant };
}

const holderless = (bullets: Bullet[]) => bullets.some((b) => b.tag === 'BELIEF' && b.holder === UNKNOWN_HOLDER);

export async function distill(
  ctx: GenesisCallContext,
  request: string,
  options?: { omitRecorded?: boolean }
): Promise<Bullet[]> {
  const system = loadPrompt('genesis_distill', ctx.promptsDir);
  const cleanRequest = options?.omitRecorded
    ? request.replace(/\n\nAlready recorded \(read-only\):[\s\S]*?(?=\n\n### Source:|$)/, '')
    : request;
  let problem = '';
  let usable: Bullet[] | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await call(ctx, 'genesis_distill', system, problem ? `${cleanRequest}\n\nYour last reply was rejected: ${problem}` : cleanRequest,
      undefined, { maxTokens: 2048 });
    const detailed = parseBulletsDetailed(reply);
    let bullets = detailed.bullets;
    if (detailed.droppedImportant.length > 0) {
      const recovery = await call(
        ctx,
        'genesis_distill',
        system,
        `${cleanRequest}\n\nEvery line must start with TAG| (e.g. FACT| or [P2] FACT|). Re-emit only these unformatted lines:\n${detailed.droppedImportant.join('\n')}`,
        undefined,
        { maxTokens: 1024 }
      );
      bullets = dedupeBullets([...bullets, ...parseBullets(recovery)]);
    }
    // The prompt's example name, copied for a work that has no one called that.
    if (!/\balice\b/i.test(cleanRequest)) {
      bullets = bullets.map(({ holder, ...b }) => holder?.toLowerCase() !== 'alice' ? { ...b, ...(holder ? { holder } : {}) }
        : { ...b, ...(b.tag === 'BELIEF' ? { holder: UNKNOWN_HOLDER } : {}) });
    }
    if (bullets.length === 0 && !/^\s*NONE\.?\s*$/i.test(reply)) {
      problem = 'every line must be KIND|text, or reply NONE.';
      continue;
    }
    if (!holderless(bullets)) return bullets;
    usable = bullets;
    problem = 'every BELIEF needs its holder, as BELIEF(name)|text, naming the character or group.';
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

/** Bullets that may repeat each other: one kind, holder and phase. Numbers are 1-based. */
export function dedupeGroups(bullets: Bullet[]): number[][] {
  const groups = new Map<string, number[]>();
  bullets.forEach((b, i) => {
    if (!inWorld(b)) return;
    const key = JSON.stringify([b.tag, b.holder ?? '', phaseMarkers(b.text)]);
    groups.set(key, [...(groups.get(key) ?? []), i + 1]);
  });
  return [...groups.values()].filter((ids) => ids.length > 1);
}

export const dedupeRequest = (slug: string, bullets: Bullet[], groups: number[][]) => [
  `Entity: ${slug}`,
  ...groups.flatMap((ids, g) => ['', `Group ${g + 1}:`, ...ids.map((id) => `${id}. ${bullets[id - 1]!.text}`)]),
].join('\n');

const contentWords = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
/** A claimed duplicate must share this much of its wording with the line that stays. */
const DUPLICATE_OVERLAP = 0.5;

/**
 * Applies `14=3` lines (delete 14, a repeat of 3). Nothing is rewritten, and a claim is ignored
 * when it crosses a group, deletes an override, drops a line others rest on, or the two differ.
 */
export function applyDuplicates(bullets: Bullet[], groups: number[][], reply: string): Bullet[] {
  const deleted = new Set<number>();
  const keepers = new Set<number>();
  for (const match of reply.matchAll(/^\s*(?:[-*]\s+)?(\d+)\s*=\s*(\d+)\s*$/gm)) {
    const [gone, kept] = [Number(match[1]), Number(match[2])];
    if (gone === kept || deleted.has(kept) || keepers.has(gone)) continue;
    if (!groups.some((ids) => ids.includes(gone) && ids.includes(kept))) continue;
    if (bullets[gone - 1]!.override) continue;
    const words = contentWords(bullets[gone - 1]!.text);
    const other = contentWords(bullets[kept - 1]!.text);
    if (words.size === 0 || [...words].filter((w) => other.has(w)).length < words.size * DUPLICATE_OVERLAP) continue;
    deleted.add(gone);
    keepers.add(kept);
  }
  return bullets.filter((_, i) => !deleted.has(i + 1));
}

const TIMING_OVERLAP = 0.75;
/** Very short lines share most words by chance. */
const TIMING_MIN_WORDS = 4;

/**
 * Near-identical canon lines of one kind and holder whose timing markers differ, one of them
 * possibly having none. Neither can be judged right from wording, so the pair is only reported.
 */
export function timingConflicts(bullets: Bullet[]): Array<[Bullet, Bullet]> {
  const lines = bullets.filter((b) => inWorld(b) && !b.override).map((bullet) => ({
    bullet,
    timing: JSON.stringify(phaseMarkers(bullet.text).sort()),
    words: contentWords(stripMarkers(bullet.text)),
  }));
  return lines.flatMap((a, i) => lines.slice(i + 1).flatMap((b): Array<[Bullet, Bullet]> => {
    if (a.timing === b.timing || a.bullet.tag !== b.bullet.tag || a.bullet.holder !== b.bullet.holder) return [];
    const smaller = Math.min(a.words.size, b.words.size);
    if (smaller < TIMING_MIN_WORDS) return [];
    const shared = [...a.words].filter((w) => b.words.has(w)).length;
    return shared >= smaller * TIMING_OVERLAP ? [[a.bullet, b.bullet]] : [];
  }));
}

/** The model's reply of duplicate pairs; cached by the caller under its request. */
export const findDuplicates = (ctx: GenesisCallContext, request: string) =>
  call(ctx, 'genesis_dedupe', loadPrompt('genesis_dedupe', ctx.promptsDir), request, undefined, { temperature: 0.1, maxTokens: 512 });

/** Only in-world statements are sorted; CRAFT and OPEN have their own destinations. */
export const inWorld = (bullet: Bullet) => bullet.tag === 'FACT' || bullet.tag === 'BELIEF' || bullet.tag === 'SECRET';

const label = (b: Bullet) => `${b.tag}${b.holder ? `(${b.holder})` : ''}${b.override ? ' [override]' : ''}`;

/** An entity file line: who believes or knows stays attached. */
function bulletLine(b: Bullet): string {
  // Stays visible, so a later reader knows which of two lines is authoritative.
  const mark = b.override ? '[OVERRIDE] ' : '';
  if (b.tag === 'BELIEF') return `- ${mark}(Belief: ${b.holder ?? UNKNOWN_HOLDER}) ${b.text}`;
  if (b.tag === 'SECRET') return `- ${mark}(Secret${b.holder ? `, known to ${b.holder}` : ''}) ${b.text}`;
  return `- ${mark}${b.text}`;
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

/** STAGE and SHOW sharing more numbers than this is a confused reply, not a slip. */
const TINY_OVERLAP = 2;

function extractInnerPhaseTokens(marker: string): string[] {
  const inner = marker.replace(/^\[|\]$/g, '').toLowerCase();
  return inner.match(/\b[a-z]{0,4}\d+[a-z0-9]*\b/g) ?? [];
}

export function matchesDeferredMarker(text: string, laterRaw: string[], laterTokens: Set<string>): boolean {
  if (laterRaw.some((m) => text.includes(m))) return true;
  if (laterTokens.size === 0) return false;
  return phaseMarkers(text).some((marker) =>
    extractInnerPhaseTokens(marker).some((tok) => laterTokens.has(tok))
  );
}

/** A number listed twice: a placement beats DROP, then SHOW beats STAGE beats INV. */
function parseSort(reply: string, max: number): { places: Map<number, Place>; overlap: number[]; badOverlap: number[] } {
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
  const overlap: number[] = [];
  const badOverlap: number[] = [];
  const places = new Map([...listed].map(([id, found]): [number, Place] => {
    if (found.has('STAGE') && found.has('SHOW')) overlap.push(id);
    if (found.has('INV') && (found.has('STAGE') || found.has('SHOW'))) badOverlap.push(id);
    return [id, found.has('SHOW') ? 'SHOW' : found.has('STAGE') ? 'STAGE' : found.has('INV') ? 'INV' : 'DROP'];
  }));
  return { places, overlap, badOverlap };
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
      const { places: sorted, overlap, badOverlap } = parseSort(reply, batch.length);
      best = new Map([...best, ...sorted]);
      const found = [...best.values()];
      const missingIds = Array.from({ length: batch.length }, (_, i) => i + 1).filter((id) => !best.has(id));
      const allDropped = found.length > 0 && found.every((p) => p === 'DROP');
      const empty = hasSettled && !found.some((p) => p === 'INV' || p === 'STAGE');
      const wide = overlap.length > TINY_OVERLAP || (overlap.length > 0 && !found.includes('STAGE'));
      if (missingIds.length === 0 && badOverlap.length === 0 && !empty && !allDropped && !wide) break;
      problem = badOverlap.length > 0 ? `Conflicting IDs: ${[...new Set(badOverlap)].join(', ')}.`
        : wide ? `numbers ${overlap.join(', ')} are in both STAGE and SHOW.`
          : allDropped ? 'every number is in DROP.'
            : empty ? 'INV and STAGE are both empty.'
              : `Missing IDs: ${missingIds.join(', ')}.`;
    }
    // Dropping every distilled bullet would empty the entity: keep them off camera instead.
    if (best.size > 0 && [...best.values()].every((p) => p === 'DROP')) {
      console.warn(`[genesis_sort] ${passages.slug}: every bullet was dropped; kept under Showrunner.`);
      for (const id of best.keys()) best.set(id, 'SHOW');
    }
    if (best.size === 0) throw new Error(`genesis_sort returned no INV/STAGE/SHOW/DROP lines for ${passages.slug}.`);
    // Unlisted bullets fail closed to Showrunner. An earlier batch's verdict on a repeated override stands.
    batch.forEach((bullet, i) => { if (!places.has(bullet)) places.set(bullet, best.get(i + 1) ?? 'SHOW'); });
  }

  // Markers the projection puts after T0, unless it also lists them as already reached.
  const reachedRaw = [...(input.spec?.established_prior ?? []), ...(input.spec?.active_now ?? [])].flatMap(phaseMarkers);
  const reached = new Set(reachedRaw);
  const reachedTokens = new Set(reachedRaw.flatMap(extractInnerPhaseTokens));
  const later = (input.spec?.deferred_after_t0 ?? []).flatMap(phaseMarkers).filter((m) => !reached.has(m));
  const laterTokens = new Set(
    later.flatMap(extractInnerPhaseTokens).filter((tok) => !reachedTokens.has(tok))
  );
  const open = (b: Bullet) =>
    b.tag !== 'SECRET' && b.tag !== 'BELIEF' && !matchesDeferredMarker(b.text, later, laterTokens);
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
