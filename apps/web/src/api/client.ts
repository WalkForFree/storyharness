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
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly phase?: string;
  readonly details?: unknown;

  constructor(
    message: string,
    info: { status: number; code?: string; phase?: string; details?: unknown }
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = info.status;
    this.code = info.code;
    this.phase = info.phase;
    this.details = info.details;
  }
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
      error?: string | { code?: string; message?: string; phase?: string; details?: unknown };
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
export const api = {
  stories: () => json<{ stories: StoryRef[] }>('/stories'),
  state: (id: string) => json<StoryState>(`/stories/${encodeURIComponent(id)}/state`),
  unit: async (id: string, unitId: string) => {
    const response = await fetch(`/api/stories/${encodeURIComponent(id)}/units/${encodeURIComponent(unitId)}`);
    if (!response.ok) throw await parseErrorResponse(response, `Unable to load ${unitId} (${response.status})`);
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
    if (!response.ok) throw await parseErrorResponse(response, `Unable to load entity ${slug} (${response.status})`);
    return response.text();
  },
};
export function unitId(unit: StoryUnit): string { return unit.id ?? unit.unitId ?? unit.unit_id ?? unit.path?.split(/[\\/]/).pop()?.replace(/\.md$/, '') ?? 'unit'; }
