import { useState } from 'react';
import { BookOpen, ChevronDown, Circle, Moon, PanelRightClose, PanelRightOpen, Sun } from 'lucide-react';
import type { StoryRef, StoryState } from '../api/client';
import { UnitSidebar } from './UnitSidebar';
import { StoryReader } from './StoryReader';
import { DebtsPanel } from '../components/control/DebtsPanel';
import { TastePanel } from '../components/control/TastePanel';
import { TimelinePanel } from '../components/control/TimelinePanel';
import { EntitiesDesksPanel } from '../components/control/EntitiesDesksPanel';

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
  onCycle: (cycle: 'A' | 'B') => void;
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
  onCycle,
  onHome,
}: WorkspaceLayoutProps) {
  const [inspector, setInspector] = useState(() => (typeof window !== 'undefined' ? window.innerWidth > 1100 : true));
  const [switcher, setSwitcher] = useState(false);
  const [tab, setTab] = useState('Debts');
  const cycle = state.narrative_profile?.preferred_cycle ?? 'A';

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
            {state.narrative_profile?.delivery_scope || story.id.replaceAll('-', ' ')}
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
          <div className="cycle-switch" aria-label="Writing cycle">
            {(['A', 'B'] as const).map((value) => (
              <button
                key={value}
                className={cycle === value ? 'active' : ''}
                onClick={() => onCycle(value)}
              >
                Cycle {value}
              </button>
            ))}
          </div>
          <button className="icon-button" onClick={onToggleDark} aria-label="Toggle theme">
            {dark ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <button className="icon-button" onClick={() => setInspector((open) => !open)} aria-label="Toggle inspector">
            {inspector ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
          </button>
        </div>
      </header>
      <div className={`workspace-grid ${inspector ? '' : 'inspector-hidden'}`}>
        <UnitSidebar units={state.units ?? []} staged={state.staged ?? []} selected={selected} onSelect={onSelect} />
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
              {['Debts', 'Taste', 'Timeline', 'Entities & Desks'].map((name) => (
                <button key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>
                  {name}
                </button>
              ))}
            </div>
            <div className="inspector-content">
              {tab === 'Debts' && <DebtsPanel storyId={story.id} debts={state.debts ?? []} refresh={onRefresh} />}
              {tab === 'Taste' && <TastePanel storyId={story.id} state={state} refresh={onRefresh} />}
              {tab === 'Timeline' && <TimelinePanel storyId={story.id} state={state} onOpen={onSelect} refresh={onRefresh} />}
              {tab === 'Entities & Desks' && <EntitiesDesksPanel storyId={story.id} state={state} />}
            </div>
            <div className="inspector-bottom">
              A living archive <span>·</span> {state.units?.length ?? 0} units
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
