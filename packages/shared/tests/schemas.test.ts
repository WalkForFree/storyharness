import { describe, expect, test } from 'bun:test';
import {
  DebtEntrySchema,
  EntityFrontmatterSchema,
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

  test('UnitFrontmatterSchema defaults strand, validates relations, and forbids manual tags/entities', () => {
    const valid = UnitFrontmatterSchema.parse({
      relation: 'after unit_01, before unit_03',
      time_label: 'Midnight',
      meaning: 'Elena hands over the forged seal.',
    });
    expect(valid.strand).toBe('main');

    expect(() =>
      UnitFrontmatterSchema.parse({
        meaning: 'Bad relation',
        relation: 'during unit_01',
      })
    ).toThrow();

    expect(() =>
      UnitFrontmatterSchema.parse({
        meaning: 'Manual tags forbidden',
        tags: ['noir'],
      })
    ).toThrow();

    expect(() =>
      UnitFrontmatterSchema.parse({
        meaning: 'Manual entities forbidden',
        entities: ['elena'],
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
});
