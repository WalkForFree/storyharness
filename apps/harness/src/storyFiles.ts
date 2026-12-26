/** Read-only, LLM-free access to a story repo for the viewer and MCP clients. */
import fs from 'node:fs';
import path from 'node:path';
import { readTextNormalized } from '@story-harness/repo';
import { resolveRgPath } from '@story-harness/llm';

export class StoryFileError extends Error {
  constructor(readonly status: 400 | 404, message: string) {
    super(message);
    this.name = 'StoryFileError';
  }
}

export const SEARCH_SCOPES = ['all', 'units', 'entities', 'archives'] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];
export interface SearchMatch { file: string; line: number; text: string }
export interface SearchResult { matches: SearchMatch[]; truncated: boolean }

export const SEARCH_LIMITS = { matches: 40, totalChars: 12_000, lineChars: 240, queryChars: 500 } as const;
const CONTEXT_LINES = 2;
const RG_TIMEOUT_MS = 10_000;

/** `.git`, including the spellings Windows resolves to it (`.GIT`, `.git.`, `git~1`). */
function isGitSegment(segment: string): boolean {
  const name = segment.replace(/[. ]+$/, '').toLowerCase();
  return name === '.git' || /^git~\d+$/.test(name);
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Resolves a repo-relative path to a real file inside the story, or throws. */
function resolveStoryFile(repoDir: string, requested: string): { full: string; relative: string } {
  const segments = requested.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.');
  // A colon covers drive letters and NTFS alternate data streams.
  if (!segments.length || /^[\\/]/.test(requested) || /[:\0]/.test(requested) || segments.some((s) => s === '..' || isGitSegment(s))) {
    throw new StoryFileError(400, 'path must be a relative path inside the story, outside .git/.');
  }
  const root = fs.realpathSync(repoDir);
  let full: string;
  try { full = fs.realpathSync(path.join(root, ...segments)); }
  catch { throw new StoryFileError(404, 'File not found.'); }
  // Checked again after resolving symlinks and junctions.
  if (!isInside(root, full) || path.relative(root, full).split(path.sep).some(isGitSegment)) {
    throw new StoryFileError(400, 'path must be a relative path inside the story, outside .git/.');
  }
  if (!fs.statSync(full).isFile()) throw new StoryFileError(404, 'File not found.');
  return { full, relative: segments.join('/') };
}

function splitLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function lineParam(value: string | null, name: string): number | undefined {
  if (value === null) return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) throw new StoryFileError(400, `${name} must be a positive integer.`);
  return parsed;
}

export function readStoryFile(repoDir: string, params: URLSearchParams) {
  const start = lineParam(params.get('startLine'), 'startLine');
  const end = lineParam(params.get('endLine'), 'endLine');
  if (start !== undefined && end !== undefined && end < start) throw new StoryFileError(400, 'endLine must not be before startLine.');
  const file = resolveStoryFile(repoDir, params.get('path') ?? '');
  const text = readTextNormalized(file.full);
  const lines = splitLines(text);
  const startLine = start ?? 1;
  const endLine = Math.min(end ?? lines.length, lines.length);
  const sliced = start !== undefined || end !== undefined;
  return { path: file.relative, content: sliced ? lines.slice(startLine - 1, endLine).join('\n') : text, startLine, endLine, totalLines: lines.length };
}

/** Lines of one file that rg (or the fallback) returned: matches plus their context. */
interface FileHits { file: string; lines: Map<number, string>; matched: number[]; columns: Map<number, number> }

/**
 * The query as a regular expression, or null to match it as plain text: when it does not
 * compile, or holds a `[[wikilink]]`, which would otherwise parse as a character class.
 */
function asPattern(query: string): RegExp | null {
  if (query.includes('[[')) return null;
  try { return new RegExp(query, 'i'); } catch { return null; }
}

async function rgSearch(rg: string, repoDir: string, target: string, query: string, literal: boolean): Promise<{ files: FileHits[]; stopped: boolean }> {
  const proc = Bun.spawn({
    cmd: [rg, '--no-config', '--json', '-n', '-C', String(CONTEXT_LINES), ...(literal ? ['--fixed-strings'] : []), '--ignore-case', '--no-ignore',
      '--sort', 'path', '--max-count', String(SEARCH_LIMITS.matches + 1), '--glob', '!.git', '-e', query, '--', target],
    cwd: repoDir, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore',
  });
  let stopped = false;
  const timer = setTimeout(() => { stopped = true; proc.kill(); }, RG_TIMEOUT_MS);
  const files: FileHits[] = [];
  let matches = 0;
  let buffer = '';
  const decoder = new TextDecoder();
  const consume = (line: string) => {
    if (!line) return;
    const event = JSON.parse(line) as { type: string; data: { path?: { text?: string }; lines?: { text?: string }; line_number?: number; submatches?: Array<{ start: number }> } };
    if (event.type !== 'match' && event.type !== 'context') return;
    const file = event.data.path?.text?.replace(/\\/g, '/').replace(/^\.\//, '');
    const number = event.data.line_number;
    if (!file || number === undefined) return;
    let hits = files.at(-1);
    if (hits?.file !== file) files.push(hits = { file, lines: new Map(), matched: [], columns: new Map() });
    // rg reports non-UTF-8 lines as base64; they are left blank.
    hits.lines.set(number, (event.data.lines?.text ?? '').replace(/\r?\n$/, ''));
    if (event.type === 'match') {
      hits.matched.push(number);
      // rg counts bytes; convert to a string index.
      hits.columns.set(number, Buffer.from(hits.lines.get(number)!).subarray(0, event.data.submatches?.[0]?.start ?? 0).toString().length);
      matches++;
    }
  };
  try {
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      const complete = buffer.split('\n');
      buffer = complete.pop()!;
      for (const line of complete) consume(line);
      // Well past the cap, so the last reported match already has its trailing context.
      if (matches > SEARCH_LIMITS.matches + CONTEXT_LINES) { proc.kill(); break; }
    }
    const code = await proc.exited;
    if (code === 2 && !files.length) throw new Error('rg failed');
  } finally {
    clearTimeout(timer);
  }
  return { files, stopped };
}

/** The same case-insensitive search for machines without rg. */
function scanSearch(repoDir: string, target: string, query: string): FileHits[] {
  const needle = query.toLowerCase();
  const pattern = asPattern(query);
  const files: FileHits[] = [];
  let matches = 0;
  const visit = (rel: string) => {
    if (matches > SEARCH_LIMITS.matches) return;
    const full = path.join(repoDir, rel);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) {
      // Hidden entries (and so .git) are skipped, as rg does.
      for (const name of fs.readdirSync(full).sort()) if (!name.startsWith('.')) visit(rel === '.' ? name : `${rel}/${name}`);
      return;
    }
    if (!stat.isFile()) return;
    const text = readTextNormalized(full);
    if (text.includes('\0')) return;
    const all = splitLines(text);
    const hits: FileHits = { file: rel, lines: new Map(), matched: [], columns: new Map() };
    all.forEach((line, i) => {
      const column = pattern ? line.search(pattern) : line.toLowerCase().indexOf(needle);
      if (column < 0) return;
      hits.matched.push(i + 1);
      hits.columns.set(i + 1, column);
      for (let j = Math.max(0, i - CONTEXT_LINES); j <= Math.min(all.length - 1, i + CONTEXT_LINES); j++) hits.lines.set(j + 1, all[j]!);
    });
    matches += hits.matched.length;
    if (hits.matched.length) files.push(hits);
  };
  visit(target);
  return files;
}

/** Shortens a long line, keeping the matched text in view (prose paragraphs are one line). */
function clip(line: string, at: number): string {
  if (line.length <= SEARCH_LIMITS.lineChars) return line;
  const from = Math.max(0, Math.min(at - 80, line.length - SEARCH_LIMITS.lineChars));
  const to = from + SEARCH_LIMITS.lineChars;
  return `${from > 0 ? '…' : ''}${line.slice(from, to)}${to < line.length ? '…' : ''}`;
}

/**
 * One entry per matching line; `text` is that line with up to two lines either side.
 * `rgPath: null` forces the TypeScript fallback.
 */
export async function searchStory(repoDir: string, params: URLSearchParams, rgPath = resolveRgPath()): Promise<SearchResult> {
  const query = params.get('q') ?? '';
  if (!query.trim() || query.length > SEARCH_LIMITS.queryChars || /[\r\n\0]/.test(query)) {
    throw new StoryFileError(400, `q must be a single line of 1 to ${SEARCH_LIMITS.queryChars} characters.`);
  }
  const scope = (params.get('scope') ?? 'all') as SearchScope;
  if (!SEARCH_SCOPES.includes(scope)) throw new StoryFileError(400, `scope must be one of: ${SEARCH_SCOPES.join(', ')}.`);
  const target = scope === 'all' ? '.' : scope;
  // A scope folder that is missing, or is a link out of the repo, has nothing to search.
  if (scope !== 'all') {
    const dir = path.join(repoDir, scope);
    if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) return { matches: [], truncated: false };
  }

  let files: FileHits[] | undefined;
  let stopped = false;
  if (rgPath) {
    // A pattern rg rejects (its syntax differs slightly from JavaScript's) is retried as plain text.
    for (const literal of asPattern(query) ? [false, true] : [true]) {
      try { ({ files, stopped } = await rgSearch(rgPath, repoDir, target, query, literal)); break; }
      catch { /* try plain text, then the TypeScript fallback */ }
    }
  }
  files ??= scanSearch(repoDir, target, query);

  const matches: SearchMatch[] = [];
  let chars = 0;
  for (const hits of files) {
    for (const line of hits.matched) {
      const window: string[] = [];
      for (let n = line - CONTEXT_LINES; n <= line + CONTEXT_LINES; n++) {
        const text = hits.lines.get(n);
        if (text !== undefined) window.push(clip(text, hits.columns.get(n) ?? 0));
      }
      const match = { file: hits.file, line, text: window.join('\n') };
      chars += JSON.stringify(match).length;
      if (matches.length >= SEARCH_LIMITS.matches || chars > SEARCH_LIMITS.totalChars) return { matches, truncated: true };
      matches.push(match);
    }
  }
  return { matches, truncated: stopped };
}

/** Every `archives/<name>/INDEX.md`, each labelled with its path. */
export function readArchiveIndex(repoDir: string): string | undefined {
  const root = path.join(repoDir, 'archives');
  if (!fs.existsSync(root)) return undefined;
  const parts = fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(root, entry.name, 'INDEX.md')))
    .map((entry) => entry.name)
    .sort()
    .map((name) => `<!-- archives/${name}/INDEX.md -->\n${readTextNormalized(path.join(root, name, 'INDEX.md')).trim()}`);
  return parts.length ? parts.join('\n\n') : undefined;
}
