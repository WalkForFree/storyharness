import { expect, it } from 'bun:test';
import { appendProgress } from '../src/ui/ignitionLog';

it('keeps one counting line per stage and hides the routing step counter', () => {
  const stage = (label: string, done: number, total: number) => ({ type: 'stage', label, done, total });
  const lines = [
    stage('Routing sections', 0, 3),
    { type: 'step_start', step: 1, maxSteps: 3, stage: 'route' },
    stage('Routing sections', 3, 3),
    stage('Projecting the opening (T0)', 0, 1),
    stage('Projecting the opening (T0)', 1, 1),
    { type: 'step_start', step: 1, maxSteps: 25 },
  ].reduce<string[]>(appendProgress, []);
  expect(lines).toEqual(['Routing sections · 3/3', 'Projecting the opening (T0) · done', 'Slot 2 step 1/25']);
});
