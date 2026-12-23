import { useCallback, useEffect, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { api, unitId, type StoryRef } from '../api/client';
import { useWorkspace } from '../store';
import { GenesisModal, type GenesisData } from './GenesisModal';
import { HomeView } from './HomeView';
import { WorkspaceLayout } from './WorkspaceLayout';
import { postSse, type SseFrame } from '../api/sse';

export function App() {
  const stories = useWorkspace((s) => s.stories);
  const setStories = useWorkspace((s) => s.setStories);
  const activeId = useWorkspace((s) => s.activeId);
  const state = useWorkspace((s) => s.state);
  const openStory = useWorkspace((s) => s.openStory);
  const updateState = useWorkspace((s) => s.updateState);
  const selected = useWorkspace((s) => s.selectedUnit);
  const selectUnit = useWorkspace((s) => s.selectUnit);
  const closeStory = useWorkspace((s) => s.closeStory);

  const [newStory, setNewStory] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState<'idle' | 'scripting' | 'writing' | 'reconciling'>('idle');
  const [dark, setDark] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }, [dark]);

  const loadStories = useCallback(async () => {
    try {
      const result = await api.stories();
      setStories(result.stories);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [setStories]);

  const open = useCallback(
    async (story: StoryRef) => {
      setError('');
      setBusy(true);
      try {
        const nextState = await api.state(story.id);
        openStory(story.id, nextState);
        const last = nextState.units?.at(-1);
        const id = last ? unitId(last) : null;
        selectUnit(id);
        setText(id ? await api.unit(story.id, id) : '');
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [openStory, selectUnit]
  );

  const refresh = useCallback(
    async (options?: { selectLatest?: boolean }) => {
      if (!activeId) return;
      try {
        const next = await api.state(activeId);
        updateState(next);
        const staged = next.staged?.at(-1);
        if (staged && (options?.selectLatest || !selected)) {
          const stagedId = unitId(staged);
          selectUnit(stagedId);
          setText(staged.body ?? staged.text ?? '');
          return;
        }
        const current = options?.selectLatest ? undefined : selected;
        const unit = current
          ? next.units?.find((candidate) => unitId(candidate) === current)
          : next.units?.at(-1);
        const id = unit ? unitId(unit) : null;
        if (id !== current) selectUnit(id);
        setText(id ? await api.unit(activeId, id) : '');
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [activeId, selected, selectUnit, updateState]
  );

  useEffect(() => {
    void loadStories();
  }, [loadStories]);

  const select = async (id: string) => {
    selectUnit(id);
    if (!activeId) return;
    try {
      setText(await api.unit(activeId, id));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const ignite = async (data: GenesisData, signal: AbortSignal, onEvent: (frame: SseFrame) => void) => {
    setBusy(true);
    setError('');
    let ready = false;
    let createdId = data.id;
    try {
      const bibleMode = data.seedType === 'md';
      const seedArchive =
        data.seedPath.trim() || data.bibleText?.trim()
          ? {
              sourcePathOrUrl: data.seedPath.trim() || undefined,
              sourceName: bibleMode
                ? 'story_bible'
                : data.seedName.trim() ||
                  data.bibleFileName ||
                  data.seedPath.split(/[\\/]/).filter(Boolean).at(-1) ||
                  'Archive seed',
              type: bibleMode ? 'md' : /^https?:\/\//i.test(data.seedPath) ? 'url' : 'local',
              ...(data.bibleText !== undefined ? { bibleText: data.bibleText } : {}),
            }
          : undefined;
      await postSse(
        '/api/stories?stream=1',
        {
          id: data.id || undefined,
          premise: data.premise,
          narrative_profile: {
            delivery_scope: data.title || 'Long-form narrative',
            style_notes: data.style || undefined,
            preferred_cycle: data.cycle,
            agency_lock: data.agencyLock,
            strict_engine_authority: data.strictEngine,
          },
          ...(seedArchive ? { seedArchive } : {}),
        },
        (frame) => {
          onEvent(frame);
          if (frame.event === 'ready') {
            ready = true;
            createdId = String((frame.data as { storyId: string }).storyId);
          }
          if (frame.event === 'error') {
            const err = frame.data as { message?: string; phase?: string; code?: string };
            const prefix = [err.code, err.phase].filter(Boolean).join(' · ');
            throw new Error(prefix ? `[${prefix}] ${err.message ?? 'Ignition failed'}` : String(err.message ?? 'Ignition failed'));
          }
        },
        signal,
        { expectTerminalEvents: ['ready', 'error'] }
      );
      if (!ready) throw new Error('Ignition stream ended before the story was ready.');
      setNewStory(false);
      await loadStories();
      const refreshed = await api.stories();
      const created = refreshed.stories.find((s) => s.id === createdId);
      if (created) await open(created);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        setError((e as Error).message);
        throw e;
      }
    } finally {
      setBusy(false);
    }
  };

  const setCycle = async (cycle: 'A' | 'B') => {
    if (!activeId) return;
    try {
      await api.profile(activeId, { preferred_cycle: cycle });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (busy && !activeId && !newStory) {
    return (
      <div className="loading-screen">
        <LoaderCircle className="spin" />
        <span>Opening the archive…</span>
      </div>
    );
  }

  return (
    <>
      {error && (
        <div className="toast-error" role="alert">
          <div>
            <span>{error.length > 220 ? `${error.slice(0, 220)}…` : error}</span>
            {error.length > 220 && (
              <details>
                <summary>Details</summary>
                <pre style={{ whiteSpace: 'pre-wrap', margin: '0.25rem 0 0', fontSize: '0.9em' }}>{error}</pre>
              </details>
            )}
          </div>
          <button onClick={() => setError('')}>×</button>
        </div>
      )}
      {activeId && state ? (
        <WorkspaceLayout
          story={{ id: activeId }}
          stories={stories}
          state={state}
          text={text}
          selected={selected}
          status={status}
          dark={dark}
          onToggleDark={() => setDark((d) => !d)}
          onStatus={setStatus}
          onSelect={(id) => void select(id)}
          onOpenStory={(id) => {
            const target = stories.find((s) => s.id === id);
            if (target) void open(target);
          }}
          onNewStory={() => setNewStory(true)}
          onRefresh={refresh}
          onCycle={(cycle) => void setCycle(cycle)}
          onHome={() => {
            closeStory();
            setText('');
          }}
        />
      ) : (
        <HomeView stories={stories} onOpen={(story) => void open(story)} onNew={() => setNewStory(true)} />
      )}
      {newStory && <GenesisModal onClose={() => setNewStory(false)} onIgnite={ignite} />}
    </>
  );
}
