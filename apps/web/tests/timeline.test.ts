import { expect, it } from 'bun:test';
import { parseTimeline } from '../src/components/control/timeline';

it('parses strand groups, liminal units, labels, entities, and causal meaning', () => {
  expect(parseTimeline(`# Timeline\n\n## Strand: harbor\n### Chapter One — Salt and Fog\n- [unit_01] ("Rainy night") [elena, ferry] — Elena reaches the harbor.\n## Unanchored / Liminal\n- [unit_02] [] — A dream interrupts the crossing.`)).toEqual([
    { id: 'unit_01', strand: 'harbor', timeLabel: 'Rainy night', entities: ['elena', 'ferry'], meaning: 'Elena reaches the harbor.' },
    { id: 'unit_02', strand: 'Unanchored / Liminal', timeLabel: '', entities: [], meaning: 'A dream interrupts the crossing.' },
  ]);
});
