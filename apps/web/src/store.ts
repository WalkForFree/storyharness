import { create } from 'zustand';
import { NARRATIVE_PROFILE_PRESETS, type ModelProfile, type NarrativeProfile } from '@story-harness/shared';
import { api } from './api/client';
import { EMPTY_DRAFT, type LiveDraft } from './api/liveStream';
import type { IngestionResumeOptions, ModelProfileEntry, NarrativePresetItem, StoryRef, StoryState, StorySummary } from './api/client';

export interface GenesisModalState { open: boolean; mode: 'create' | 'resume'; resumeTarget?: StorySummary; recoveryOptions?: IngestionResumeOptions }

interface WorkspaceStore {
  stories: StoryRef[]; activeId: string | null; state: StoryState | null; selectedUnit: string | null;
  storySummaries: StorySummary[]; genesisModalState: GenesisModalState;
  profiles: ModelProfileEntry[]; activeProfileFile: string | null; modelProfileModalOpen: boolean; profilesLoading: boolean; profilesError: string | null; profileNotice: string | null;
  narrativePresets: NarrativePresetItem[];
  liveDraft: LiveDraft;
  setLiveDraft: (draft: LiveDraft) => void;
  setStories: (stories: StoryRef[]) => void; openStory: (id: string, state: StoryState) => void;
  setStorySummaries: (summaries: StorySummary[]) => void; openResumeModal: (summary: StorySummary) => void; setGenesisRecoveryOptions: (options?: IngestionResumeOptions) => void; closeGenesisModal: () => void; discardStory: (id: string) => Promise<void>;
  updateState: (state: StoryState) => void; selectUnit: (id: string | null) => void; closeStory: () => void;
  updateNarrativeProfile: (patch: Partial<NarrativeProfile>) => Promise<void>;
  loadNarrativePresets: () => Promise<void>;
  saveNarrativePreset: (input: { id?: string; label: string; description?: string; profile: NarrativeProfile }) => Promise<NarrativePresetItem>;
  deleteNarrativePreset: (id: string) => Promise<void>;
  openModelProfileModal: () => void; closeModelProfileModal: () => void; loadProfiles: () => Promise<void>;
  saveModelProfile: (file: string, input: { profile?: ModelProfile; rawYaml?: string }) => Promise<void>; selectActiveProfile: (file: string) => Promise<void>;
}
export const useWorkspace = create<WorkspaceStore>((set) => ({
  stories: [], storySummaries: [], genesisModalState: { open: false, mode: 'create' }, activeId: null, state: null, selectedUnit: null,
  profiles: [], activeProfileFile: null, modelProfileModalOpen: false, profilesLoading: false, profilesError: null, profileNotice: null,
  narrativePresets: NARRATIVE_PROFILE_PRESETS.map((p) => ({ ...p, builtIn: true })),
  liveDraft: EMPTY_DRAFT,
  setLiveDraft: (liveDraft) => set({ liveDraft }),
  setStories: (stories) => set({ stories }),
  setStorySummaries: (storySummaries) => set({ storySummaries }),
  openResumeModal: (resumeTarget) => set({ genesisModalState: { open: true, mode: 'resume', resumeTarget } }),
  setGenesisRecoveryOptions: (recoveryOptions) => set((current) => ({ genesisModalState: { ...current.genesisModalState, recoveryOptions } })),
  closeGenesisModal: () => set({ genesisModalState: { open: false, mode: 'create' } }),
  discardStory: async (id) => { await api.deleteStory(id); const result = await api.stories(); set({ stories: result.stories, storySummaries: result.summaries ?? [] }); },
  openStory: (id, state) => set({ activeId: id, state, liveDraft: EMPTY_DRAFT, selectedUnit: state.units?.at(-1)?.id ?? state.units?.at(-1)?.unitId ?? state.units?.at(-1)?.unit_id ?? null }),
  updateState: (state) => set({ state }), selectUnit: (selectedUnit) => set({ selectedUnit }), closeStory: () => set({ activeId: null, state: null, selectedUnit: null, liveDraft: EMPTY_DRAFT }),
  updateNarrativeProfile: async (patch) => {
    const activeId = useWorkspace.getState().activeId;
    if (!activeId) throw new Error('No active story selected.');
    const result = await api.patchProfile(activeId, patch);
    set((current) => current.activeId === activeId && current.state
      ? { state: { ...current.state, narrative_profile: result.narrative_profile } }
      : {});
  },
  loadNarrativePresets: async () => {
    const result = await api.listNarrativePresets();
    set({ narrativePresets: result.presets });
  },
  saveNarrativePreset: async (input) => {
    const result = await api.saveNarrativePreset(input);
    set({ narrativePresets: result.presets });
    return result.preset;
  },
  deleteNarrativePreset: async (id) => {
    const result = await api.deleteNarrativePreset(id);
    set({ narrativePresets: result.presets });
  },
  openModelProfileModal: () => { set({ modelProfileModalOpen: true, profilesError: null }); void useWorkspace.getState().loadProfiles(); },
  closeModelProfileModal: () => set({ modelProfileModalOpen: false }),
  loadProfiles: async () => { set({ profilesLoading: true, profilesError: null }); try { const result = await api.listProfiles(); set({ profiles: result.profiles, activeProfileFile: result.active }); } catch (error) { set({ profilesError: error instanceof Error ? error.message : String(error) }); } finally { set({ profilesLoading: false }); } },
  saveModelProfile: async (file, input) => { try { const result = await api.saveProfile(file, input); set((current) => ({ profiles: current.profiles.map((entry) => entry.file === file ? { ...entry, ...result, name: result.profile.name, execution_mode: result.profile.execution_mode, tools: result.profile.tools } : entry), ...(result.isActive ? { activeProfileFile: file } : {}), profileNotice: result.requiresReload ? 'Structural changes apply to new stories or after restarting the harness.' : null, profilesError: null })); } catch (error) { const message = error instanceof Error ? error.message : String(error); set({ profilesError: message }); throw error; } },
  selectActiveProfile: async (file) => { try { const result = await api.setActiveProfile(file); set({ activeProfileFile: result.active, profileNotice: result.notice ?? null, profilesError: null }); await useWorkspace.getState().loadProfiles(); } catch (error) { const message = error instanceof Error ? error.message : String(error); set({ profilesError: message }); throw error; } },
}));
