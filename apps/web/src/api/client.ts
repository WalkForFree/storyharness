import { NARRATIVE_PROFILE_PRESETS, type DebtEntry, type ModelProfile, type NarrativeProfile, type NarrativeProfilePreset, type StoryRecoveryState, type StorySummary } from '@story-harness/shared';

export type NarrativePresetItem = NarrativeProfilePreset & { builtIn: boolean };
export interface StoryRef { id: string }
export type { StorySummary };
export interface IngestionResumeOptions { ingestAction?: 'continue' | 'skip'; extraSteps?: number }
export interface StoryCreateInput extends IngestionResumeOptions { [key: string]: unknown }
export interface ModelProfileEntry { file: string; name?: string; execution_mode?: ModelProfile['execution_mode']; tools?: ModelProfile['tools']; profile?: ModelProfile; rawYaml: string; error?: string }
export const listProfiles = () => json<{ active: string; profiles: ModelProfileEntry[] }>('/profiles');
export const listNarrativePresets = async (): Promise<{ presets: NarrativePresetItem[] }> => {
  try {
    return await json<{ presets: NarrativePresetItem[] }>('/narrative-presets');
  } catch {
    return { presets: NARRATIVE_PROFILE_PRESETS.map((p) => ({ ...p, builtIn: true })) };
  }
};
export const saveNarrativePreset = (input: { id?: string; label: string; description?: string; profile: NarrativeProfile }) =>
  json<{ preset: NarrativePresetItem; presets: NarrativePresetItem[] }>('/narrative-presets', { method: 'POST', body: JSON.stringify(input) });
export const deleteNarrativePreset = (id: string) =>
  json<{ ok: true; id: string; presets: NarrativePresetItem[] }>(`/narrative-presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const saveProfile = (file: string, input: { profile?: ModelProfile; rawYaml?: string }) => json<{ file: string; profile: ModelProfile; rawYaml: string; isActive: boolean; requiresReload: boolean }>(`/profiles/${encodeURIComponent(file)}`, { method: 'PUT', body: JSON.stringify(input) });
export const setActiveProfile = (file: string) => json<{ active: string; profile: ModelProfile; loadedStoriesCount: number; notice?: string }>('/profiles/active', { method: 'POST', body: JSON.stringify({ file }) });
export interface StoriesResponse { stories: string[]; summaries?: StorySummary[] }
export interface StoryUnit { id?: string; unitId?: string; unit_id?: string; path?: string; meaning?: string; text?: string; body?: string }
export interface StoryState {
  narrative_profile?: Partial<NarrativeProfile>;
  execution_mode?: 'split_slots' | 'freehand_single';
  model_profile_name?: string;
  recovery?: StoryRecoveryState;
  units?: StoryUnit[];
  staged?: StoryUnit[];
  unitMeta?: Record<string, { chapter_title?: string }>;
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
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly phase?: string;
  readonly details?: unknown;
  readonly recoverable?: boolean;
  readonly reason?: 'max_steps' | 'max_duration';
  readonly stepsUsed?: number;
  readonly maxSteps?: number;
  readonly elapsedMs?: number;
  readonly maxDurationMs?: number;

  constructor(
    message: string,
    info: { status: number; code?: string; phase?: string; details?: unknown; recoverable?: boolean; reason?: 'max_steps' | 'max_duration'; stepsUsed?: number; maxSteps?: number; elapsedMs?: number; maxDurationMs?: number }
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = info.status;
    this.code = info.code;
    this.phase = info.phase;
    this.details = info.details;
    this.recoverable = info.recoverable;
    this.reason = info.reason;
    this.stepsUsed = info.stepsUsed;
    this.maxSteps = info.maxSteps;
    this.elapsedMs = info.elapsedMs;
    this.maxDurationMs = info.maxDurationMs;
  }
}

export interface StoryConflict { storyId: string; status: 'ready' | 'incomplete'; unitCount: number }
/** The 409 returned when a new story's id belongs to an existing one. */
export function storyConflict(error: unknown): StoryConflict | null {
  return error instanceof ApiError && error.status === 409 && error.code === 'STORY_EXISTS' ? error.details as StoryConflict : null;
}

export async function parseErrorResponse(response: Response, fallbackMessage?: string): Promise<ApiError> {
  const rawText = await response.text().catch(() => '');
  const trimmed = rawText.trim();
  const fallback = fallbackMessage ?? `Request failed (${response.status})`;

  if (!trimmed) {
    return new ApiError(fallback, { status: response.status });
  }

  try {
    const parsed = JSON.parse(trimmed) as {
      error?: string | { code?: string; message?: string; phase?: string; details?: unknown; recoverable?: boolean; reason?: 'max_steps' | 'max_duration'; stepsUsed?: number; maxSteps?: number; elapsedMs?: number; maxDurationMs?: number };
      message?: string;
      code?: string;
      phase?: string;
      details?: unknown;
    };
    if (parsed && typeof parsed === 'object') {
      if (parsed.error && typeof parsed.error === 'object') {
        const message = parsed.error.message || fallback;
        return new ApiError(message, {
          status: response.status,
          code: parsed.error.code,
          phase: parsed.error.phase,
          details: parsed.error.details,
          recoverable: parsed.error.recoverable,
          reason: parsed.error.reason,
          stepsUsed: parsed.error.stepsUsed,
          maxSteps: parsed.error.maxSteps,
          elapsedMs: parsed.error.elapsedMs,
          maxDurationMs: parsed.error.maxDurationMs,
        });
      }
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return new ApiError(parsed.error, {
          status: response.status,
          code: parsed.code,
          phase: parsed.phase,
          details: parsed.details,
        });
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return new ApiError(parsed.message, {
          status: response.status,
          code: parsed.code,
          phase: parsed.phase,
          details: parsed.details,
        });
      }
    }
  } catch {
    // Non-JSON error body (e.g., Vite proxy error or HTML 502 page).
  }

  return new ApiError(`${fallback}: ${trimmed}`, { status: response.status });
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });
  if (!response.ok) throw await parseErrorResponse(response);
  return (await response.json()) as T;
}
export async function listStories(): Promise<{ stories: string[]; summaries?: StorySummary[] }> {
  const result = await json<{ stories: Array<string | StoryRef>; summaries?: StorySummary[] }>('/stories');
  return { stories: result.stories.map((story) => typeof story === 'string' ? story : story.id), summaries: result.summaries };
}
export const api = {
  listProfiles, saveProfile, setActiveProfile,
  listNarrativePresets, saveNarrativePreset, deleteNarrativePreset,
  stories: async () => {
    const result = await listStories();
    return { stories: result.stories.map((id) => ({ id })), summaries: result.summaries };
  },
  state: (id: string) => json<StoryState>(`/stories/${encodeURIComponent(id)}/state`),
  unit: async (id: string, unitId: string) => {
    const response = await fetch(`/api/stories/${encodeURIComponent(id)}/units/${encodeURIComponent(unitId)}`);
    if (!response.ok) throw await parseErrorResponse(response, `Unable to load ${unitId} (${response.status})`);
    return response.text();
  },
  create: (body: StoryCreateInput) => json<{ id: string; repoDir: string }>('/stories', { method: 'POST', body: JSON.stringify(body) }),
  deleteStory: (id: string) => json<{ ok: boolean; id: string }>(`/stories/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  patchProfile: (id: string, patch: Partial<NarrativeProfile>) => json<{ narrative_profile: NarrativeProfile }>(`/stories/${encodeURIComponent(id)}/profile`, { method: 'PATCH', body: JSON.stringify(patch) }),
  profile: (id: string, profile: Partial<NarrativeProfile>) => json(`/stories/${encodeURIComponent(id)}/profile`, { method: 'PATCH', body: JSON.stringify(profile) }),
  brainstorm: (id: string, message: string) => json<{ reply: string }>(`/stories/${encodeURIComponent(id)}/brainstorm`, { method: 'POST', body: JSON.stringify({ message }) }),
  pivot: (id: string, targetUnitTag: string, pivotInstruction: string) => json(`/stories/${encodeURIComponent(id)}/steering/pivot`, { method: 'POST', body: JSON.stringify({ targetUnitTag, pivotInstruction }) }),
  defer: (id: string, body: { debtId?: string; summary: string; earliestUnit: number; rule?: string }) => json(`/stories/${encodeURIComponent(id)}/steering/defer`, { method: 'POST', body: JSON.stringify(body) }),
  pinDebt: (id: string, debtId: string) => json(`/stories/${encodeURIComponent(id)}/debts/${encodeURIComponent(debtId)}/pin`, { method: 'POST' }),
  taste: (id: string, instruction: string) => json(`/stories/${encodeURIComponent(id)}/steering/taste`, { method: 'POST', body: JSON.stringify({ instruction }) }),
  entity: async (id: string, slug: string) => {
    const response = await fetch(`/api/stories/${encodeURIComponent(id)}/entities/${encodeURIComponent(slug)}`);
    if (!response.ok) throw await parseErrorResponse(response, `Unable to load entity ${slug} (${response.status})`);
    return response.text();
  },
};
export function unitId(unit: StoryUnit): string { return unit.id ?? unit.unitId ?? unit.unit_id ?? unit.path?.split(/[\\/]/).pop()?.replace(/\.md$/, '') ?? 'unit'; }
