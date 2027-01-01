import { describe, expect, it, test } from 'bun:test';
import {
  ChapterCardSchema,
  CompactClaimsPayloadSchema,
  DailiesNoteSchema,
  DebtEntrySchema,
  EntityFrontmatterSchema,
  expandCompactClaim,
  NARRATIVE_PROFILE_PRESETS,
  NarrativeProfileSchema,
  SlimAuditResultSchema,
  StoryEventSchema,
  StoryResultSchema,
  TriageResultSchema,
  TurnOutcomeSignalsSchema,
  TurnRequestSchema,
  UnitFrontmatterSchema,
} from '../src/index.ts';

describe('shared schemas', () => {
  test('NarrativeProfileSchema validates valid profile', () => {
    const parsed = NarrativeProfileSchema.parse({
      delivery_scope: 'scene',
      agency_lock: true,
      strict_engine_authority: false,
      preferred_cycle: 'A',
      style_notes: 'Noir rain-soaked pacing',
    });
    expect(parsed.preferred_cycle).toBe('A');
    expect(() =>
      NarrativeProfileSchema.parse({
        delivery_scope: 'scene',
        agency_lock: true,
        strict_engine_authority: false,
        preferred_cycle: 'C',
      })
    ).toThrow();
  });

  test('EntityFrontmatterSchema supports freeform kind, defaults status, and allows merged_into stubs', () => {
    const normal = EntityFrontmatterSchema.parse({
      kind: 'starship',
      aliases: ['Nostromo'],
    });
    expect(normal.status).toBe('active');
    expect(normal.kind).toBe('starship');

    const stub = EntityFrontmatterSchema.parse({
      merged_into: '[[elena]]',
    });
    expect(stub.merged_into).toBe('[[elena]]');

    expect(() => EntityFrontmatterSchema.parse({})).toThrow();
  });

  test('UnitFrontmatterSchema defaults strand, validates relations, and allows passthrough custom keys', () => {
    const valid = UnitFrontmatterSchema.parse({
      relation: 'after unit_01, before unit_03',
      time_label: 'Midnight',
      meaning: 'Elena hands over the forged seal.',
      pov: 'elena',
      motif: 'rain',
    });
    expect(valid.strand).toBe('main');
    expect(valid.pov).toBe('elena');
    expect(valid.motif).toBe('rain');

    expect(() =>
      UnitFrontmatterSchema.parse({
        meaning: 'Bad relation',
        relation: 'during unit_01',
      })
    ).toThrow();
  });

  test('DebtEntrySchema, StoryEventSchema, TurnOutcomeSignalsSchema, TurnRequestSchema, StoryResultSchema', () => {
    const debt = DebtEntrySchema.parse({
      debt_id: 'div_014',
      type: 'UNEXPLAINED_DEBT',
      summary: 'Elena wired money to brother Leo despite claiming to be an only child.',
      entities: ['elena', 'leo'],
      status: 'OPEN',
      created_unit: 2,
      earliest_unit: 5,
    });
    expect(debt.status).toBe('OPEN');

    const event = StoryEventSchema.parse({
      type: 'trust_shift',
      actor: 'elena',
      target: 'marcus',
      direction: 'down',
      intensity: 'high',
      details: { reason: 'caught lying' },
    });
    const signals = TurnOutcomeSignalsSchema.parse({
      plot_significance: 'major',
      events: [event],
    });
    expect(signals.events).toHaveLength(1);

    const req = TurnRequestSchema.parse({
      external_input: 'Inspect the forged seal under the streetlamp.',
      world_constraints: ['Rain limits visibility to 10 meters.'],
      cycle: 'B',
    });
    expect(req.cycle).toBe('B');

    const res = StoryResultSchema.parse({
      unit_id: 'unit_01',
      text: 'The wax catches the amber glare.',
      turn_events: signals,
      cycle: 'B',
      committed: true,
    });
    expect(res.staged).toBe(false);
    expect(res.warnings).toEqual([]);
  });

  test('NarrativeProfileSchema validates beat_queue_max bounds, chapter_markers optionality, and presets', () => {
    const legacy = NarrativeProfileSchema.parse({
      delivery_scope: 'scene',
      agency_lock: false,
      strict_engine_authority: false,
      preferred_cycle: 'A',
    });
    expect(legacy.beat_queue_max).toBeUndefined();
    expect(legacy.chapter_markers).toBeUndefined();

    const configured = NarrativeProfileSchema.parse({
      delivery_scope: 'Long-form narrative',
      agency_lock: false,
      strict_engine_authority: false,
      preferred_cycle: 'A',
      beat_queue_max: 6,
      chapter_markers: true,
    });
    expect(configured.beat_queue_max).toBe(6);
    expect(configured.chapter_markers).toBe(true);

    for (const bad of [0, 13, 2.5, -1]) {
      expect(() =>
        NarrativeProfileSchema.parse({
          delivery_scope: 'scene',
          agency_lock: false,
          strict_engine_authority: false,
          preferred_cycle: 'A',
          beat_queue_max: bad,
        })
      ).toThrow();
    }

    expect(NARRATIVE_PROFILE_PRESETS.map((p) => p.id)).toEqual([
      'long_form_novel',
      'episodic_serial',
      'interactive_choice',
      'engine_ttrpg',
    ]);
    for (const preset of NARRATIVE_PROFILE_PRESETS) {
      expect(() => NarrativeProfileSchema.parse(preset.profile)).not.toThrow();
    }
  });

  test('UnitFrontmatterSchema supports optional trimmed chapter_title', () => {
    const withoutChapter = UnitFrontmatterSchema.parse({ meaning: 'Continuing scene.' });
    expect(withoutChapter.chapter_title).toBeUndefined();

    const withChapter = UnitFrontmatterSchema.parse({
      meaning: 'Opening of Act Two.',
      chapter_title: '  The Salt Harbor  ',
    });
    expect(withChapter.chapter_title).toBe('The Salt Harbor');

    expect(() =>
      UnitFrontmatterSchema.parse({ meaning: 'Bad chapter', chapter_title: '   ' })
    ).toThrow();
  });
});

describe('Phase B contracts', () => {
  it('expands compact Stage 1 claims into structured claims with sources', () => {
    const parsed = CompactClaimsPayloadSchema.parse({
      c: [
        {
          e: 'teleport_relic',
          t: 'Obtained very late in the story.',
          tier: 'A',
          ep: 'fact',
          ps: 'deferred',
          pr: 'p7',
          pn: 'after P7',
        },
      ],
    });
    const expanded = expandCompactClaim(parsed.c[0]!, ['archives/story_bible/sections/003_timeline.md']);
    expect(expanded.entity).toBe('teleport_relic');
    expect(expanded.phase_status).toBe('deferred');
    expect(expanded.holder).toBeNull();
    expect(expanded.sources).toEqual(['archives/story_bible/sections/003_timeline.md']);
  });

  it('validates triage, chapter card, slim audit, and dailies schemas', () => {
    expect(
      TriageResultSchema.parse({
        sections: [{ path: 'archives/01.md', role: 'brainstorm', bundle: 'none' }],
        phase_catalog: [{ id: 'act2', label: 'Act II', markers: ['Act II'] }],
        entity_catalog: [{ slug: 'elias', name: 'Elias', role: 'cast', kind: 'character', available_at_t0: true }],
      }).entity_catalog[0]?.available_at_t0
    ).toBe(true);

    expect(
      ChapterCardSchema.parse({
        chapter_goal: 'Force Kethra to pay a real local price for Elias’s refusal.',
        active_tension: 'elias_kethra_relationship',
        exit_condition: 'A local obligation or debt exists.',
        horizon: {
          temperature: 'confident_on_borrowed_time',
          pacing_weight: 'tighten',
          play_as: 'Elias calm and unyielding; Kethra watchful.',
          tension_underneath: 'Politeness is not armor here.',
          leave_unresolved: 'Whether restraint is principle or habit.',
        },
        upcoming_beats: [{ beat_id: 'beat_001', scene_job: 'Secure clearance at a real cost.' }],
      }).chapter_unlocks
    ).toEqual([]);

    expect(
      SlimAuditResultSchema.parse({
        verdict: 'CLEAN',
        delta_summary: 'Kethra paid a bribe to clear Elias.',
        hooks_spotted: ['Clerk Doran kept the unsigned manifest.'],
      }).continuity_diverged
    ).toBe(false);

    expect(
      DailiesNoteSchema.parse({
        unit_id: 'unit_01',
        delta: 'Kethra paid a bribe.',
        alive_on_set: ['Clerk Doran kept the manifest.'],
      }).pushback
    ).toBeNull();
  });
});
