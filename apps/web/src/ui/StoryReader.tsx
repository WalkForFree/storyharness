import { Suspense, lazy, useEffect, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronUp, Code2, Feather, LoaderCircle, Sparkles } from 'lucide-react';
import { api } from '../api/client';
import { postSse, type SseFrame } from '../api/sse';
import type { StoryState } from '../api/client';

const MarkdownEditor = lazy(() => import('./MarkdownEditor'));

interface Props { storyId: string; state: StoryState; unitId: string | null; initialText: string; refresh: (options?: { selectLatest?: boolean }) => Promise<void>; onStatus: (status: 'idle' | 'scripting' | 'writing' | 'reconciling') => void; }
export function StoryReader({ storyId, state, unitId, initialText, refresh, onStatus }: Props) {
  const [text, setText] = useState(initialText); const [streaming, setStreaming] = useState(false); const [liveStatus, setLiveStatus] = useState(''); const [signals, setSignals] = useState<unknown>(null);
  const [showSignals, setShowSignals] = useState(false); const [showCode, setShowCode] = useState(false); const [input, setInput] = useState(''); const [constraints, setConstraints] = useState('{}'); const [showConstraints, setShowConstraints] = useState(false); const [pivot, setPivot] = useState(false); const [pivotText, setPivotText] = useState(''); const [pivotPending, setPivotPending] = useState(false); const [pivotError, setPivotError] = useState('');
  useEffect(() => { setText(initialText); }, [initialText, unitId]);
  const cycle = state.narrative_profile?.preferred_cycle ?? 'A';
  const readingText = text.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '');
  const sendTurn = async (body: unknown) => {
    setText(''); setSignals(null); setLiveStatus(cycle === 'A' ? 'Author scripting beats…' : 'Preparing the next scene…'); setStreaming(true); onStatus(cycle === 'A' ? 'scripting' : 'writing');
    try { await postSse(`/api/stories/${encodeURIComponent(storyId)}/turn`, body, (frame: SseFrame) => {
      const data = frame.data as Record<string, unknown>;
      if (frame.event === 'token') { onStatus('writing'); setLiveStatus('Slot 0 writing the scene…'); setText((current) => current + String(data.token ?? '')); }
      if (frame.event === 'unit_ready' && typeof data.text === 'string') setText(data.text);
      if (frame.event === 'signals') { onStatus('reconciling'); setLiveStatus('Assistant updated the archive.'); setSignals(data); }
      if (frame.event === 'error') setText((current) => `${current}\n\n[Turn error: ${String(data.message ?? 'Generation failed')}]`);
      if (frame.event === 'status' && typeof data.message === 'string') setLiveStatus(data.message);
      if (frame.event === 'status' && (data.status === 'complete' || data.status === 'error')) { onStatus('idle'); setLiveStatus(''); }
    }); refresh(); } catch (error) { setText((current) => current || `Unable to complete turn: ${(error as Error).message}`); } finally { setStreaming(false); setLiveStatus(''); onStatus('idle'); }
  };
  const parseConstraints = () => { try { return JSON.parse(constraints) as Record<string, unknown>; } catch { return constraints; } };
  const submitPivot = async () => { if (!pivotText.trim()) return; setPivotPending(true); setPivotError(''); try { await api.pivot(storyId, unitId ?? 'unit_00', pivotText.trim()); setPivot(false); setPivotText(''); await refresh({ selectLatest: true }); } catch (error) { setPivotError((error as Error).message); } finally { setPivotPending(false); } };
  return <main className="reader-area">
    <div className="reader-toolbar"><div><span className="eyebrow">{unitId ? 'CURRENT UNIT' : 'STORY IN PROGRESS'}</span><span className="unit-label">{unitId ?? 'Ready when you are'}</span></div><button className="quiet-button" onClick={() => setShowCode(!showCode)}><Code2 size={15}/>{showCode ? 'Reading view' : 'Markdown'}</button></div>
    <div className="reader-scroll">{streaming && liveStatus && <div className="turn-status-message" role="status">{liveStatus}</div>}<article className={`prose ${streaming ? 'streaming' : ''}`}>
      {text ? (showCode ? <Suspense fallback={<div className="editor-loading">Loading Markdown view…</div>}><MarkdownEditor value={text}/></Suspense> : readingText.split(/\n\s*\n/).map((p, i) => <p key={i}>{p}</p>)) : <div className="reader-empty"><div className="ornament">✳</div><h2>A blank page, full of possibility.</h2><p>Start with the seed of a story. The first page is waiting.</p></div>}
      {streaming && <span className="cursor"/>}
    </article></div>
    {signals != null && <div className="signals-strip"><button onClick={() => setShowSignals(!showSignals)}>{showSignals ? <ChevronUp size={14}/> : <ChevronDown size={14}/>} Story signals <span>{(signals as { events?: unknown[]; story_events?: unknown[] })?.events?.length ?? (signals as { story_events?: unknown[] })?.story_events?.length ?? 0}</span></button>{showSignals && <pre>{JSON.stringify(signals, null, 2)}</pre>}</div>}
    <footer className="reader-footer">{cycle === 'A' ? <><button className="primary-button" disabled={streaming} onClick={() => void sendTurn({ mode: state.units?.length ? 'advance' : 'coldStart', cycle: 'A' })}>{streaming ? <LoaderCircle className="spin" size={16}/> : <Feather size={16}/>} {state.units?.length ? 'Advance / Generate next unit' : 'Generate first unit'} <ArrowUpRight size={15}/></button><button className="text-button" onClick={() => { setPivotError(''); setPivot(!pivot); }}>Hard pivot</button>{pivot && <form className="pivot-popover" onSubmit={(e) => { e.preventDefault(); void submitPivot(); }}><label>Pivot instruction</label><textarea value={pivotText} onChange={(e) => setPivotText(e.target.value)} placeholder="What should change from here?"/>{pivotError && <span className="control-error">{pivotError}</span>}<button className="primary-button" disabled={pivotPending || !pivotText.trim()}>{pivotPending ? <LoaderCircle className="spin" size={14}/> : null} Apply pivot</button></form>}</> : <div className="cycle-b-composer"><div className="cycle-b-input"><Sparkles size={16}/><input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void sendTurn({ cycle: 'B', external_input: input, world_constraints: parseConstraints() }); setInput(''); } }} placeholder="What happens next? Give the story a nudge…"/><button className="primary-button" disabled={!input.trim() || streaming} onClick={() => { void sendTurn({ cycle: 'B', external_input: input, world_constraints: parseConstraints() }); setInput(''); }}>Send <ArrowUpRight size={15}/></button></div><button className="constraints-toggle" onClick={() => setShowConstraints(!showConstraints)}>{showConstraints ? '−' : '+'} World constraints</button>{showConstraints && <textarea className="constraints" value={constraints} onChange={(e) => setConstraints(e.target.value)} aria-label="World constraints JSON"/>}</div>}</footer>
  </main>;
}
