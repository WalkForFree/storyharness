import { useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, LoaderCircle, MessageCircle, Sparkles, X } from 'lucide-react';
import { api } from '../api/client';
import type { SseFrame } from '../api/sse';

export interface GenesisData {
  id: string;
  title: string;
  premise: string;
  style: string;
  cycle: 'A' | 'B';
  agencyLock: boolean;
  strictEngine: boolean;
  seedPath: string;
  seedName: string;
  seedType: string;
  bibleText?: string;
  bibleFileName?: string;
}

const initial: GenesisData = {
  id: '',
  title: '',
  premise: '',
  style: '',
  cycle: 'A',
  agencyLock: false,
  strictEngine: true,
  seedPath: '',
  seedName: '',
  seedType: 'md',
};

const STEP_KEYS = ['splitting_bible', 'ingesting_canon', 'synthesizing_intent', 'committing_genesis'] as const;
const STEP_LABELS = ['Prepare & Split', 'Extract Canon', 'Author Intent', 'Git Commit'] as const;

export function GenesisModal({
  onClose,
  onIgnite,
}: {
  onClose: () => void;
  onIgnite: (data: GenesisData, signal: AbortSignal, onEvent: (frame: SseFrame) => void) => Promise<void>;
}) {
  const [form, setForm] = useState(initial);
  const [mode, setMode] = useState<'prompt' | 'bible'>('prompt');
  const [brainstorm, setBrainstorm] = useState(false);
  const [message, setMessage] = useState('');
  const [reply, setReply] = useState('');
  const [turns, setTurns] = useState(0);
  const [busy, setBusy] = useState(false);
  const [igniting, setIgniting] = useState(false);
  const [showConsole, setShowConsole] = useState(false);
  const [error, setError] = useState('');
  const [phase, setPhase] = useState('');
  const [activity, setActivity] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [intent, setIntent] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const set = <K extends keyof GenesisData>(key: K, value: GenesisData[K]) =>
    setForm((v) => ({ ...v, [key]: value }));

  const hasBible = form.seedType === 'md' && Boolean(form.bibleText?.trim() || form.seedPath.trim());

  const readBible = (file?: File) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.md')) {
      setError('Choose a Markdown Story Bible (.md) file.');
      return;
    }
    const reader = new FileReader();
    setBusy(true);
    setError('');
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      setForm((current) => ({
        ...current,
        bibleText: content,
        bibleFileName: file.name,
        seedName: 'story_bible',
        seedType: 'md',
        seedPath: '',
        id:
          current.id ||
          (content.match(/^#\s+(.+)$/m)?.[1]?.trim() || file.name.replace(/\.md$/i, ''))
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, ''),
      }));
      setBusy(false);
    };
    reader.onerror = () => {
      setError(`Could not read ${file.name}.`);
      setBusy(false);
    };
    reader.readAsText(file);
  };

  const ask = async () => {
    if (!message.trim() || turns >= 4) return;
    setBusy(true);
    setError('');
    try {
      const storyId =
        form.id ||
        form.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') ||
        'new-story';
      const result = await api.brainstorm(storyId, message);
      setReply(result.reply);
      setTurns(turns + 1);
      setMessage('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const ignite = async () => {
    const abort = new AbortController();
    abortRef.current = abort;
    setIgniting(true);
    setShowConsole(true);
    setError('');
    setPhase('');
    setActivity([]);
    setFiles([]);
    setIntent('');
    try {
      await onIgnite(form, abort.signal, (frame) => {
        const data = frame.data as Record<string, unknown>;
        if (frame.event === 'phase') setPhase(String(data.phase ?? ''));
        if (frame.event === 'token') setIntent((v) => v + String(data.token ?? ''));
        if (frame.event === 'error') {
          const errMsg = String(data.message ?? 'Ignition failed');
          const prefix = [data.code, data.phase].filter(Boolean).join(' · ');
          setError(prefix ? `[${prefix}] ${errMsg}` : errMsg);
        }
        if (frame.event === 'progress') {
          const step = Number(data.step ?? 0);
          const kind = String(data.type ?? '');
          const lint = String(data.lintStatus ?? '');
          const summary = String(data.summary ?? data.snippet ?? '');
          const line =
            kind === 'step_start'
              ? `Slot 2 step ${step}/${data.maxSteps}`
              : kind === 'step_done'
                ? `Step ${step}: cache ${data.cache_n ?? 0} · prompt ${data.prompt_n ?? 0} · ${data.latencyMs ?? 0} ms`
                : kind === 'tool_call'
                  ? `Step ${step}: ${data.tool ?? 'tool'} → ${summary}`
                  : `Step ${step}: ${summary || data.tool || 'Tool complete'}${lint ? ` → LINT ${lint}` : ''}`;
          setActivity((v) => [...v.slice(-39), line]);
          const changed = Array.isArray(data.changedFiles) ? data.changedFiles.map(String) : [];
          if (changed.length) {
            setFiles((v) => [...new Set([...v, ...changed.map((file) => (lint ? `${file} [LINT ${lint}]` : file))])]);
          }
        }
        if (frame.event === 'ready') {
          setIgniting(false);
          setShowConsole(false);
          abortRef.current = null;
        }
      });
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        setError((e as Error).message);
      } else {
        setActivity((v) => [...v, 'Ignition cancelled.']);
      }
      setIgniting(false);
      abortRef.current = null;
    } finally {
      setIgniting(false);
      abortRef.current = null;
    }
  };

  const activeStepIdx = STEP_KEYS.indexOf(phase as (typeof STEP_KEYS)[number]);

  return (
    <div className="modal-scrim" role="presentation">
      <section className="genesis-modal" role="dialog" aria-modal="true" aria-labelledby="genesis-title">
        <div className="modal-top">
          <div className="modal-mark"><BookOpen size={18} /></div>
          <button
            className="icon-button"
            onClick={() => {
              if (igniting) abortRef.current?.abort();
              onClose();
            }}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <div className="modal-intro">
          <div className="eyebrow">SESSION ZERO · BEGIN WITH A SEED</div>
          <h1 id="genesis-title">Every story starts<br />somewhere.</h1>
          <p>
            {showConsole
              ? 'Preparing your archive and drafting initial canon.'
              : 'Set the first few coordinates. The world will find its shape as you write.'}
          </p>
        </div>

        {showConsole ? (
          <section className="ignition-console" aria-live="polite">
            <header>
              <strong>Live ignition</strong>
              <span>{phase.replaceAll('_', ' ') || 'Preparing'}</span>
              {igniting ? (
                <button className="text-button" onClick={() => abortRef.current?.abort()}>
                  Cancel
                </button>
              ) : (
                <button
                  className="text-button"
                  onClick={() => {
                    setShowConsole(false);
                    setError('');
                  }}
                >
                  <ArrowLeft size={14} /> Back to Edit
                </button>
              )}
            </header>

            <ol className="ignition-steps">
              {STEP_LABELS.map((label, i) => {
                const cls =
                  activeStepIdx === i ? 'active' : activeStepIdx > i ? 'done' : '';
                return (
                  <li className={cls} key={label}>
                    {i + 1}. {label}
                  </li>
                );
              })}
            </ol>

            {files.length > 0 && (
              <div className="ignition-chips">
                {files.map((file) => (
                  <span
                    className={
                      file.includes('[LINT ERR]')
                        ? 'lint-error'
                        : file.includes('[LINT OK]')
                          ? 'lint-ok'
                          : ''
                    }
                    key={file}
                  >
                    {file}
                  </span>
                ))}
              </div>
            )}

            <div className="ignition-log">
              {activity.map((line, i) => (
                <div key={`${i}-${line}`}>{line}</div>
              ))}
              {!activity.length && <div>Preparing archive tools…</div>}
            </div>

            {(phase === 'synthesizing_intent' || intent.length > 0) && (
              <pre className="intent-preview">{intent || 'Author Intent is being drafted…'}</pre>
            )}

            {error && (
              <div className="ignition-error-box" role="alert">
                {error}
              </div>
            )}
          </section>
        ) : (
          <>
            <div role="tablist" aria-label="Story creation mode">
              <button role="tab" aria-selected={mode === 'prompt'} onClick={() => setMode('prompt')}>
                From Prompt
              </button>
              <button role="tab" aria-selected={mode === 'bible'} onClick={() => setMode('bible')}>
                From Story Bible
              </button>
            </div>

            <div className={`form-grid ${mode === 'bible' ? 'single-col' : ''}`}>
              <label>
                Story ID
                <input
                  value={form.id}
                  onChange={(e) => set('id', e.target.value)}
                  placeholder="e.g. winter-at-the-lake"
                />
              </label>
              {mode === 'prompt' && (
                <label>
                  Title
                  <input
                    value={form.title}
                    onChange={(e) => set('title', e.target.value)}
                    placeholder="A working title"
                  />
                </label>
              )}
            </div>

            {mode === 'bible' ? (
              <>
                <label>
                  Story Bible (.md)
                  <input
                    type="file"
                    accept=".md,text/markdown"
                    onChange={(e) => readBible(e.currentTarget.files?.[0])}
                  />
                </label>
                <label>
                  Or paste a Markdown file or folder path
                  <input
                    value={form.seedPath}
                    onChange={(e) => {
                      set('seedPath', e.target.value);
                      set('seedType', 'md');
                      set('seedName', 'story_bible');
                    }}
                  />
                </label>
                {form.bibleFileName && <small className="upload-ready">Ready: {form.bibleFileName}</small>}
                <label>
                  Focus or Twist (optional)
                  <textarea
                    value={form.premise}
                    onChange={(e) => set('premise', e.target.value)}
                    rows={3}
                  />
                </label>
                <label>
                  Preferred Cycle (A | B)
                  <select
                    value={form.cycle}
                    onChange={(e) => set('cycle', e.target.value as 'A' | 'B')}
                  >
                    <option value="A">A</option>
                    <option value="B">B</option>
                  </select>
                </label>
              </>
            ) : (
              <>
                <label>
                  Premise pitch
                  <textarea
                    value={form.premise}
                    onChange={(e) => set('premise', e.target.value)}
                    placeholder="A lighthouse keeper receives a letter from someone who disappeared twenty years ago…"
                    rows={3}
                  />
                </label>
                <label>
                  Style notes
                  <textarea
                    value={form.style}
                    onChange={(e) => set('style', e.target.value)}
                    rows={2}
                  />
                </label>
              </>
            )}

            <button className="brainstorm-toggle" onClick={() => setBrainstorm(!brainstorm)}>
              <MessageCircle size={15} /> Brainstorm with Slot 1
              <span>Optional · up to 4 turns</span>
              <ArrowRight size={14} />
            </button>

            {brainstorm && (
              <div className="brainstorm-box">
                {reply && <p className="brainstorm-reply">{reply}</p>}
                <div className="brainstorm-entry">
                  <input
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void ask()}
                    placeholder="Talk through the premise…"
                  />
                  <button disabled={busy || turns >= 4} onClick={() => void ask()}>
                    {busy ? <LoaderCircle className="spin" size={15} /> : <ArrowRight size={15} />}
                  </button>
                </div>
                <small>{turns}/4 turns</small>
              </div>
            )}

            {error && <p className="error-message">{error}</p>}

            <div className="modal-actions">
              <button className="text-button" onClick={onClose}>
                <ArrowLeft size={15} /> Back
              </button>
              <button
                className="primary-button"
                disabled={busy || igniting || (mode === 'bible' ? !hasBible : !form.premise.trim())}
                onClick={() => void ignite()}
              >
                <Sparkles size={16} />
                {mode === 'bible' ? 'Ignite From Bible' : 'Ignite story'}
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
