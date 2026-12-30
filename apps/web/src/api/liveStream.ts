/** Passive view of a story's generations (`GET /api/stories/:id/events`), whoever started them. */
import { unitId, type StoryState } from './client';

export interface LiveDraft {
  text: string;
  /** Quiet one-line indicator; empty when nothing is running. */
  status: string;
  /** Genesis streams the author intent through `token` too; it is not story prose. */
  kind: 'scene' | 'intent';
  /** We subscribed mid-run, so earlier tokens are missing. */
  partial: boolean;
  failed: boolean;
}

export const EMPTY_DRAFT: LiveDraft = { text: '', status: '', kind: 'scene', partial: false, failed: false };

export const LIVE_EVENTS = ['connected', 'token', 'status', 'phase', 'progress', 'unit_ready', 'signals', 'state_changed', 'ready', 'error'] as const;
export type LiveEventName = (typeof LIVE_EVENTS)[number];

const PHASE_LABELS: Record<string, string> = {
  splitting_bible: 'Reading the story bible…',
  ingesting_canon: 'Reading the story bible…',
  refreshing_indexes: 'Indexing the archive…',
  synthesizing_intent: 'Writing the author intent…',
  committing_genesis: 'Committing…',
};

/** `state_changed` reasons that replace the prose. Taste, defer and profile edits can land mid-scene. */
const PROSE_REASONS = new Set(['unit_committed', 'pivot', 'created']);

type Data = Record<string, unknown>;

export function reduceLive(draft: LiveDraft, event: LiveEventName, data: Data): LiveDraft {
  // Anything new after a failure belongs to the next run.
  const current = draft.failed ? EMPTY_DRAFT : draft;
  switch (event) {
    case 'connected':
      return data.activeRun ? { ...EMPTY_DRAFT, status: 'A generation is already running…', partial: true } : EMPTY_DRAFT;
    case 'token':
      return {
        ...current,
        text: current.text + String(data.token ?? ''),
        status: current.kind === 'intent' ? PHASE_LABELS.synthesizing_intent! : 'Drafting scene…',
      };
    case 'status':
      if (data.status === 'complete' || data.status === 'error') return { ...current, status: '' };
      return typeof data.message === 'string' ? { ...current, status: data.message } : current;
    case 'phase': {
      const kind = data.phase === 'synthesizing_intent' ? 'intent' : 'scene';
      const status = PHASE_LABELS[String(data.phase)] ?? String(data.label ?? data.message ?? 'Setting up the story…');
      return { ...current, kind, status, text: kind === current.kind ? current.text : '' };
    }
    case 'progress':
      if (data.type === 'stage') {
        const count = Number(data.total) > 1 ? ` ${data.done}/${data.total}` : '';
        return { ...current, status: `${data.label}${count}…` };
      }
      // The stage line says more than a routing step number.
      if (data.stage) return current;
      // Slot 2 tool steps. During Genesis the phase label says more, so keep it.
      return current.status && current.status !== 'Drafting scene…' ? current : { ...current, status: 'Checking continuity…' };
    case 'unit_ready':
      return { ...EMPTY_DRAFT, status: 'Checking continuity…' };
    case 'signals':
      return { ...current, status: 'Committing…' };
    case 'state_changed':
      return PROSE_REASONS.has(String(data.reason)) ? EMPTY_DRAFT : draft;
    case 'ready':
      return EMPTY_DRAFT;
    case 'error':
      return { ...current, status: `Generation failed: ${String(data.message ?? 'unknown error')}`, failed: true };
  }
}

export interface AnnouncedUnit { unitId: string; text?: string }

export interface LiveHandlers {
  onDraft: (draft: LiveDraft) => void;
  /** The archive may have changed: reload state. */
  onRefresh: (announced?: AnnouncedUnit) => void;
}

export interface EventSourceLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
}
export type EventSourceFactory = (url: string) => EventSourceLike;

const CLOSED = 2;

/** Returns a cleanup that closes the stream. */
export function subscribeStoryEvents(
  storyId: string,
  handlers: LiveHandlers,
  create: EventSourceFactory = (url) => new EventSource(url),
  retryMs = 3000
): () => void {
  let draft = EMPTY_DRAFT;
  let source: EventSourceLike;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const connect = () => {
    source = create(`/api/stories/${encodeURIComponent(storyId)}/events`);
    for (const name of LIVE_EVENTS) {
      source.addEventListener(name, (event) => {
        if (stopped) return;
        const raw = (event as MessageEvent).data;
        if (typeof raw !== 'string') {
          // A native connection `error`, not the harness's. EventSource retries by itself unless closed.
          if (name === 'error' && source.readyState === CLOSED) {
            clearTimeout(retry);
            retry = setTimeout(connect, retryMs);
          }
          return;
        }
        let data: Data;
        try { data = JSON.parse(raw) as Data; } catch { return; }
        draft = reduceLive(draft, name, data);
        handlers.onDraft(draft);
        // `connected` also covers anything committed while we were not listening.
        if (name === 'unit_ready') {
          handlers.onRefresh(typeof data.unit_id === 'string' ? { unitId: data.unit_id, ...(typeof data.text === 'string' ? { text: data.text } : {}) } : undefined);
        } else if (name === 'connected' || name === 'state_changed' || name === 'ready') {
          handlers.onRefresh();
        }
      });
    }
  };
  connect();

  return () => {
    stopped = true;
    clearTimeout(retry);
    source.close();
  };
}

/**
 * Which unit to show after a background refresh. A reader on the newest unit follows the
 * story forward; a reader looking back stays where they are.
 */
export function pickUnit(previous: StoryState, selected: string | null, next: StoryState, announced?: string): string | null {
  const ids = (units: StoryState['units']) => (units ?? []).map(unitId);
  const following = !selected || selected === ids(previous.units).at(-1) || selected === ids(previous.staged).at(-1);
  const known = [...ids(next.units), ...ids(next.staged)];
  if (!following && known.includes(selected!)) return selected;
  return (following ? announced : undefined) ?? ids(next.units).at(-1) ?? ids(next.staged).at(-1) ?? null;
}
