import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { initStoryRepo } from '@story-harness/repo';
import {
  buildSourceSpanIndex,
  findUncoveredLines,
  materializeSpanIndexToRepo,
  numberLines,
  type SpanRunner,
} from '../src/sourceSpanIndex.js';

const tempDirs: string[] = [];
const makeRepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-span-'));
  tempDirs.push(dir);
  initStoryRepo(dir);
  return dir;
};
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('sourceSpanIndex', () => {
  it('preserves 100% of uncovered content lines by retrying and failing closed verbatim to Showrunner', async () => {
    const dir = makeRepo();
    let indexCalls = 0;
    const runner: SpanRunner = {
      promptsDir: path.join(process.cwd(), 'apps/harness/prompts'),
      stateDir: path.join(dir, '.state'),
      concurrency: async () => 2,
      complete: async (_sys, user, opts) => {
        if (opts.phase.startsWith('span_classify_')) {
          if (user.includes('016_rev.md')) {
            return { content: JSON.stringify({ section_kind: 'revision', summary: 'Rev notes', phases_seen: [], entities_seen: [] }) };
          }
          if (user.includes('013_open.md')) {
            return { content: JSON.stringify({ section_kind: 'brainstorm_only', summary: 'Open Qs', phases_seen: [], entities_seen: [] }) };
          }
          return {
            content: JSON.stringify({
              section_kind: 'canon',
              summary: 'World and relic rules',
              phases_seen: ['P1', 'P7'],
              entities_seen: [
                { slug: 'slavery_system', name: 'Slavery', role: 'rule' },
                { slug: 'teleport_relic', name: 'Teleport Relic', role: 'item' },
              ],
            }),
          };
        }
        if (opts.phase === 'span_registry') {
          return {
            content: JSON.stringify({
              phases: [
                { id: 'P1', label: 'Arrival', order: 0 },
                { id: 'P7', label: 'Failed return', order: 1 },
              ],
              phase_aliases: [],
              entities: [
                { slug: 'slavery_system', name: 'Slavery', aliases: [], role: 'rule', prose_match: 'wikilink_only' },
                { slug: 'teleport_relic', name: 'Teleport Relic', aliases: [], role: 'item', prose_match: 'name_and_aliases' },
              ],
              slug_aliases: [],
            }),
          };
        }
        if (opts.phase.startsWith('span_index_')) {
          indexCalls++;
          if (opts.phase.includes('retry')) {
            // Leave line 4 still uncovered to test fail-closed verbatim fallback.
            return { content: JSON.stringify({ spans: [] }) };
          }
          return {
            content: JSON.stringify({
              spans: [
                {
                  start_line: 2,
                  end_line: 2,
                  entities: ['slavery_system'],
                  access: 'fact',
                  holder: null,
                  known_by: [],
                  hidden_from: [],
                  tier: 'spine',
                  temporal: { kind: 'permanent', phase: null, end_phase: null },
                },
                {
                  start_line: 3,
                  end_line: 3,
                  entities: ['teleport_relic'],
                  access: 'fact',
                  holder: null,
                  known_by: [],
                  hidden_from: [],
                  tier: 'spine',
                  temporal: { kind: 'after', phase: 'P7', end_phase: null },
                },
              ],
            }),
          };
        }
        if (opts.phase === 'span_entity_introductions') {
          return {
            content: JSON.stringify({
              introductions: [
                { slug: 'slavery_system', introduced: { kind: 'permanent', phase: null, end_phase: null } },
                { slug: 'teleport_relic', introduced: { kind: 'after', phase: 'P7', end_phase: null } },
              ],
            }),
          };
        }
        return { content: '{}' };
      },
    };

    const sections = [
      {
        path: 'archives/010_world.md',
        text: '# World\n- Enforcement is pay-to-play.\n- Teleport relic obtained after P7.\n- Upfront buyout removes bank oversight.',
      },
      { path: 'archives/013_open.md', text: '# Open Qs\n- Maybe?' },
      { path: 'archives/016_rev.md', text: 'Rev 7: return takes a century.' },
    ];
    const num = numberLines(sections[0]!.text);
    expect(findUncoveredLines(num.contentLineNumbers, [{ start_line: 2, end_line: 3 }])).toEqual([4]);

    const idx = await buildSourceSpanIndex(runner, sections);
    expect(indexCalls).toBe(2); // initial + 1 retry for L4
    expect(idx.uncovered_fallback_count).toBe(1);
    expect(idx.revision_sections).toEqual(['archives/016_rev.md']);

    const { lockedEntities, warnings } = materializeSpanIndexToRepo(
      dir,
      idx,
      sections,
      { phase_id: 'P1', premise: 'Test', premise_overrides: [], selected_by: 'user' },
      {
        phase_id: 'P1',
        branch: null,
        premise_overrides: [],
        core_premise: 'Core',
        primary_conflicts: [],
        established_prior_state: 'Prior',
        active_right_now: 'Active',
        deferred_future: 'Future',
        immutable_boundaries: [],
        style_directives: [],
      }
    );

    expect(lockedEntities).toEqual(['teleport_relic']);
    expect(warnings.some((w) => w.includes('uncovered'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'entities/slavery_system.md'), 'utf8')).toContain('Enforcement is pay-to-play.');
    expect(fs.readFileSync(path.join(dir, 'entities/world.md'), 'utf8')).toContain('Upfront buyout removes bank oversight.');
    expect(fs.readFileSync(path.join(dir, 'desk_stage.md'), 'utf8')).not.toContain('teleport_relic');
    expect(fs.readFileSync(path.join(dir, 'desk_showrunner.md'), 'utf8')).toContain('[[archives/016_rev.md]]');
    expect(fs.readFileSync(path.join(dir, 'author_intent.md'), 'utf8')).toContain('Rev 7: return takes a century.');
  });
});
