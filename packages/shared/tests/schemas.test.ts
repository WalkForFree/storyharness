import { describe, expect, test } from 'bun:test';
import {
  DebtEntrySchema,
  EntityFrontmatterSchema,
  NARRATIVE_PROFILE_PRESETS,
  NarrativeProfileSchema,
  StoryEventSchema,
  StoryResultSchema,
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
