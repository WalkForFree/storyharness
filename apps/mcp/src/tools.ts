/** The six tools. Schemas are hand-written so they stay flat for small local models. */
import path from 'node:path';
import { buildBriefing, latestCommittedUnit, type StoryState } from './briefing.ts';
import { Harness, HarnessError } from './harness.ts';

export const PROSE_LIMIT = 3500;
export const READ_LIMIT = 12_000;

const STORY_ID = { type: 'string', description: 'Story id (letters, digits, "_" or "-").' } as const;
const READ_TARGETS = ['unit', 'entity', 'author_intent', 'taste', 'debts', 'timeline', 'desk_stage', 'desk_showrunner', 'entities_index', 'archive_index', 'file'];
const SCOPES = ['all', 'units', 'entities', 'archives'];
const KINDS = ['taste', 'defer', 'pivot'];

interface Property { type: 'string' | 'number' | 'boolean'; description?: string; enum?: string[] }
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, Property>; required: string[]; additionalProperties: false };
}

const tool = (name: string, description: string, properties: Record<string, Property>, required: string[] = []): ToolDefinition =>
  ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });

export const TOOLS: ToolDefinition[] = [
  tool('story_open', 'Open a story (or list stories if story_id is omitted). Always call first when starting or switching a story to receive the full Story Briefing.',
    { story_id: STORY_ID }),
  tool('story_create', 'Create a new story from a premise and/or a Story Bible, and return its Story Briefing. Can take several minutes.', {
    story_id: { type: 'string', description: 'Optional id; derived from the title when omitted.' },
    title: { type: 'string' },
    premise: { type: 'string' },
    bible_markdown: { type: 'string', description: 'Story Bible as Markdown text.' },
    bible_path: { type: 'string', description: 'Path to a .md Story Bible (file or folder) on this machine.' },
    reader_taste: { type: 'string', description: 'Prose preferences, kept as written.' },
    cycle: { type: 'string', enum: ['A', 'B'] },
    preset_id: { type: 'string', description: 'Narrative preset id, e.g. long_form_novel.' },
  }),
  tool('story_read', 'Read exact canon, prose units, entities, desks, or archive files directly with optional line slicing (no LLM delay).', {
    story_id: STORY_ID,
    target: { type: 'string', enum: READ_TARGETS },
    name: { type: 'string', description: 'unit: unit id (latest if omitted). entity: slug. archive_index: archive name (all if omitted). file: relative path.' },
    start_line: { type: 'number', description: '1-based, inclusive.' },
    end_line: { type: 'number', description: '1-based, inclusive.' },
  }, ['story_id', 'target']),
  tool('story_search', 'Fast keyword/regex search across committed units, entities, or Story Bible archives.', {
    story_id: STORY_ID,
    query: { type: 'string', description: 'Keyword or regular expression; case-insensitive.' },
    scope: { type: 'string', enum: SCOPES },
  }, ['story_id', 'query']),
  tool('story_write_next', 'Generate the next canonical story unit via the Story Harness engine (streams live into viewer_url and commits to Git). Never write canonical story chapters directly in chat, and do not re-paste the full prose back to the user — discuss or react concisely.', {
    story_id: STORY_ID,
    direction: { type: 'string', description: "The reader's direction for this unit." },
  }, ['story_id']),
  tool('story_steer', 'Steer the story. taste: add a lasting prose preference or veto. defer: put a plot thread on hold until earliest_unit. pivot: DESTRUCTIVE, rolls back to target_unit, discarding later units, then writes a new one; confirm with the user first.', {
    story_id: STORY_ID,
    kind: { type: 'string', enum: KINDS },
    instruction: { type: 'string' },
    target_unit: { type: 'string', description: 'pivot only: the last unit to keep, e.g. unit_03.' },
    earliest_unit: { type: 'number', description: 'defer only: unit number when the thread may return.' },
  }, ['story_id', 'kind', 'instruction']),
];

export interface ToolContext {
  signal?: AbortSignal;
  /** Present only when the client asked for progress. */
  progress?: (message: string) => void;
}
export interface ToolOutcome { data: Record<string, unknown>; isError?: boolean }
export interface ToolOptions { harnessUrl: string; webUrl: string; writeTimeoutMs: number; createTimeoutMs: number; heartbeatMs?: number }

type Args = Record<string, unknown>;

function validate(definition: ToolDefinition, args: Args): void {
  const { properties, required } = definition.inputSchema;
  for (const name of required) if (args[name] === undefined || args[name] === '') throw new HarnessError(`Missing required argument: ${name}`);
  for (const [name, value] of Object.entries(args)) {
    const property = properties[name];
    if (!property) throw new HarnessError(`Unknown argument: ${name}`);
    if (value === undefined) continue;
    if (typeof value !== property.type) throw new HarnessError(`${name} must be a ${property.type}.`);
    if (property.enum && !property.enum.includes(value as string)) throw new HarnessError(`${name} must be one of: ${property.enum.join(', ')}.`);
  }
  if (typeof args.story_id === 'string' && !/^[a-zA-Z0-9_-]+$/.test(args.story_id)) throw new HarnessError('story_id may only contain letters, digits, "_" and "-".');
}

const str = (args: Args, name: string): string | undefined => (typeof args[name] === 'string' && args[name] !== '' ? args[name] as string : undefined);

export function createTools(options: ToolOptions) {
  const harness = new Harness(options.harnessUrl.replace(/\/+$/, ''));
  const webUrl = options.webUrl.replace(/\/+$/, '');
  const viewerUrl = (id: string) => `${webUrl}/?story=${id}`;
  const api = (id: string, rest: string) => `/api/stories/${id}/${rest}`;
  const state = (id: string, signal?: AbortSignal) => harness.json<StoryState>(api(id, 'state'), signal);
  /** Writes and genesis runs that outlived their tool call. */
  const inFlight = new Set<string>();

  /**
   * Waits for `work` up to `timeoutMs`, sending heartbeats. A timeout stops the waiting only:
   * aborting the request would make the harness cancel the generation.
   */
  async function waitFor(work: Promise<unknown>, timeoutMs: number, context: ToolContext, label: () => string): Promise<'done' | 'timeout'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const beat = setInterval(() => context.progress?.(label()), options.heartbeatMs ?? 5_000);
    try {
      return await Promise.race([
        work.then(() => 'done' as const),
        new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
      clearInterval(beat);
    }
  }

  async function open(args: Args, context: ToolContext): Promise<ToolOutcome> {
    const id = str(args, 'story_id');
    if (!id) {
      const list = await harness.json<{ stories: string[]; summaries?: unknown[] }>('/api/stories', context.signal);
      return { data: { stories: list.summaries ?? list.stories, viewer_url: webUrl } };
    }
    return { data: buildBriefing(id, viewerUrl(id), await state(id, context.signal)) };
  }

  async function create(args: Args, context: ToolContext): Promise<ToolOutcome> {
    const premise = str(args, 'premise');
    const bibleText = str(args, 'bible_markdown');
    const biblePath = str(args, 'bible_path');
    if (!premise && !bibleText && !biblePath) throw new HarnessError('Provide premise, bible_markdown or bible_path.');
    const title = str(args, 'title');
    const slug = title?.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    const id = str(args, 'story_id') ?? (slug ? `${slug}_${Date.now().toString(36).slice(-4)}` : `story_${Date.now()}`);
    const narrative = {
      ...(title ? { title } : {}),
      ...(str(args, 'cycle') ? { cycle: args.cycle } : {}),
      ...(str(args, 'preset_id') ? { presetId: args.preset_id } : {}),
    };
    const body = {
      id,
      premise: premise ?? '',
      ...(str(args, 'reader_taste') ? { readerTaste: args.reader_taste } : {}),
      ...(Object.keys(narrative).length ? { narrativeProfile: narrative } : {}),
      // The harness only ingests a bible that arrives as seedArchive.
      ...(bibleText || biblePath ? { seedArchive: { sourceName: 'story_bible', type: 'md', ...(bibleText ? { bibleText } : { sourcePathOrUrl: path.resolve(biblePath!) }) } } : {}),
    };
    let phase = 'Starting story setup';
    let failure: string | undefined;
    let ready = false;
    inFlight.add(id);
    // keep=1: a cancelled call leaves a resumable draft instead of deleting it.
    const work = harness.stream('/api/stories?stream=1&keep=1', body, ({ event, data }) => {
      if (event === 'phase') { phase = data.label ?? data.message ?? data.phase; context.progress?.(phase); }
      else if (event === 'ready') ready = true;
      else if (event === 'error') failure = [data.code, data.phase, data.message].filter(Boolean).join(' · ');
    }, context.signal).catch((error: unknown) => {
      if (error instanceof HarnessError && error.code === 'STORY_EXISTS') throw new HarnessError(`STORY_EXISTS: a story with id "${id}" already exists and was not changed. Call story_create again with a different story_id, or story_open to continue the existing one.`, 409, error.code);
      throw error;
    }).finally(() => inFlight.delete(id));
    work.catch(() => {});
    if (await waitFor(work, options.createTimeoutMs, context, () => phase) === 'timeout') {
      return { data: { story_id: id, viewer_url: viewerUrl(id), status: 'still_running', note: 'Setup continues in the harness. Call story_open later; do not create it again.' } };
    }
    if (failure || !ready) throw new HarnessError(`Story setup failed: ${failure ?? 'the stream ended early'}. A draft may remain under story_id "${id}"; it can be resumed in the viewer.`);
    return { data: buildBriefing(id, viewerUrl(id), await state(id, context.signal)) };
  }

  async function read(args: Args, context: ToolContext): Promise<ToolOutcome> {
    const id = args.story_id as string;
    const target = args.target as string;
    const start = args.start_line as number | undefined;
    const end = args.end_line as number | undefined;
    for (const n of [start, end]) if (n !== undefined && (!Number.isInteger(n) || n < 1)) throw new HarnessError('start_line and end_line must be positive integers.');
    if (start !== undefined && end !== undefined && end < start) throw new HarnessError('end_line must not be before start_line.');
    const sliced = start !== undefined || end !== undefined;
    let name = str(args, 'name');
    const bare = (folder: string) => {
      const value = name!.replace(new RegExp(`^${folder}/`), '').replace(/\.md$/i, '');
      if (!value || /[\\/]/.test(value)) throw new HarnessError(`name must be a plain ${folder} id.`);
      return value;
    };

    const fromText = (file: string, text: string): ToolOutcome => {
      const lines = text.split('\n');
      if (lines.at(-1) === '') lines.pop();
      const first = start ?? 1;
      const wanted = lines.slice(first - 1, end ?? lines.length);
      let content = '';
      let used = 0;
      for (const line of wanted) {
        if (used && content.length + 1 + line.length > READ_LIMIT) break;
        content += `${used ? '\n' : ''}${line.slice(0, READ_LIMIT)}`;
        used++;
      }
      const clipped = used === 1 && (wanted[0]?.length ?? 0) > READ_LIMIT;
      const more = used < wanted.length;
      return { data: { story_id: id, target, path: file, content, start_line: first, end_line: first + used - 1, total_lines: lines.length, truncated: more || clipped, ...(more ? { next_start_line: first + used } : {}) } };
    };
    const whole = async (route: string, file: string) => fromText(file, await harness.text(api(id, route), context.signal));
    const fromFiles = async (file: string): Promise<ToolOutcome> => {
      // Fetched whole and sliced here so truncation and line numbers are reported one way.
      const query = new URLSearchParams({ path: file });
      const res = await harness.json<{ path: string; content: string }>(api(id, `files?${query}`), context.signal);
      return fromText(res.path, res.content);
    };

    if (target === 'unit') {
      name ??= latestCommittedUnit(await state(id, context.signal))?.unitId;
      if (!name) throw new HarnessError('This story has no committed unit yet.');
      const unit = bare('units');
      return sliced ? fromFiles(`units/${unit}.md`) : whole(`units/${encodeURIComponent(unit)}`, `units/${unit}.md`);
    }
    if (target === 'entity') {
      if (!name) throw new HarnessError('name (the entity slug) is required.');
      const slug = bare('entities');
      return sliced ? fromFiles(`entities/${slug}.md`) : whole(`entities/${encodeURIComponent(slug)}`, `entities/${slug}.md`);
    }
    if (target === 'file') {
      if (!name) throw new HarnessError('name (a path inside the story) is required.');
      return fromFiles(name);
    }
    if (target === 'archive_index') {
      if (name) return fromFiles(`archives/${bare('archives')}/INDEX.md`);
      const index = (await state(id, context.signal)).archiveIndex;
      if (index === undefined) throw new HarnessError('This story has no archive index.');
      return fromText('archives/*/INDEX.md', index);
    }
    const files: Record<string, string> = {
      author_intent: 'author_intent.md', taste: 'reader_taste.md', debts: 'debts.yaml', timeline: 'units/TIMELINE.md',
      desk_stage: 'desk_stage.md', desk_showrunner: 'desk_showrunner.md', entities_index: 'entities/INDEX.md',
    };
    return fromFiles(files[target]!);
  }

  async function search(args: Args, context: ToolContext): Promise<ToolOutcome> {
    const id = args.story_id as string;
    const scope = str(args, 'scope') ?? 'all';
    const query = new URLSearchParams({ q: args.query as string, scope });
    const result = await harness.json<{ matches: unknown[]; truncated: boolean }>(api(id, `search?${query}`), context.signal);
    return { data: { story_id: id, query: args.query, scope, ...result } };
  }

  async function entityTexts(id: string, slugs: string[]): Promise<Map<string, string>> {
    const texts = new Map<string, string>();
    for (let i = 0; i < slugs.length; i += 8) {
      await Promise.all(slugs.slice(i, i + 8).map(async (slug) => {
        try { texts.set(slug, await harness.text(api(id, `entities/${encodeURIComponent(slug)}`))); } catch { /* listed but unreadable */ }
      }));
    }
    return texts;
  }

  async function writeNext(args: Args, context: ToolContext): Promise<ToolOutcome> {
    const id = args.story_id as string;
    const result = (fields: Record<string, unknown>) => ({
      story_id: id, unit_id: null, meaning: null, prose: '', prose_truncated: false, entities_updated: [] as string[], viewer_url: viewerUrl(id), ...fields,
    });
    if (inFlight.has(id)) return { data: result({ status: 'still_running', note: 'The previous write has not finished. Call story_open later.' }) };
    inFlight.add(id);
    let handedOff = false;
    try {
      const before = await state(id, context.signal);
      const known = new Set((before.units ?? []).map((unit) => unit.unitId));
      const entitiesBefore = await entityTexts(id, before.entities ?? []);
      let unit: { unit_id: string; text: string } | undefined;
      let failure: string | undefined;
      let complete = false;
      let label = 'Waiting for the harness';
      let tokens = 0;
      const work = harness.stream(api(id, 'turn'), { external_input: str(args, 'direction') ?? '' }, ({ event, data }) => {
        if (event === 'status' && data.status === 'complete') complete = true;
        else if (event === 'status') { label = data.message; context.progress?.(label); }
        else if (event === 'token' && ++tokens % 50 === 0) context.progress?.(`Writing… ${tokens} tokens`);
        else if (event === 'unit_ready') { unit = data; context.progress?.(`${data.unit_id} written; committing`); }
        else if (event === 'error') failure = [data.code, data.message].filter(Boolean).join(': ');
      }, context.signal).finally(() => inFlight.delete(id));
      handedOff = true;
      work.catch(() => {});
      const outcome = await waitFor(work, options.writeTimeoutMs, context, () => label);

      const prose = (unit?.text ?? '').trim();
      const truncated = prose.length > PROSE_LIMIT;
      // Cut at a paragraph or sentence end when there is one reasonably close to the limit.
      const head = prose.slice(0, PROSE_LIMIT);
      const boundary = Math.max(head.lastIndexOf('\n\n'), head.lastIndexOf('. ') + 1);
      const written = {
        unit_id: unit?.unit_id ?? null,
        prose: truncated ? head.slice(0, boundary > PROSE_LIMIT / 2 ? boundary : PROSE_LIMIT).trimEnd() : prose,
        prose_truncated: truncated,
        ...(truncated ? { full_prose: `story_read(target: "unit", name: "${unit!.unit_id}")` } : {}),
      };
      if (outcome === 'timeout') {
        return { data: result({ ...written, status: unit ? 'committing' : 'still_running', note: 'The harness is still working. Call story_open later; do not call story_write_next again yet.' }) };
      }
      if (failure || !complete) {
        const error = failure ?? 'The turn stream ended early.';
        if (!unit) throw new HarnessError(`Writing failed: ${error}`);
        return { data: result({ ...written, status: 'commit_failed', error }), isError: true };
      }
      if (!unit) throw new HarnessError('The turn finished without producing a unit.');

      const after = await state(id, context.signal);
      const entitiesAfter = await entityTexts(id, after.entities ?? []);
      const changed = [...new Set([...entitiesBefore.keys(), ...entitiesAfter.keys()])].filter((slug) => entitiesBefore.get(slug) !== entitiesAfter.get(slug)).sort();
      const meaning = after.units?.find((u) => u.unitId === unit!.unit_id)?.frontmatter?.meaning ?? null;
      return {
        data: result({
          ...written,
          meaning,
          entities_updated: changed,
          status: known.has(unit.unit_id) ? 'recovered_pending_unit' : 'committed',
          ...(known.has(unit.unit_id) ? { note: 'This committed an earlier unfinished unit; the direction was not used.' } : {}),
        }),
      };
    } finally {
      if (!handedOff) inFlight.delete(id);
    }
  }

  async function steer(args: Args, context: ToolContext): Promise<ToolOutcome> {
    const id = args.story_id as string;
    const kind = args.kind as string;
    const instruction = args.instruction as string;
    let body: Record<string, unknown> = { instruction };
    if (kind === 'defer') {
      const earliest = args.earliest_unit as number | undefined;
      if (earliest === undefined || !Number.isInteger(earliest) || earliest < 0) throw new HarnessError('defer needs earliest_unit (a whole unit number).');
      body = { summary: instruction, earliestUnit: earliest };
    }
    if (kind === 'pivot') {
      if (!str(args, 'target_unit')) throw new HarnessError('pivot needs target_unit (the last unit to keep).');
      body = { targetUnitTag: args.target_unit, pivotInstruction: instruction };
    }
    const base = { ok: true, story_id: id, kind, viewer_url: viewerUrl(id) };
    // Not tied to the caller's signal: a half-applied steering change is worse than a late one.
    const work = harness.post(api(id, `steering/${kind}`), body);
    work.catch(() => {});
    if (await waitFor(work, options.writeTimeoutMs, context, () => `Applying ${kind}`) === 'timeout') {
      return { data: { ...base, ok: false, status: 'still_running', note: 'Not confirmed yet. Call story_open later; do not repeat it.' } };
    }
    return { data: base };
  }

  const handlers: Record<string, (args: Args, context: ToolContext) => Promise<ToolOutcome>> = {
    story_open: open, story_create: create, story_read: read, story_search: search, story_write_next: writeNext, story_steer: steer,
  };

  return async function callTool(name: string, args: Args = {}, context: ToolContext = {}): Promise<ToolOutcome> {
    try {
      const definition = TOOLS.find((candidate) => candidate.name === name);
      if (!definition) throw new HarnessError(`Unknown tool: ${name}`);
      validate(definition, args);
      return await handlers[name]!(args, context);
    } catch (error) {
      return { data: { error: (error as Error).message }, isError: true };
    }
  };
}
