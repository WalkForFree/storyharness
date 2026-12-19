import { create } from 'zustand';
import type { StoryRef, StoryState } from './api/client';

interface WorkspaceStore {
  stories: StoryRef[]; activeId: string | null; state: StoryState | null; selectedUnit: string | null;
  setStories: (stories: StoryRef[]) => void; openStory: (id: string, state: StoryState) => void;
  updateState: (state: StoryState) => void; selectUnit: (id: string | null) => void; closeStory: () => void;
}
export const useWorkspace = create<WorkspaceStore>((set) => ({
  stories: [], activeId: null, state: null, selectedUnit: null,
  setStories: (stories) => set({ stories }),
  openStory: (id, state) => set({ activeId: id, state, selectedUnit: state.units?.at(-1)?.id ?? state.units?.at(-1)?.unitId ?? state.units?.at(-1)?.unit_id ?? null }),
  updateState: (state) => set({ state }), selectUnit: (selectedUnit) => set({ selectedUnit }), closeStory: () => set({ activeId: null, state: null, selectedUnit: null }),
}));
