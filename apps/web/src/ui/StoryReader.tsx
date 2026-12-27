import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, ChevronUp, Code2, Feather, LoaderCircle, Sparkles } from 'lucide-react';
import { api, type StoryState } from '../api/client';
import { postSse, type SseFrame } from '../api/sse';
import type { LiveDraft } from '../api/liveStream';
import { useWorkspace } from '../store';

const MarkdownEditor = lazy(() => import('./MarkdownEditor'));

interface Props {
  storyId: string;
  state: StoryState;
  unitId: string | null;
  initialText: string;
  refresh: (options?: { selectLatest?: boolean }) => Promise<void>;
  onStatus: (status: 'idle' | 'scripting' | 'writing' | 'reconciling') => void;
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const regex = /(\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) parts.push(text.slice(lastIndex, match.index));
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={match.index}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      parts.push(<em key={match.index}>{token.slice(1, -1)}</em>);
    } else {
      parts.push(token);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return parts;
}

function renderSafeMarkdown(markdown: string): ReactNode[] {
  const blocks = markdown.split(/\n\s*\n/);
  return blocks.map((raw, i) => {
    const block = raw.trim();
    if (!block) return null;
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(block)) {
      return <hr key={i} />;
    }
    const headingMatch = block.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = renderInlineMarkdown(headingMatch[2]!);
      if (level === 1) return <h1 key={i}>{content}</h1>;
      if (level === 2) return <h2 key={i}>{content}</h2>;
      return <h3 key={i}>{content}</h3>;
    }
    if (block.split('\n').every((line) => line.trimStart().startsWith('>'))) {
      const quoteText = block
        .split('\n')
        .map((line) => line.replace(/^\s*>\s?/, ''))
        .join('\n');
      return <blockquote key={i}>{renderInlineMarkdown(quoteText)}</blockquote>;
    }
    return <p key={i}>{renderInlineMarkdown(raw)}</p>;
  });
}

/** Text and progress from a generation started elsewhere, such as through apps/mcp. */
export function LiveDraftSection({ draft }: { draft: LiveDraft }) {
  const ref = useRef<HTMLElement>(null);
  const visible = Boolean(draft.text || draft.status);
  // Bring it into view once when it appears, then leave the reader's scroll alone.
  useEffect(() => {
    if (visible) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [visible]);
  if (!visible) return null;
  return (
    <section className="live-draft" ref={ref} aria-label="Live draft">
      <div className={`live-draft-status${draft.failed ? ' failed' : ''}`} role="status">{draft.status}</div>
      {draft.text && (
        <div className={`prose${draft.failed ? '' : ' streaming'}`}>
          {draft.partial && <p className="live-draft-note">Joined partway through. The full text appears when it is finished.</p>}
          {draft.kind === 'intent' && <p className="live-draft-note">Author intent (setup notes, not story prose)</p>}
          {renderSafeMarkdown(draft.text)}
          {!draft.failed && <span className="cursor" />}
        </div>
      )}
    </section>
  );
}

export function StoryReader({ storyId, state, unitId, initialText, refresh, onStatus }: Props) {
  const liveDraft = useWorkspace((s) => s.liveDraft);
  const [text, setText] = useState(initialText);
  const [liveChapterTitle, setLiveChapterTitle] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [liveStatus, setLiveStatus] = useState('');
  const [signals, setSignals] = useState<unknown>(null);
  const [showSignals, setShowSignals] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [input, setInput] = useState('');
  const [constraints, setConstraints] = useState('{}');
  const [showConstraints, setShowConstraints] = useState(false);
  const [pivot, setPivot] = useState(false);
  const [pivotText, setPivotText] = useState('');
  const [pivotPending, setPivotPending] = useState(false);
  const [pivotError, setPivotError] = useState('');

  useEffect(() => {
    setText(initialText);
    setLiveChapterTitle(null);
  }, [initialText, unitId]);

  const cycle = state.narrative_profile?.preferred_cycle ?? 'A';
  const frontmatterMatch = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  const readingText = frontmatterMatch ? text.slice(frontmatterMatch[0].length) : text;
  const frontmatterChapterTitle = frontmatterMatch?.[1]
    ?.match(/^\s*chapter_title:\s*(.+?)\s*$/m)?.[1]
    ?.replace(/^["']|["']$/g, '')
    .trim();
  const chapterTitle =
    liveChapterTitle ??
    frontmatterChapterTitle ??
    (unitId ? state.unitMeta?.[unitId]?.chapter_title?.trim() : undefined);

  const sendTurn = async (body: unknown) => {
    setText('');
    setLiveChapterTitle(null);
    setSignals(null);
    setLiveStatus(cycle === 'A' ? 'Author scripting beats…' : 'Preparing the next scene…');
    setStreaming(true);
    onStatus(cycle === 'A' ? 'scripting' : 'writing');
    try {
      await postSse(
        `/api/stories/${encodeURIComponent(storyId)}/turn`,
        body,
        (frame: SseFrame) => {
          const data = frame.data as Record<string, unknown>;
          if (frame.event === 'token') {
            onStatus('writing');
            setLiveStatus('Slot 0 writing the scene…');
            setText((current) => current + String(data.token ?? ''));
          }
          if (frame.event === 'unit_ready') {
            if (typeof data.text === 'string') setText(data.text);
            if (typeof data.chapter_title === 'string' && data.chapter_title.trim()) {
              setLiveChapterTitle(data.chapter_title.trim());
            }
          }
          if (frame.event === 'signals') {
            onStatus('reconciling');
            setLiveStatus('Assistant updated the archive.');
            setSignals(data);
          }
          if (frame.event === 'error') {
            setText((current) => `${current}\n\n[Turn error: ${String(data.message ?? 'Generation failed')}]`);
          }
          if (frame.event === 'status' && typeof data.message === 'string') setLiveStatus(data.message);
          if (frame.event === 'status' && (data.status === 'complete' || data.status === 'error')) {
            onStatus('idle');
            setLiveStatus('');
          }
        },
        undefined,
        { expectTerminalEvents: ['unit_ready', 'error'] }
      );
      void refresh({ selectLatest: true });
    } catch (error) {
      setText((current) => current || `Unable to complete turn: ${(error as Error).message}`);
    } finally {
      setStreaming(false);
      setLiveStatus('');
      onStatus('idle');
    }
  };

  const parseConstraints = () => {
    try {
      return JSON.parse(constraints) as Record<string, unknown>;
    } catch {
      return constraints;
    }
  };

  const submitPivot = async () => {
    if (!pivotText.trim()) return;
    setPivotPending(true);
    setPivotError('');
    try {
      await api.pivot(storyId, unitId ?? 'unit_00', pivotText.trim());
      setPivot(false);
      setPivotText('');
      await refresh({ selectLatest: true });
    } catch (error) {
      setPivotError((error as Error).message);
    } finally {
      setPivotPending(false);
    }
  };

  const signalCount =
    (signals as { events?: unknown[]; story_events?: unknown[] })?.events?.length ??
    (signals as { story_events?: unknown[] })?.story_events?.length ??
    0;

  return (
    <main className="reader-area">
      <div className="reader-toolbar">
        <div>
          <span className="eyebrow">{unitId ? 'CURRENT UNIT' : 'STORY IN PROGRESS'}</span>
          <span className="unit-label">{unitId ?? 'Ready when you are'}</span>
        </div>
        <button className="quiet-button" onClick={() => setShowCode(!showCode)}>
          <Code2 size={15} />
          {showCode ? 'Reading view' : 'Markdown'}
        </button>
      </div>

      <div className="reader-scroll">
        {streaming && liveStatus && (
          <div className="turn-status-message" role="status">{liveStatus}</div>
        )}
        <article className={`prose ${streaming ? 'streaming' : ''}`}>
          {text ? (
            showCode ? (
              <Suspense fallback={<div className="editor-loading">Loading Markdown view…</div>}>
                <MarkdownEditor value={text} />
              </Suspense>
            ) : (
              <>
                {chapterTitle && (
                  <header className="chapter-opening">
                    <span className="chapter-opening-eyebrow">CHAPTER</span>
                    <h2 className="chapter-opening-title">{chapterTitle}</h2>
                  </header>
                )}
                {renderSafeMarkdown(readingText)}
              </>
            )
          ) : !streaming && liveDraft.text ? null : (
            <div className="reader-empty">
              <div className="ornament">✳</div>
              <h2>A blank page, full of possibility.</h2>
              <p>Start with the seed of a story. The first page is waiting.</p>
            </div>
          )}
          {streaming && <span className="cursor" />}
        </article>
        {!streaming && <LiveDraftSection draft={liveDraft} />}
      </div>

      <footer className="reader-footer">
        {signals != null && (
          <div className="signals-strip">
            <button onClick={() => setShowSignals(!showSignals)}>
              {showSignals ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              Story signals <span>{signalCount}</span>
            </button>
            {showSignals && <pre>{JSON.stringify(signals, null, 2)}</pre>}
          </div>
        )}

        {cycle === 'A' ? (
          <div className="footer-actions">
            <button
              className="primary-button"
              disabled={streaming}
              onClick={() => void sendTurn({ mode: state.units?.length ? 'advance' : 'coldStart', cycle: 'A' })}
            >
              {streaming ? <LoaderCircle className="spin" size={16} /> : <Feather size={16} />}
              {state.units?.length ? 'Advance / Generate next unit' : 'Generate first unit'}
              <ArrowUpRight size={15} />
            </button>
            <div className="pivot-anchor">
              <button
                className="text-button"
                onClick={() => {
                  setPivotError('');
                  setPivot(!pivot);
                }}
              >
                Hard pivot
              </button>
              {pivot && (
                <form
                  className="pivot-popover"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitPivot();
                  }}
                >
                  <label>
                    Pivot instruction
                    <textarea
                      value={pivotText}
                      onChange={(e) => setPivotText(e.target.value)}
                      placeholder="What should change from here?"
                    />
                  </label>
                  {pivotError && <span className="control-error">{pivotError}</span>}
                  <button className="primary-button" disabled={pivotPending || !pivotText.trim()}>
                    {pivotPending ? <LoaderCircle className="spin" size={14} /> : null} Apply pivot
                  </button>
                </form>
              )}
            </div>
          </div>
        ) : (
          <div className="cycle-b-composer">
            {showConstraints && (
              <textarea
                className="constraints"
                value={constraints}
                onChange={(e) => setConstraints(e.target.value)}
                aria-label="World constraints JSON"
              />
            )}
            <div className="cycle-b-input">
              <Sparkles size={16} />
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void sendTurn({ cycle: 'B', external_input: input, world_constraints: parseConstraints() });
                    setInput('');
                  }
                }}
                placeholder="What happens next? Give the story a nudge…"
              />
              <button
                className="primary-button"
                disabled={!input.trim() || streaming}
                onClick={() => {
                  void sendTurn({ cycle: 'B', external_input: input, world_constraints: parseConstraints() });
                  setInput('');
                }}
              >
                Send <ArrowUpRight size={15} />
              </button>
            </div>
            <button className="constraints-toggle" onClick={() => setShowConstraints(!showConstraints)}>
              {showConstraints ? '−' : '+'} World constraints
            </button>
          </div>
        )}
      </footer>
    </main>
  );
}
