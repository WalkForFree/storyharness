import fs from 'node:fs';
import path from 'node:path';
import { getEncoding, type Tiktoken } from 'js-tiktoken';

let cachedEncoder: Tiktoken | null = null;

function getTokenEncoder(): Tiktoken {
  if (!cachedEncoder) {
    cachedEncoder = getEncoding('cl100k_base');
  }
  return cachedEncoder;
}

/**
 * Normalizes Windows CRLF/CR line endings to POSIX LF.
 */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Converts Windows backslashes to POSIX forward slashes for Markdown wikilinks and indexes.
 */
export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Counts exact tokens using cl100k_base via js-tiktoken.
 */
export function countTokens(text: string): number {
  if (text.length === 0) return 0;
  return getTokenEncoder().encode(normalizeNewlines(text), [], []).length;
}

/**
 * Reads a UTF-8 text file and normalizes line endings to LF.
 */
export function readTextNormalized(filePath: string): string {
  const raw = fs.readFileSync(filePath, 'utf8');
  return normalizeNewlines(raw);
}

/**
 * Writes a UTF-8 text file with normalized LF line endings, creating parent dirs if needed.
 */
export function writeTextNormalized(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, normalizeNewlines(content), 'utf8');
}

/**
 * Strips outer [[ and ]] brackets from a wikilink string if present.
 */
export function stripWikilink(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^\[\[(.+)\]\]$/);
  return match ? match[1]!.trim() : trimmed;
}

/**
 * Extracts a canonical entity slug from a wikilink or entity path like:
 * - "[[elena]]" -> "elena"
 * - "[[entities/elena.md]]" -> "elena"
 * - "[[entities/elena.md#main/Stage]]" -> "elena"
 * - "elena" -> "elena"
 * Returns null if the reference explicitly targets another top-level folder/file (units/, staged/, debts.yaml, archives/).
 */
export function extractEntitySlugFromRef(raw: string): string | null {
  const inner = toPosixPath(stripWikilink(raw));
  const [withoutFrag] = inner.split('#');
  const [withoutLine] = (withoutFrag ?? '').split(':');
  const clean = (withoutLine ?? '').trim();
  if (!clean) return null;

  if (
    clean.startsWith('units/') ||
    clean.startsWith('staged/') ||
    clean.startsWith('archives/') ||
    clean.startsWith('states/') ||
    clean === 'debts.yaml' ||
    clean === 'narrative_profile.yaml'
  ) {
    return null;
  }

  if (clean.startsWith('entities/')) {
    const base = clean.slice('entities/'.length);
    if (base.includes('/')) return null;
    return base.replace(/\.md$/i, '');
  }

  if (clean.includes('/')) return null;
  return clean.replace(/\.md$/i, '');
}

export interface WikilinkOccurrence {
  raw: string;
  target: string;
  line: number;
}

/**
 * Extracts all [[wikilinks]] and their 1-indexed line numbers from markdown text.
 */
export function extractAllWikilinks(text: string): WikilinkOccurrence[] {
  const normalized = normalizeNewlines(text);
  const lines = normalized.split('\n');
  const results: WikilinkOccurrence[] = [];
  const re = /\[\[([^\[\]\n]+?)\]\]/g;

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i]!;
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(lineText)) !== null) {
      results.push({
        raw: match[0],
        target: match[1]!.trim(),
        line: i + 1,
      });
    }
  }
  return results;
}

export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Executes a git command synchronously inside repoDir with normalized LF outputs.
 */
export function runGit(repoDir: string, args: string[]): GitCommandResult {
  const proc = Bun.spawnSync({
    cmd: ['git', ...args],
    cwd: repoDir,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const decoder = new TextDecoder();
  return {
    exitCode: proc.exitCode,
    stdout: normalizeNewlines(decoder.decode(proc.stdout)),
    stderr: normalizeNewlines(decoder.decode(proc.stderr)),
  };
}

/**
 * Returns true if the git repository has at least one commit (HEAD resolves).
 */
export function gitHasHead(repoDir: string): boolean {
  const res = runGit(repoDir, ['rev-parse', '--verify', 'HEAD']);
  return res.exitCode === 0;
}

/**
 * Lists files matching *.md in a subdirectory (excluding specified filenames), sorted lexicographically.
 */
export function listMarkdownFiles(dirPath: string, exclude: Set<string> = new Set()): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md') && !exclude.has(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
