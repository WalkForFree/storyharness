import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveRgPath } from '@story-harness/llm';
import { initStoryRepo } from '@story-harness/repo';
import { createHarnessServer } from '../src/server.ts';
import { SEARCH_LIMITS, searchStory, type SearchResult } from '../src/storyFiles.ts';

let root: string;
let repo: string;
let server: ReturnType<typeof createHarnessServer>;

const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const get = async (pathname: string, params: Record<string, string> = {}) => {
  const url = new URL(`/api/stories/s1/${pathname}`, server.url);
  url.search = new URLSearchParams(params).toString();
  const res = await fetch(url);
  return { status: res.status, body: await res.json() as Record<string, any> };
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-files-'));
  repo = path.join(root, 'stories', 's1');
  initStoryRepo(repo);
  write('units/unit_01.md', 'one\r\ntwo\r\nthe Lantern burns\r\nfour\r\nfive\r\nsix\r\n');
  write('entities/mara.md', 'Mara carries a lantern.\n');
  write('archives/bible/INDEX.md', '# Bible\n- lantern lore\n');
  // Model calls would fail: nothing listens here.
  server = createHarnessServer({ port: 0, storiesRoot: path.join(root, 'stories'), stateDir: path.join(root, 'state'), baseUrl: 'http://127.0.0.1:1' });
});
afterEach(() => {
  server.stop(true);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('GET state', () => {
  test('adds authorIntent and archiveIndex, omitting the index when there is none', async () => {
    // state parses every unit, so this one needs real frontmatter.
    write('units/unit_01.md', '---\nstrand: main\nmeaning: The lantern is lit.\n---\nThe lantern burns.\n');
    write('author_intent.md', '# Author Intent\n\nKeep it quiet.\n');
    const { body } = await get('state');
    expect(body.authorIntent).toContain('Keep it quiet.');
    expect(body.archiveIndex).toBe('<!-- archives/bible/INDEX.md -->\n# Bible\n- lantern lore');
    fs.rmSync(path.join(repo, 'archives', 'bible'), { recursive: true });
    expect((await get('state')).body).not.toHaveProperty('archiveIndex');
  });
});

describe('GET files', () => {
  test('returns LF text, whole or sliced by 1-based lines', async () => {
    expect((await get('files', { path: 'units/unit_01.md' })).body).toEqual({ path: 'units/unit_01.md', content: 'one\ntwo\nthe Lantern burns\nfour\nfive\nsix\n', startLine: 1, endLine: 6, totalLines: 6 });
    expect((await get('files', { path: 'units/unit_01.md', startLine: '2', endLine: '3' })).body.content).toBe('two\nthe Lantern burns');
    expect((await get('files', { path: 'units/unit_01.md', startLine: '6', endLine: '99' })).body).toMatchObject({ content: 'six', endLine: 6 });
    expect((await get('files', { path: 'units/unit_01.md', startLine: '50' })).body.content).toBe('');
    const badRanges: Record<string, string>[] = [
      { startLine: '0' },
      { startLine: 'x' },
      { startLine: '3', endLine: '2' },
    ];
    for (const bad of badRanges) {
      expect((await get('files', { path: 'units/unit_01.md', ...bad })).status).toBe(400);
    }
  });

  test('refuses anything outside the story or inside .git', async () => {
    fs.writeFileSync(path.join(root, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(root, 'secret.txt'), path.join(repo, 'escape.md'));
    fs.symlinkSync(path.join(repo, '.git'), path.join(repo, 'gitlink'));
    const bad = ['', '../../secret.txt', 'units/../../secret.txt', '..\\..\\secret.txt', '/etc/passwd', '\\\\host\\share', 'C:\\Windows\\win.ini',
      '.git/config', '.GIT/config', '.git./config', 'units/../.git/config', 'GIT~1/config', 'escape.md', 'gitlink/config'];
    for (const p of bad) {
      const res = await get('files', { path: p });
      expect([p, res.status]).toEqual([p, 400]);
    }
    expect((await get('files', { path: 'units/nope.md' })).status).toBe(404);
    expect((await get('files', { path: 'units' })).status).toBe(404);
  });
});

const engines: Array<[string, string | null]> = [['TypeScript fallback', null]];
if (resolveRgPath()) engines.push(['rg', resolveRgPath()]);

describe.each(engines)('search with %s', (_name, rg) => {
  const search = (params: Record<string, string>) => searchStory(repo, new URLSearchParams(params), rg);

  test('matches keywords and regular expressions case-insensitively, with two lines of context, by scope', async () => {
    const all = await search({ q: 'lantern' });
    expect(all.matches.map((m) => [m.file, m.line])).toEqual([['archives/bible/INDEX.md', 2], ['entities/mara.md', 1], ['units/unit_01.md', 3]]);
    expect(all.matches[2]!.text).toBe('one\ntwo\nthe Lantern burns\nfour\nfive');
    expect(all.truncated).toBe(false);
    for (const scope of ['units', 'entities', 'archives']) {
      const found = (await search({ q: 'lantern', scope })).matches;
      expect(found.map((m) => m.file.split('/')[0])).toEqual([scope]);
    }
    expect((await search({ q: 'l.ntern' })).matches).toHaveLength(3);
    expect((await search({ q: 'mara|lore' })).matches).toHaveLength(2);
    // Invalid patterns and wikilinks are matched as plain text.
    write('entities/odd.md', 'see [[mara]] (unclosed\n');
    expect((await search({ q: '(unclosed' })).matches.map((m) => m.file)).toEqual(['entities/odd.md']);
    expect((await search({ q: '[[mara]]' })).matches.map((m) => m.file)).toEqual(['entities/odd.md']);
    expect((await search({ q: '--files' })).matches).toEqual([]);
  });

  test('never searches .git or follows links out of the story', async () => {
    fs.writeFileSync(path.join(repo, '.git', 'note.md'), 'zebra\n');
    fs.writeFileSync(path.join(root, 'outside.md'), 'zebra\n');
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(repo, 'units', 'link.md'));
    expect((await search({ q: 'zebra' })).matches).toEqual([]);
  });

  test('caps match count, line length and total size', async () => {
    write('units/many.md', 'needle\n'.repeat(500));
    const many = await search({ q: 'needle' });
    expect(many.matches).toHaveLength(SEARCH_LIMITS.matches);
    expect(many.truncated).toBe(true);
    write('units/long.md', `${'x'.repeat(5000)} haystack ${'y'.repeat(5000)}\n`);
    const long = await search({ q: 'haystack' });
    expect(long.matches[0]!.text).toContain('haystack');
    expect(long.matches[0]!.text.length).toBeLessThanOrEqual(SEARCH_LIMITS.lineChars + 2);
    write('units/wide.md', `wide ${'z'.repeat(500)}\n`.repeat(100));
    const wide = await search({ q: 'wide' });
    expect(wide.truncated).toBe(true);
    expect(JSON.stringify(wide.matches).length).toBeLessThanOrEqual(SEARCH_LIMITS.totalChars + SEARCH_LIMITS.matches + 2);
  });
});

describe('GET search', () => {
  test('serves compact JSON and validates input', async () => {
    const res = await get('search', { q: 'lantern', scope: 'entities' });
    expect(res.body as SearchResult).toEqual({ matches: [{ file: 'entities/mara.md', line: 1, text: 'Mara carries a lantern.' }], truncated: false });
    expect((await get('search')).status).toBe(400);
    expect((await get('search', { q: 'a', scope: 'git' })).status).toBe(400);
    expect((await fetch(new URL('/api/stories/missing/search?q=a', server.url))).status).toBe(404);
    expect((await fetch(new URL('/api/stories/missing/files?path=a', server.url))).status).toBe(404);
  });
});
