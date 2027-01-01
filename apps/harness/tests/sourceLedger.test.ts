import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { deriveAtT0, evalTemporal, type PhaseNode, type SourceLedger, type T0Spec } from '@story-harness/shared';
import { initStoryRepo } from '@story-harness/repo';
import { buildSourceLedger, materializeLedgerToRepo, type LedgerRunner } from '../src/sourceLedger.js';

const tempDirs: string[] = [];
const makeRepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-ledger-'));
  tempDirs.push(dir);
  initStoryRepo(dir);
  return dir;
};
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('evalTemporal & deriveAtT0', () => {
  const phases: PhaseNode[] = [
    { id: 'P1', label: 'Arrival', order: 0 },
    { id: 'P3', label: 'Ledger', order: 1 },
    { id: 'P4', label: 'Working partnership', order: 2 },
    { id: 'P5', label: 'The gate', order: 3 },
    { id: 'P7', label: 'Failed return', order: 4 },
    { id: 'P8', label: 'The turn', order: 5 },
  ];

  it('fails closed on before(p) when t0 < p and enforces after(p) > p', () => {
    expect(evalTemporal({ kind: 'before', phase_id: 'P7' }, 'P4', phases)).toBe('ambiguous');
    expect(evalTemporal({ kind: 'before', phase_id: 'P7' }, 'P7', phases)).toBe('prior');
    expect(evalTemporal({ kind: 'after', phase_id: 'P7' }, 'P4', phases)).toBe('future');
    expect(evalTemporal({ kind: 'after', phase_id: 'P7' }, 'P7', phases)).toBe('future');
    expect(evalTemporal({ kind: 'after', phase_id: 'P7' }, 'P8', phases)).toBe('active');
    expect(evalTemporal({ kind: 'from', phase_id: 'P3' }, 'P4', phases)).toBe('active');
    expect(evalTemporal({ kind: 'range', start_phase_id: 'P3', end_phase_id: 'P4' }, 'P4', phases)).toBe('active');
    expect(evalTemporal({ kind: 'range', start_phase_id: 'P3', end_phase_id: 'P4' }, 'P5', phases)).toBe('prior');
  });

  it('handles branching DAG timelines and isolates unreachable branches', () => {
    const dag: PhaseNode[] = [
      { id: 'root', label: 'Start', parents: [] },
      { id: 'a1', label: 'Route A', parents: ['root'] },
      { id: 'b1', label: 'Route B', parents: ['root'] },
      { id: 'b2', label: 'Route B climax', parents: ['b1'] },
    ];
    expect(evalTemporal({ kind: 'point', phase_id: 'root' }, 'b1', dag)).toBe('prior');
    expect(evalTemporal({ kind: 'point', phase_id: 'a1' }, 'b1', dag)).toBe('excluded');
    expect(evalTemporal({ kind: 'point', phase_id: 'b2' }, 'b1', dag)).toBe('future');
  });

  it('tags beliefs/secrets by T0 phase and locks entities introduced after T0', () => {
    const ledger: SourceLedger = {
      version: 1,
      archive_sha256: 'abc',
      phases,
      entities: [
        { slug: 'kethra', name: 'Kethra', aliases: [], role: 'actor', prose_match: 'name_and_aliases', introduced: { kind: 'point', phase_id: 'P3' } },
        { slug: 'teleporter_relic', name: 'Teleporter Relic', aliases: [], role: 'item', prose_match: 'name_and_aliases', introduced: { kind: 'after', phase_id: 'P7' } },
      ],
      permanent_facts: [],
      timed_facts: [
        { id: 'c_1', entity: 'teleporter_relic', text: 'Limited range weapon.', temporal: { kind: 'after', phase_id: 'P7' }, tier: 'spine', sources: ['003'] },
      ],
      beliefs: [
        { id: 'c_2', entity: 'kethra', holder: 'kethra', text: 'Assumes Elias is a sadist.', temporal: { kind: 'point', phase_id: 'P3' }, sources: ['006'] },
        { id: 'c_3', entity: 'kethra', holder: 'kethra', text: 'Feels deep affection for Elias.', temporal: { kind: 'point', phase_id: 'P7' }, sources: ['007'] },
      ],
      secrets: [],
      author_rules: [],
      open_questions: [],
      brainstorm_sections: [],
      revisions_applied: [],
    };
    const t0: T0Spec = { phase_id: 'P4', premise: 'Test', premise_overrides: [], selected_by: 'user' };
    const { entities, lockedEntities } = deriveAtT0(ledger, t0);
    expect(lockedEntities).toEqual(['teleporter_relic']);
    const kethra = entities.find((e) => e.entity.slug === 'kethra')!;
    expect(kethra.beliefs[0]!.status).toBe('prior');
    expect(kethra.beliefs[1]!.status).toBe('future');
  });
});

describe('buildSourceLedger + materializeLedgerToRepo', () => {
  it('reads full sections, preserves brainstorm_only verbatim, applies ID revisions, and sets prose_match', async () => {
    const dir = makeRepo();
    const runner: LedgerRunner = {
      promptsDir: path.join(process.cwd(), 'apps/harness/prompts'),
      stateDir: path.join(dir, '.state'),
      slotCtx: async () => 12_288,
      concurrency: async () => 2,
      complete: async (_sys, user, opts) => {
        if (opts.phase.startsWith('source_classify_')) {
          if (user.includes('013_open.md')) {
            return { content: JSON.stringify({ section_kind: 'brainstorm_only', phases_seen: [], entities_seen: [] }) };
          }
          if (user.includes('016_rev.md')) {
            return { content: JSON.stringify({ section_kind: 'revision', phases_seen: [], entities_seen: [] }) };
          }
          return {
            content: JSON.stringify({
              section_kind: 'canon',
              phases_seen: [{ id: 'P1', label: 'Arrival' }, { id: 'P4', label: 'Working partnership' }, { id: 'P7', label: 'Failed return' }],
              entities_seen: [{ slug: 'world', name: 'World', aliases: [], role: 'setting', prose_match: 'wikilink_only' }],
            }),
          };
        }
        if (opts.phase === 'source_reconcile_registry') {
          return {
            content: JSON.stringify({
              phases: [
                { id: 'P1', label: 'Arrival', order: 0 },
                { id: 'P4', label: 'Working partnership', order: 1 },
                { id: 'P7', label: 'Failed return', order: 2 },
              ],
              phase_aliases: [],
              entities: [
                { slug: 'world', name: 'World', aliases: [], role: 'setting', prose_match: 'wikilink_only' },
                { slug: 'teleporter_relic', name: 'Teleporter Relic', aliases: [], role: 'item', prose_match: 'name_and_aliases' },
                { slug: 'empty_concept', name: 'Empty Concept', aliases: [], role: 'concept', prose_match: 'name_and_aliases' },
              ],
              slug_aliases: [],
            }),
          };
        }
        if (opts.phase === 'source_apply_revisions') {
          return {
            content: JSON.stringify({
              revisions_applied: [
                {
                  revision_text: 'Change can never return to within a lifetime',
                  supersedes_ids: ['c_002'],
                  replacements: [
                    { entity: 'world', text: 'No way home exists within a human lifetime.', tier: 'spine', temporal: { kind: 'permanent', phase: null, end_phase: null } },
                  ],
                },
              ],
            }),
          };
        }
        if (opts.phase === 'source_entity_introductions') {
          return {
            content: JSON.stringify({
              introductions: [
                { slug: 'world', introduced: { kind: 'permanent', phase: null, end_phase: null } },
                { slug: 'teleporter_relic', introduced: { kind: 'after', phase: 'P7', end_phase: null } },
              ],
            }),
          };
        }
        if (opts.phase.startsWith('source_dedupe_')) {
          return { content: JSON.stringify({ drop_ids: [] }) };
        }
        if (user.includes('016_rev.md')) {
          return {
            content: JSON.stringify({
              permanent_facts: [],
              timed_facts: [],
              beliefs: [],
              secrets: [],
              author_rules: [],
              open_questions: [],
              revisions: [{ text: 'Replace can never return with within a human lifetime.', target_hint: 'world' }],
            }),
          };
        }
        return {
          content: JSON.stringify({
            permanent_facts: [
              { entity: 'world', text: 'Enforcement happens only if someone pays for it.', tier: 'spine' },
              { entity: 'world', text: 'Elias can never return home.', tier: 'spine' },
            ],
            timed_facts: [
              { entity: 'teleporter_relic', text: 'Obtained after P7.', temporal: { kind: 'after', phase: 'P7', end_phase: null }, tier: 'spine' },
            ],
            beliefs: [],
            secrets: [
              { entity: 'world', known_by: ['elias'], hidden_from: ['elias'], text: 'A deliberately contradictory test secret.', temporal: { kind: 'permanent', phase: null, end_phase: null } },
            ],
            author_rules: ['Elias wins by prep, never raw power.'],
            open_questions: [],
            revisions: [],
          }),
        };
      },
    };

    const sections = [
      { path: 'archives/010_world.md', text: 'Enforcement requires pay. Elias can never return home.' },
      { path: 'archives/013_open.md', text: '## Open questions\n- Should Elias redeem himself?' },
      { path: 'archives/016_rev.md', text: 'Revision: change can never return to within a lifetime.' },
    ];
    const ledger = await buildSourceLedger(runner, sections);
    expect(ledger.brainstorm_sections).toEqual(['archives/013_open.md']);
    expect(ledger.permanent_facts.some((f) => f.text.includes('can never return'))).toBe(false);
    expect(ledger.permanent_facts.some((f) => f.text.includes('within a human lifetime'))).toBe(true);

    const t0: T0Spec = { phase_id: 'P4', premise: 'Open at working partnership', premise_overrides: [], selected_by: 'user' };
    const { lockedEntities, warnings } = materializeLedgerToRepo(dir, ledger, sections, t0, {
      phase_id: 'P4',
      branch: null,
      premise_overrides: [],
      core_premise: 'Stranded modern man survives via prep.',
      primary_conflicts: ['Elias vs World'],
      established_prior_state: 'Learned magic and bought Kethra.',
      active_right_now: 'Working partnership at P4.',
      deferred_future: 'Gate and beyond.',
      immutable_boundaries: [],
      style_directives: [],
    });

    expect(lockedEntities).toEqual(['teleporter_relic']);
    const worldMd = fs.readFileSync(path.join(dir, 'entities/world.md'), 'utf8');
    expect(worldMd).toContain('prose_match: wikilink_only');
    expect(worldMd).toContain('within a human lifetime');
    expect(fs.readFileSync(path.join(dir, 'brainstorm.md'), 'utf8')).toContain('Should Elias redeem himself?');
    expect(fs.readFileSync(path.join(dir, 'desk_stage.md'), 'utf8')).not.toContain('teleporter_relic');
    expect(warnings).toEqual([
      'Secret knowledge conflict on world (c_004): elias listed in both known_by and hidden_from.',
    ]);
    expect(worldMd).toContain('[knowledge conflict: elias]');
    expect(fs.existsSync(path.join(dir, 'entities', 'empty_concept.md'))).toBe(false);
    const authorIntent = fs.readFileSync(path.join(dir, 'author_intent.md'), 'utf8');
    expect(authorIntent).toContain('**Author Rules (Verbatim)**');
    expect(authorIntent).toContain('* Elias wins by prep, never raw power.');
  });
});
