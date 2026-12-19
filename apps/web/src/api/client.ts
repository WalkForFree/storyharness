import type { DebtEntry, NarrativeProfile } from '@story-harness/shared';

export interface StoryRef { id: string }
export interface StoryUnit { id?: string; unitId?: string; unit_id?: string; path?: string; meaning?: string; text?: string; body?: string }
export interface StoryState {
  narrative_profile?: Partial<NarrativeProfile>;
  units?: StoryUnit[];
  staged?: StoryUnit[];
  latestEvents?: unknown;
  debts?: DebtEntry[];
  timeline?: string;
  entities?: string[];
  entitiesIndex?: string;
  reader_taste?: string;
  deskShowrunner?: string;
  deskStage?: string;
  macroCompass?: string;
  deskStats?: { showrunnerTokens: number; showrunnerMax: number; stageTokens: number; stageMax: number };
}
async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });
  const value = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(value.error || `Request failed (${response.status})`);
  return value;
}
export const api = {
  stories: () => json<{ stories: StoryRef[] }>('/stories'),
  state: (id: string) => json<StoryState>(`/stories/${encodeURIComponent(id)}/state`),
  unit: async (id: string, unitId: string) => {
    const response = await fetch(`/api/stories/${encodeURIComponent(id)}/units/${encodeURIComponent(unitId)}`);
    if (!response.ok) throw new Error(`Unable to load ${unitId}`);
    return response.text();
  },
  create: (body: unknown) => json<{ id: string; repoDir: string }>('/stories', { method: 'POST', body: JSON.stringify(body) }),
  profile: (id: string, profile: Partial<NarrativeProfile>) => json(`/stories/${encodeURIComponent(id)}/profile`, { method: 'PATCH', body: JSON.stringify(profile) }),
  brainstorm: (id: string, message: string) => json<{ reply: string }>(`/stories/${encodeURIComponent(id)}/brainstorm`, { method: 'POST', body: JSON.stringify({ message }) }),
  pivot: (id: string, targetUnitTag: string, pivotInstruction: string) => json(`/stories/${encodeURIComponent(id)}/steering/pivot`, { method: 'POST', body: JSON.stringify({ targetUnitTag, pivotInstruction }) }),
  defer: (id: string, body: { debtId?: string; summary: string; earliestUnit: number; rule?: string }) => json(`/stories/${encodeURIComponent(id)}/steering/defer`, { method: 'POST', body: JSON.stringify(body) }),
  pinDebt: (id: string, debtId: string) => json(`/stories/${encodeURIComponent(id)}/debts/${encodeURIComponent(debtId)}/pin`, { method: 'POST' }),
  taste: (id: string, instruction: string) => json(`/stories/${encodeURIComponent(id)}/steering/taste`, { method: 'POST', body: JSON.stringify({ instruction }) }),
  entity: async (id: string, slug: string) => {
    const response = await fetch(`/api/stories/${encodeURIComponent(id)}/entities/${encodeURIComponent(slug)}`);
    if (!response.ok) throw new Error(`Unable to load entity ${slug}`);
    return response.text();
  },
};
export function unitId(unit: StoryUnit): string { return unit.id ?? unit.unitId ?? unit.unit_id ?? unit.path?.split(/[\\/]/).pop()?.replace(/\.md$/, '') ?? 'unit'; }
