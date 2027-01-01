import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { initStoryRepo } from '@story-harness/repo';
import {
  buildSectionManifests,
  compileStructuredCanon,
  enforceTriageSafety,
  parseClaimsWithSalvage,
  planStage1Batches,
  type Stage01Runner,
} from '../src/genesisStage01.ts';

const tempDirs: string[] = [];
const makeRepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-stage01-'));
  tempDirs.push(dir);
  initStoryRepo(dir);
  return dir;
};
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Stage 0 + Stage 1 structured compiler', () => {
  it('downgrades uncertain brainstorm classification to mixed when canonical headings exist', () => {
    const sections = [
      { path: 'archives/004_elias.md', text: '# Elias\n## Abilities\nShallow mage.\n\n## Open Questions\nMaybe?' },
      { path: 'archives/013_open_questions.md', text: '# Open Questions\nShould someone betray him?' },
    ];
    const manifests = buildSectionManifests(sections);
    const safe = enforceTriageSafety(
      {
        sections: [
          { path: 'archives/004_elias.md', role: 'brainstorm', bundle: 'none' },
          { path: 'archives/013_open_questions.md', role: 'brainstorm', bundle: 'none' },
        ],
        phase_catalog: [],
        entity_catalog: [],
      },
      manifests
    );
    expect(safe.sections[0]!.role).toBe('mixed');
    expect(safe.sections[1]!.role).toBe('brainstorm');
  });

  it('salvages complete claim objects from a truncated JSON array', () => {
    const truncated =
      '{"c":[{"e":"world","t":"Pay-to-play enforcement.","tier":"A","ep":"fact","ps":"timeless"},{"e":"elias","t":"Wide shallow mage.","tier":"A","ep":"fact","ps":"timeless"},{"e":"kethra","t":"Unfinished';
    const res = parseClaimsWithSalvage(truncated);
    expect(res.truncated).toBe(true);
    expect(res.claims).toHaveLength(2);
    expect(res.claims[1]!.e).toBe('elias');
  });

  it('sub-splits oversized bundles under 0.45 * slotCtx instead of overflowing', () => {
    const bigText = 'Sentence about Elias and his magic system. '.repeat(350);
    const sections = [
      { path: 'archives/004.md', text: bigText },
      { path: 'archives/005.md', text: bigText },
      { path: 'archives/006.md', text: bigText },
    ];
    const plan = planStage1Batches(
      sections,
      {
        sections: sections.map((s) => ({ path: s.path, role: 'canonical', bundle: 'cast_and_relationships' })),
        phase_catalog: [],
        entity_catalog: [],
      },
      200,
      12_288
    );
    expect(plan.mode).toBe('clustered');
    if (plan.mode === 'clustered') {
      expect(plan.batches.length).toBeGreaterThan(1);
    }
  });

  it('forces [after P7] and deferred phase_ref claims to Showrunner and keeps Tier B separate', async () => {
    const dir = makeRepo();
    const stateDir = path.join(dir, '.state');
    const runner: Stage01Runner = {
      stateDir,
      promptsDir: path.join(process.cwd(), 'apps/harness/prompts'),
      slotCtx: async () => 12_288,
      concurrency: async () => 2,
      complete: async () =>
        JSON.stringify({
          c: [
            {
              e: 'teleport_relic',
              t: 'Obtained very late in the story.',
              tier: 'A',
              ep: 'fact',
              ps: 'active',
              pr: null,
              pn: 'after P7',
            },
            {
              e: 'kethra',
              t: 'Wears a pale blue-grey scarf.',
              tier: 'B',
              ep: 'fact',
              ps: 'timeless',
            },
            {
              e: 'world',
              t: 'Law enforcement requires payment.',
              tier: 'A',
              ep: 'fact',
              ps: 'timeless',
            },
          ],
        }),
    };

    const triage = {
      sections: [{ path: 'archives/003.md', role: 'canonical' as const, bundle: 'world_and_rules' }],
      phase_catalog: [{ id: 'p7', label: 'Failed return', markers: ['P7'] }],
      entity_catalog: [
        { slug: 'teleport_relic', name: 'Teleport Relic', aliases: [], role: 'item' as const, kind: 'item', available_at_t0: false },
        { slug: 'kethra', name: 'Kethra', aliases: [], role: 'cast' as const, kind: 'character', available_at_t0: true },
        { slug: 'world', name: 'World', aliases: [], role: 'setting' as const, kind: 'setting', available_at_t0: true },
      ],
    };
    const phaseT0 = { prior: [], active: [], deferred: ['p7'], excluded_by_premise: [] };
    const sections = [{ path: 'archives/003.md', text: 'Timeline and world facts.' }];
    const plan = planStage1Batches(sections, triage, 0, 12_288);
    if (plan.mode !== 'single' && plan.mode !== 'clustered') throw new Error('Expected single/clustered');

    const out = await compileStructuredCanon(runner, dir, sections, triage, phaseT0, plan);
    expect(out.lockedEntities).toEqual(['teleport_relic']);
    expect(fs.readFileSync(path.join(dir, 'entities/teleport_relic.md'), 'utf8')).toContain('### Showrunner\n- [after P7] Obtained very late');
    expect(fs.readFileSync(path.join(dir, 'entities/kethra.md'), 'utf8')).toContain('<!-- tier:B -->');
    expect(fs.readFileSync(path.join(dir, 'entities/world.md'), 'utf8')).toContain('## Invariants\n- Law enforcement requires payment.');
  });
});
