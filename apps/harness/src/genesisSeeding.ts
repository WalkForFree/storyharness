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
  loadDebts,
  loadEntities,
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
}

async function call(
  ctx: GenesisCallContext,
  phase: string,
  system: string,
  user: string,
  responseFormat?: Record<string, unknown>
): Promise<string> {
  const res = await ctx.scheduler.run(
    { role: 'assistant', priority: 'NORMAL', signal: ctx.signal },
    (signal, physicalSlotId) => ctx.client.chatCompletions({
      id_slot: physicalSlotId,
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

const TIMELINE_RE = /timeline/i;
const CAST_RE = /\b(cast|characters?|protagonists?|antagonists?|heroine|hero)\b/i;
const WORLD_RE = /\b(setting|world|locations?|places?|factions?|magic|rules?|species|creatures?|items?|opening)\b/i;
const NOT_ENTITY_RE = /\b(theme|tone|style|pov|tense|brainstorm|tbd|ideas?|appendix|history|glossary|later|future|endgame|epilogue)\b/i;
export const MAX_ENTITY_SECTIONS = 12;

/**
 * Opening sections to seed from. Cast and world headings are preferred; a bible with no
 * cast heading contributes every section that is not clearly something else. The timeline
 * is always included and comes last, so entities are sourced from their own sections.
 */
export function selectEntitySections(sections: ArchiveSection[]): ArchiveSection[] {
  const timeline = sections.filter((s) => TIMELINE_RE.test(s.heading));
  const rest = sections.filter((s) => !TIMELINE_RE.test(s.heading));
  const hasCast = rest.some((s) => CAST_RE.test(s.heading));
  const chosen = rest.filter((s) =>
    CAST_RE.test(s.heading) || WORLD_RE.test(s.heading) || (!hasCast && !NOT_ENTITY_RE.test(s.heading)));
  if (chosen.length > MAX_ENTITY_SECTIONS) {
    console.warn('[Genesis] sections left in the archive:', chosen.slice(MAX_ENTITY_SECTIONS).map((s) => s.path));
  }
  return [...chosen.slice(0, MAX_ENTITY_SECTIONS), ...timeline];
}

/** Sections that can state open threads or prose-style rules. */
export function selectThreadSections(sections: ArchiveSection[]): ArchiveSection[] {
  const chosen = sections.filter((s) =>
    /\b(intro(?:duction)?|premise|overview|summary|theme|timeline|opening|tone|style|pov|writing)\b/i.test(s.heading));
  return chosen.length > 0 ? chosen : sections;
}

// ---------------------------------------------------------------------------
// Entity seeding
// ---------------------------------------------------------------------------

interface SeededEntity {
  slug: string;
  kind: string;
  status: string;
  source?: string;
  invariants: string[];
  showrunner: string[];
  stage: string[];
}

function parseEntityBlocks(reply: string, source: string | undefined): SeededEntity[] {
  const parts = reply.replace(/^```.*$/gm, '').split(/^===\s*FILE:\s*(.+?)\s*===\s*$/m);
  const entities: SeededEntity[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const slug = toSlug(parts[i]!);
    if (!slug || slug === 'index') continue;
    const block = parts[i + 1]!.trim();
    const frontmatter = block.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
    const field = (name: string) => frontmatter.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'))?.[1]?.replace(/^["']|["']$/g, '').trim();
    const entity: SeededEntity = {
      slug,
      kind: field('kind') ?? 'character',
      status: field('status') ?? 'active',
      source,
      invariants: [],
      showrunner: [],
      stage: [],
    };
    let current: string[] | undefined;
    for (const line of block.replace(/^---\n[\s\S]*?\n---/, '').split('\n')) {
      const heading = line.match(/^#{1,6}\s+(.+?)\s*$/)?.[1];
      if (heading) {
        current = /^invariants/i.test(heading) ? entity.invariants
          : /^showrunner/i.test(heading) ? entity.showrunner
            : /^stage/i.test(heading) ? entity.stage
              : undefined;
      } else if (line.trim()) current?.push(stripLinks(line.trimEnd()));
    }
    entities.push(entity);
  }
  return entities;
}

function renderEntity(entity: SeededEntity): string {
  const frontmatter = YAML.stringify(
    { kind: entity.kind, status: entity.status, ...(entity.source ? { source: entity.source } : {}) },
    { lineWidth: 0 }
  ).trimEnd();
  return [
    '---', frontmatter, '---',
    '## Invariants', ...entity.invariants,
    '## Epoch: main',
    '### Showrunner', ...entity.showrunner,
    '### Stage', ...entity.stage,
    '',
  ].join('\n');
}

/**
 * One call over one preloaded file. `created` holds what this run has written, so a later
 * section can add bullets to it; files that were already on disk are never touched.
 */
export async function seedEntitiesFromFile(
  ctx: GenesisCallContext,
  repoDir: string,
  relPath: string,
  created: Map<string, SeededEntity>,
  { citeSource = true } = {}
): Promise<void> {
  const source = citeSource ? `[[${relPath}]]` : undefined;
  const entityDir = path.join(repoDir, 'entities');
  const known = fs.existsSync(entityDir)
    ? fs.readdirSync(entityDir).filter((n) => /\.md$/i.test(n) && n !== 'INDEX.md').map((n) => n.replace(/\.md$/i, ''))
    : [];
  const user = [
    `SOURCE: ${source ?? '(none: omit the source line)'}`,
    `Known slugs: ${known.join(', ') || '(none)'}`,
    '',
    readTextNormalized(path.join(repoDir, relPath)).trim(),
  ].join('\n');
  const system = loadPrompt('genesis_entities', ctx.promptsDir);

  let entities: SeededEntity[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await call(ctx, 'genesis_entities', system, attempt === 0 ? user
      : `${user}\n\nYour last reply was rejected. Use the exact "=== FILE: entities/<slug>.md ===" format with non-empty ## Invariants and ### Stage, or reply NONE.`);
    if (/^\s*NONE\.?\s*$/i.test(reply)) return;
    entities = parseEntityBlocks(reply, source);
    if (entities.length > 0 && entities.every((e) => e.invariants.length > 0 && e.stage.length > 0)) break;
  }
  if (entities.length === 0) throw new Error(`Entity seeding returned no entity files for ${relPath}.`);

  for (const entity of entities) {
    const file = path.join(entityDir, `${entity.slug}.md`);
    const earlier = created.get(entity.slug);
    if (!earlier && fs.existsSync(file)) continue;
    if (earlier) {
      for (const key of ['invariants', 'showrunner', 'stage'] as const) {
        earlier[key].push(...entity[key].filter((line) => !earlier[key].includes(line)));
      }
    }
    const next = earlier ?? entity;
    created.set(next.slug, next);
    writeTextNormalized(file, renderEntity(next));
  }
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

const DesksSchema = z.object({ active_stage: z.array(z.string()), off_stage: z.array(z.string()) });
const DESKS_JSON_SCHEMA = {
  type: 'object',
  properties: { active_stage: stringArray, off_stage: stringArray },
  required: ['active_stage', 'off_stage'],
  additionalProperties: false,
};

export const isSettingKind = (kind: string) => ['setting', 'world', 'location', 'rule'].includes(kind.toLowerCase());

/** The first epoch holding a non-empty section; freshly seeded entities only have `main`. */
function epochWith(entity: ParsedEntity, section: string): string | undefined {
  const main = entity.epochs.find((e) => e.id === 'main' && e.sections[section]?.trim());
  return (main ?? entity.epochs.find((e) => e.sections[section]?.trim()))?.id;
}

export function renderDesks(repoDir: string, activeStage: string[]): { showrunner: string; stage: string } {
  const entities = [...loadEntities(repoDir).entities.values()]
    .filter((e) => !e.isRedirect)
    .sort((a, b) => a.slug.localeCompare(b.slug));
  const link = (target: string) => `- [[${target}]]`;

  const showrunner = ['# Desk: Showrunner', ''];
  for (const entity of entities) {
    const file = `entities/${entity.slug}.md`;
    showrunner.push(link(entity.invariantsRaw.trim() ? `${file}#Invariants` : file));
    const epoch = epochWith(entity, 'Showrunner');
    if (epoch) showrunner.push(link(`${file}#${epoch}/Showrunner`));
  }
  for (const debt of loadDebts(repoDir).debts) {
    if (debt.status !== 'RESOLVED') showrunner.push(link(`debts.yaml#${debt.debt_id}`));
  }
  const archiveRoot = path.join(repoDir, 'archives');
  const archives = fs.existsSync(archiveRoot)
    ? fs.readdirSync(archiveRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => `archives/${e.name}`).sort()
    : [];
  for (const archive of archives) {
    if (!fs.existsSync(path.join(repoDir, archive, 'INDEX.md'))) continue;
    showrunner.push(link(`${archive}/INDEX.md`));
    for (const section of listArchiveSections(repoDir, archive)) {
      if (TIMELINE_RE.test(section.heading)) showrunner.push(link(section.path));
    }
  }

  const stage = ['# Desk: Stage', ''];
  for (const entity of entities) {
    if (entity.slug !== 'world' && !activeStage.includes(entity.slug)) continue;
    const file = `entities/${entity.slug}.md`;
    if (entity.invariantsRaw.trim()) stage.push(link(`${file}#Invariants`));
    const epoch = epochWith(entity, 'Stage');
    if (epoch) stage.push(link(`${file}#${epoch}/Stage`));
  }
  return { showrunner: `${showrunner.join('\n')}\n`, stage: `${stage.join('\n')}\n` };
}

/** One call picks who is on stage; both desk files are rendered here. */
export async function seedDesks(ctx: GenesisCallContext, repoDir: string): Promise<{ offStage: string[] }> {
  const entities = [...loadEntities(repoDir).entities.values()].filter((e) => !e.isRedirect);
  let activeStage: string[] = [];
  let offStage: string[] = [];
  if (entities.length > 0) {
    const slugs = entities.map((e) => e.slug);
    const cast = entities.filter((e) => !isSettingKind(e.frontmatter.kind ?? '')).map((e) => e.slug);
    const user = [
      readTextNormalized(path.join(repoDir, 'entities', 'INDEX.md')).trim(),
      '',
      readTextNormalized(path.join(repoDir, 'author_intent.md')).trim(),
    ].join('\n');
    const picked = await callJson(ctx, 'genesis_desks', loadPrompt('genesis_desks', ctx.promptsDir), user, 'genesis_desks', DESKS_JSON_SCHEMA, (value) => {
      const parsed = DesksSchema.parse(value);
      const off = parsed.off_stage.map(toSlug);
      const active = parsed.active_stage.map(toSlug).filter((s) => slugs.includes(s) && !off.includes(s));
      if (cast.some((s) => !off.includes(s)) && !active.some((s) => cast.includes(s))) {
        throw new Error('active_stage must name at least one entity from the cast.');
      }
      return { active, off };
    });
    activeStage = picked.active;
    // Anything the model did not place stays off stage, so Slot 0 never sees it early.
    offStage = slugs.filter((s) => s !== 'world' && !activeStage.includes(s));
  }
  const desks = renderDesks(repoDir, activeStage);
  writeTextNormalized(path.join(repoDir, 'desk_showrunner.md'), desks.showrunner);
  writeTextNormalized(path.join(repoDir, 'desk_stage.md'), desks.stage);
  return { offStage };
}

// ---------------------------------------------------------------------------
// unit_00
// ---------------------------------------------------------------------------

export function renderGenesisUnit(authorIntent: string): string {
  const paragraphs = stripLinks(authorIntent)
    .split(/\n(?=#{1,6}\s)|\n\s*\n/)
    .map((block) => {
      const heading = block.trim().match(/^#{1,6}\s+(.+)/)?.[1] ?? '';
      const prose = block.replace(/^\s*#{1,6}\s.*$/gm, '').replace(/^\s*(?:[-*]|\d+\.)\s+/gm, '').replace(/\s+/g, ' ').trim();
      return { heading, prose };
    })
    .filter((p) => p.prose);
  const anchor = (paragraphs.find((p) => /opening|starting|premise/i.test(p.heading)) ?? paragraphs[0])?.prose ?? 'The story opens.';
  const clip = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, '')}…`;
  const sentence = anchor.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? anchor;
  const frontmatter = YAML.stringify({ strand: 'main', meaning: `Story opens: ${clip(sentence, 200)}` }, { lineWidth: 0 }).trimEnd();
  return `---\n${frontmatter}\n---\n${clip(anchor, 600)}\n`;
}
