import { useCallback, useEffect, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { api, unitId, type StoryRef, storyConflict } from '../api/client';
import { useWorkspace } from '../store';
import { GenesisModal, type GenesisData } from './GenesisModal';
import { HomeView } from './HomeView';
import { WorkspaceLayout } from './WorkspaceLayout';
import { ModelProfileModal } from './ModelProfileModal';
import { postSse, type SseFrame } from '../api/sse';
import { resolveDeepLink, storyIdFromSearch, withStoryParam } from '../api/deepLink';
import { pickUnit, subscribeStoryEvents, type AnnouncedUnit } from '../api/liveStream';

export function App() {
  const stories = useWorkspace((s) => s.stories);
  const summaries = useWorkspace((s) => s.storySummaries);
  const setStorySummaries = useWorkspace((s) => s.setStorySummaries);
  const genesisModalState = useWorkspace((s) => s.genesisModalState);
  const openResumeModal = useWorkspace((s) => s.openResumeModal);
  const setGenesisRecoveryOptions = useWorkspace((s) => s.setGenesisRecoveryOptions);
  const closeGenesisModal = useWorkspace((s) => s.closeGenesisModal);
  const discardStory = useWorkspace((s) => s.discardStory);
  const setStories = useWorkspace((s) => s.setStories);
  const activeId = useWorkspace((s) => s.activeId);
  const state = useWorkspace((s) => s.state);
  const openStory = useWorkspace((s) => s.openStory);
  const updateState = useWorkspace((s) => s.updateState);
  const selected = useWorkspace((s) => s.selectedUnit);
  const selectUnit = useWorkspace((s) => s.selectUnit);
  const closeStory = useWorkspace((s) => s.closeStory);
  const loadProfiles = useWorkspace((s) => s.loadProfiles);
  const loadNarrativePresets = useWorkspace((s) => s.loadNarrativePresets);
  const setLiveDraft = useWorkspace((s) => s.setLiveDraft);

  const [newStory, setNewStory] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState<'idle' | 'scripting' | 'writing' | 'reconciling'>('idle');
  const [dark, setDark] = useState(false);
  const [deepLinking, setDeepLinking] = useState(() => storyIdFromSearch(window.location.search) !== null);
  const booted = useRef(false);
  const statusRef = useRef(status);
  statusRef.current = status;
  const syncSeq = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }, [dark]);

  const loadStories = useCallback(async () => {
    try {
      const result = await api.stories();
      setStories(result.stories);
      setStorySummaries(result.summaries ?? []);
      return result.stories;
    } catch (e) {
      setError((e as Error).message);
    }
  }, [setStories, setStorySummaries]);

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

  // First load: a `?story=<id>` link goes straight to the workspace.
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    const search = window.location.search;
    void (async () => {
      const listed = await loadStories();
      const linked = listed ? resolveDeepLink(search, listed) : null;
      if (linked) await open(linked);
      else if (listed && storyIdFromSearch(search)) setError(`Story "${storyIdFromSearch(search)}" was not found.`);
      setDeepLinking(false);
    })();
  }, [loadStories, open]);

  // Keep the address bar on the open story so reload and sharing land in the same place.
  useEffect(() => {
    if (activeId) window.history.replaceState(null, '', withStoryParam(window.location.href, activeId));
  }, [activeId]);

  /** Reload after a passive event. Reads the store directly so the subscription never goes stale. */
  const syncFromStream = useCallback(
    async (storyId: string, announced?: AnnouncedUnit) => {
      // This tab's own turn streams and refreshes by itself.
      if (statusRef.current !== 'idle') return;
      const seq = ++syncSeq.current;
      const stale = () => seq !== syncSeq.current || useWorkspace.getState().activeId !== storyId;
      try {
        const next = await api.state(storyId);
        if (stale()) return;
        const before = useWorkspace.getState();
        const id = pickUnit(before.state ?? {}, before.selectedUnit, next, announced?.unitId);
        updateState(next);
        if (id !== before.selectedUnit) selectUnit(id);
        if (!id) return setText('');
        const body = await api.unit(storyId, id).catch((e: Error) => {
          if (id === announced?.unitId && announced.text !== undefined) return announced.text;
          throw e;
        });
        if (!stale() && useWorkspace.getState().selectedUnit === id) setText(body);
      } catch (e) {
        if (!stale()) setError((e as Error).message);
      }
    },
    [selectUnit, updateState]
  );

  useEffect(() => {
    if (!activeId) return;
    return subscribeStoryEvents(activeId, {
      onDraft: setLiveDraft,
      onRefresh: (announced) => void syncFromStream(activeId, announced),
    });
  }, [activeId, setLiveDraft, syncFromStream]);
  useEffect(() => { void loadProfiles(); void loadNarrativePresets(); }, [loadProfiles, loadNarrativePresets]);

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
    setGenesisRecoveryOptions(data.ingestAction ? { ingestAction: data.ingestAction, ...(data.extraSteps !== undefined ? { extraSteps: data.extraSteps } : {}) } : undefined);
    const recoveryOptions = useWorkspace.getState().genesisModalState.recoveryOptions;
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
          ...(!data.resume || data.saveInputs ? { premise: data.premise, narrative_profile: {
            title: data.title.trim() || undefined,
            delivery_scope: data.deliveryScope || 'Long-form narrative',
            style_notes: data.style || undefined,
            preferred_cycle: data.cycle,
            agency_lock: data.agencyLock,
            strict_engine_authority: data.strictEngine,
            beat_queue_max: data.beatQueueMax,
            chapter_markers: data.chapterMarkers,
          } } : {}),
          ...(seedArchive ? { seedArchive } : {}),
          ...(data.resume ? { resume: true } : {}),
          ...(recoveryOptions ?? {}),
          ...(data.onConflict ? { onConflict: data.onConflict } : {}),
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
        { expectTerminalEvents: ['ready', 'error'] },
        true
      );
      if (!ready) throw new Error('Ignition stream ended before the story was ready.');
      setNewStory(false);
      closeGenesisModal();
      await loadStories();
      const refreshed = await api.stories();
      const created = refreshed.stories.find((s) => s.id === createdId);
      if (created) await open(created);
    } catch (e) {
      await loadStories();
      // The dialog asks what to do about a taken id; no app-level error for that.
      if ((e as Error).name === 'AbortError' || storyConflict(e)) throw e;
      else {
        setError((e as Error).message);
        throw e;
      }
    } finally {
      setBusy(false);
    }
  };

  // Never replace an open Genesis dialog (new or resume): it holds the setup progress and errors.
  if ((busy || deepLinking) && !activeId && !newStory && !genesisModalState.open) {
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
          onHome={() => {
            closeStory();
            setText('');
            window.history.replaceState(null, '', withStoryParam(window.location.href, null));
          }}
        />
      ) : (
        <HomeView stories={stories} summaries={summaries} onOpen={(story) => void open(story)} onNew={() => { setNewStory(true); closeGenesisModal(); }} onResume={(summary) => { setNewStory(false); openResumeModal(summary); }} onDiscard={(id) => discardStory(id)} />
      )}
      {(newStory || genesisModalState.open) && <GenesisModal setupMode={genesisModalState.open ? genesisModalState.mode : 'create'} resumeTarget={genesisModalState.resumeTarget} onDiscard={discardStory} onClose={() => { setNewStory(false); closeGenesisModal(); }} onIgnite={ignite} />}
      <ModelProfileModal />
    </>
  );
}
