import { expect, it } from 'bun:test';
import { useWorkspace } from '../src/store';

it('keeps story selection and loaded state synchronized in the workspace store', () => {
  const store = useWorkspace.getState();
  store.setStories([{ id: 'harbor' }]);
  store.openStory('harbor', { units: [{ unitId: 'unit_01' }] });
  expect(useWorkspace.getState()).toMatchObject({ activeId: 'harbor', selectedUnit: 'unit_01', stories: [{ id: 'harbor' }] });
  store.selectUnit('unit_02');
  store.updateState({ staged: [{ unitId: 'unit_02' }] });
  expect(useWorkspace.getState()).toMatchObject({ selectedUnit: 'unit_02', state: { staged: [{ unitId: 'unit_02' }] } });
  store.closeStory();
  expect(useWorkspace.getState()).toMatchObject({ activeId: null, selectedUnit: null, state: null });
});
