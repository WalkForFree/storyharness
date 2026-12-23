import { expect, it } from 'bun:test';
import { useWorkspace } from '../src/store';

it('opens an incomplete story in resume mode without selecting it as a workspace', () => {
  const summary = { id: 'draft', status: 'incomplete' as const, unitCount: 0, checkpoints: { repo: true, archives: false, entities: false, authorIntent: false, unit00: false } };
  useWorkspace.getState().openResumeModal(summary);
  expect(useWorkspace.getState().genesisModalState).toEqual({ open: true, mode: 'resume', resumeTarget: summary });
  expect(useWorkspace.getState().activeId).toBeNull();
  useWorkspace.getState().closeGenesisModal();
});

it('loads and switches model profiles without clearing the active story', async () => {
  const originalFetch = globalThis.fetch;
  let call = 0;
  globalThis.fetch = (async () => {
    call++;
    if (call === 1) return Response.json({ active: 'split.yaml', profiles: [{ file: 'split.yaml', rawYaml: '', profile: { name: 'split' } }] });
    if (call === 2) return Response.json({ active: 'freehand.yaml', profile: { name: 'freehand' }, loadedStoriesCount: 1, notice: 'Loaded story unchanged.' });
    return Response.json({ active: 'freehand.yaml', profiles: [{ file: 'freehand.yaml', rawYaml: '', profile: { name: 'freehand' } }] });
  }) as typeof fetch;
  try {
    useWorkspace.getState().openStory('keep-me', { units: [{ unitId: 'unit_01' }] });
    await useWorkspace.getState().loadProfiles();
    await useWorkspace.getState().selectActiveProfile('freehand.yaml');
    expect(useWorkspace.getState()).toMatchObject({ activeId: 'keep-me', activeProfileFile: 'freehand.yaml', profileNotice: 'Loaded story unchanged.' });
  } finally { globalThis.fetch = originalFetch; useWorkspace.getState().closeStory(); }
});

it('discards a draft then refreshes story records and summaries', async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return urls.length === 1 ? Response.json({ ok: true, id: 'draft' }) : Response.json({ stories: ['ready'], summaries: [] });
  }) as typeof fetch;
  try {
    await useWorkspace.getState().discardStory('draft');
    expect(urls).toEqual(['/api/stories/draft', '/api/stories']);
    expect(useWorkspace.getState().stories).toEqual([{ id: 'ready' }]);
  } finally { globalThis.fetch = originalFetch; }
});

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

it('updates the active narrative profile from the API response', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ narrative_profile: { delivery_scope: 'chapter', agency_lock: true, strict_engine_authority: false, preferred_cycle: 'B', style_notes: 'Quiet noir' } })) as typeof fetch;
  try {
    useWorkspace.getState().openStory('profile-story', { narrative_profile: { delivery_scope: 'scene', preferred_cycle: 'A' } });
    await useWorkspace.getState().updateNarrativeProfile({ delivery_scope: 'chapter', preferred_cycle: 'B' });
    expect(useWorkspace.getState().state?.narrative_profile).toEqual({ delivery_scope: 'chapter', agency_lock: true, strict_engine_authority: false, preferred_cycle: 'B', style_notes: 'Quiet noir' });
  } finally {
    globalThis.fetch = originalFetch;
    useWorkspace.getState().closeStory();
  }
});
