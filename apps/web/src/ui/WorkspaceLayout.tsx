import { useEffect, useState } from 'react';
import { AlertTriangle, BookOpen, ChevronDown, Circle, FileClock, Moon, PanelRightClose, PanelRightOpen, Sun, X } from 'lucide-react';
import { unitId, type StoryRef, type StoryState } from '../api/client';
import { UnitSidebar } from './UnitSidebar';
import { StoryReader } from './StoryReader';
import { DebtsPanel } from '../components/control/DebtsPanel';
import { TastePanel } from '../components/control/TastePanel';
import { TimelinePanel } from '../components/control/TimelinePanel';
import { EntitiesDesksPanel } from '../components/control/EntitiesDesksPanel';
import { ProfilePanel } from '../components/control/ProfilePanel';
import { useWorkspace } from '../store';

interface WorkspaceLayoutProps {
  story: StoryRef;
  stories: StoryRef[];
  state: StoryState;
  text: string;
  selected: string | null;
  status: 'idle' | 'scripting' | 'writing' | 'reconciling';
  dark: boolean;
  onToggleDark: () => void;
  onStatus: (status: 'idle' | 'scripting' | 'writing' | 'reconciling') => void;
  onSelect: (id: string) => void;
  onOpenStory: (id: string) => void;
  onNewStory: () => void;
  onRefresh: (options?: { selectLatest?: boolean }) => Promise<void>;
  onHome: () => void;
}

export function WorkspaceLayout({
  story,
  stories,
  state,
  text,
  selected,
  status,
  dark,
  onToggleDark,
  onStatus,
  onSelect,
  onOpenStory,
  onNewStory,
  onRefresh,
  onHome,
}: WorkspaceLayoutProps) {
  const [inspector, setInspector] = useState(() => (typeof window !== 'undefined' ? window.innerWidth > 1100 : true));
  const [switcher, setSwitcher] = useState(false);
  const [tab, setTab] = useState('Debts');
  const [dismissedRecoveryKey, setDismissedRecoveryKey] = useState<string | null>(null);
  const cycle = state.narrative_profile?.preferred_cycle ?? 'A';
  const recovery = state.recovery;
  const recoveryKey = `${story.id}:${recovery?.pendingReason ?? 'pending'}`;
  const showPendingReconcile = !!recovery?.hasPendingReconcile && dismissedRecoveryKey !== recoveryKey;
  const activeModelProfile = useWorkspace((s) => s.activeProfileFile);
  const openModelProfileModal = useWorkspace((s) => s.openModelProfileModal);
  useEffect(() => {
    if (!recovery?.hasPendingReconcile || (dismissedRecoveryKey && dismissedRecoveryKey !== recoveryKey)) setDismissedRecoveryKey(null);
  }, [dismissedRecoveryKey, recovery?.hasPendingReconcile, recoveryKey]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <button className="brand" onClick={onHome}>
          <div className="brand-icon"><BookOpen size={16} /></div>
          <span>STORY<span className="brand-muted"> / HARNESS</span></span>
        </button>
        <div className="topbar-divider" />
        <div className="story-switch-wrap">
          <button className="story-switch" onClick={() => setSwitcher((open) => !open)}>
            {state.narrative_profile?.title || story.id.replaceAll('-', ' ')}
            <ChevronDown size={14} />
          </button>
          {switcher && (
            <div className="story-menu">
              {stories.map((s) => (
                <button key={s.id} onClick={() => { setSwitcher(false); onOpenStory(s.id); }}>
                  {s.id}
                </button>
              ))}
              <button onClick={() => { setSwitcher(false); onNewStory(); }}>
                ＋ New story
              </button>
            </div>
          )}
        </div>
        <div className="topbar-right">
          <div className={`status ${status}`}>
            <Circle size={8} fill="currentColor" />
            <span>{status}</span>
          </div>
          <button className="cycle-switch profile-badge-button" type="button" title="Edit narrative profile" aria-label="Edit narrative profile" onClick={() => { setInspector(true); setTab('Profile'); }}>
            {state.execution_mode === 'freehand_single' ? 'FreeHand' : `Cycle ${cycle}`}
          </button>
          {activeModelProfile && <button className="mp-workspace-chip" type="button" onClick={openModelProfileModal} title="Open model profiles">{activeModelProfile}</button>}
          <button className="icon-button" onClick={onToggleDark} aria-label="Toggle theme">
            {dark ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <button className="icon-button" onClick={() => setInspector((open) => !open)} aria-label="Toggle inspector">
            {inspector ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
          </button>
        </div>
      </header>
      {(showPendingReconcile || recovery?.stagedUnit) && <div className="recovery-strip">
        {showPendingReconcile && <div className="recovery-row recovery-pending">
          <div className="recovery-copy"><AlertTriangle size={15}/><span>{recovery?.pendingReason?.startsWith('A desk update') ? recovery.pendingReason : <>Previous turn finished drafting — archive reconciliation is pending and will resume automatically on your next turn.{recovery?.pendingReason ? ` (${recovery.pendingReason})` : ''}</>}</span></div>
          <button className="recovery-dismiss" type="button" aria-label="Dismiss recovery notice" onClick={() => setDismissedRecoveryKey(recoveryKey)}><X size={14}/></button>
        </div>}
        {recovery?.stagedUnit && <div className="recovery-row recovery-staged">
          <div className="recovery-copy"><FileClock size={15}/><span>Staged lookahead ready: <code className="recovery-unit">{recovery.stagedUnit}</code> — will promote on your next Cycle A turn.</span></div>
        </div>}
      </div>}
      <div className={`workspace-grid ${inspector ? '' : 'inspector-hidden'}`}>
        <UnitSidebar units={state.units ?? []} staged={state.staged ?? []} unitMeta={state.unitMeta} selected={selected} onSelect={onSelect} />
        <StoryReader storyId={story.id} state={state} unitId={selected} initialText={text} refresh={onRefresh} onStatus={onStatus} />
        {inspector && (
          <aside className="inspector">
            <div className="inspector-head">
              <span>SHOWRUNNER CONTROL ROOM</span>
              <button className="icon-button" onClick={() => setInspector(false)} aria-label="Close inspector">
                <PanelRightClose size={16} />
              </button>
            </div>
            <div className="inspector-tabs">
              {['Debts', 'Taste', 'Profile', 'Timeline', 'Desks'].map((name) => (
                <button key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>
                  {name}
                </button>
              ))}
            </div>
            <div className="inspector-content">
              {tab === 'Debts' && <DebtsPanel storyId={story.id} debts={state.debts ?? []} refresh={onRefresh} />}
              {tab === 'Taste' && <TastePanel storyId={story.id} state={state} refresh={onRefresh} />}
              {tab === 'Profile' && <ProfilePanel storyId={story.id} state={state} />}
              {tab === 'Timeline' && <TimelinePanel storyId={story.id} state={state} onOpen={onSelect} refresh={onRefresh} />}
              {tab === 'Desks' && <EntitiesDesksPanel storyId={story.id} state={state} />}
            </div>
            <div className="inspector-bottom">
              A living archive <span>·</span> {state.units?.filter((unit) => unitId(unit) !== 'unit_00').length ?? 0} units
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
