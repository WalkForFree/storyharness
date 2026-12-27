import { useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowLeft, ArrowRight, BookOpen, Check, Circle, Loader2, LoaderCircle, MessageCircle, Sparkles, X } from 'lucide-react';
import { NARRATIVE_PROFILE_PRESETS, type NarrativeProfilePreset } from '@story-harness/shared';
import { api, storyConflict, type StoryConflict } from '../api/client';
import type { GenesisSseError, SseFrame } from '../api/sse';
import type { StorySummary } from '../api/client';
import { useWorkspace } from '../store';

export interface GenesisData {
  id: string;
  title: string;
  premise: string;
  style: string;
  cycle: 'A' | 'B';
  agencyLock: boolean;
  strictEngine: boolean;
  deliveryScope?: string;
  beatQueueMax?: number;
  chapterMarkers?: boolean;
  presetId?: string;
  seedPath: string;
  seedName: string;
  seedType: string;
  bibleText?: string;
  bibleFileName?: string;
  resume?: boolean;
  saveInputs?: boolean;
  ingestAction?: 'continue' | 'skip';
  extraSteps?: number;
  onConflict?: 'replace';
}

const DEFAULT_PRESET = NARRATIVE_PROFILE_PRESETS[0]!;

const initial: GenesisData = {
  id: '',
  title: '',
  premise: '',
  style: '',
  cycle: DEFAULT_PRESET.profile.preferred_cycle,
  agencyLock: DEFAULT_PRESET.profile.agency_lock,
  strictEngine: DEFAULT_PRESET.profile.strict_engine_authority,
  deliveryScope: DEFAULT_PRESET.profile.delivery_scope,
  beatQueueMax: DEFAULT_PRESET.profile.beat_queue_max ?? 3,
  chapterMarkers: DEFAULT_PRESET.profile.chapter_markers ?? false,
  presetId: DEFAULT_PRESET.id,
  seedPath: '',
  seedName: '',
  seedType: 'md',
};

const STEP_KEYS = ['splitting_bible', 'synthesizing_intent', 'ingesting_canon', 'committing_genesis'] as const;
const STEP_LABELS = ['Prepare & Split', 'Author Intent', 'Extract Canon', 'Git Commit'] as const;

export function GenesisModal({
  onClose,
  onIgnite,
  setupMode = 'create',
  resumeTarget,
  onDiscard,
}: {
  onClose: () => void;
  onIgnite: (data: GenesisData, signal: AbortSignal, onEvent: (frame: SseFrame) => void) => Promise<void>;
  setupMode?: 'create' | 'resume';
  resumeTarget?: StorySummary;
  onDiscard: (id: string) => Promise<void>;
}) {
  const narrativePresets = useWorkspace((s) => s.narrativePresets);
  const loadNarrativePresets = useWorkspace((s) => s.loadNarrativePresets);
  const [form, setForm] = useState(initial);

  useEffect(() => {
    void loadNarrativePresets();
  }, [loadNarrativePresets]);
  const [mode, setMode] = useState<'prompt' | 'bible'>('prompt');
  const [brainstorm, setBrainstorm] = useState(false);
  const [message, setMessage] = useState('');
  const [reply, setReply] = useState('');
  const [turns, setTurns] = useState(0);
  const [busy, setBusy] = useState(false);
  const [igniting, setIgniting] = useState(false);
  const [showConsole, setShowConsole] = useState(false);
  const [error, setError] = useState('');
  const [limitError, setLimitError] = useState<GenesisSseError | null>(null);
  const [phase, setPhase] = useState('');
  const [activity, setActivity] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [intent, setIntent] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const keepRef = useRef(false);
  const [editInputs, setEditInputs] = useState(false);
  const [checkpoints, setCheckpoints] = useState<Record<string, string>>({});
  const [paused, setPaused] = useState(false);
  const [discardConfirm, setDiscardConfirm] = useState(false);
  const [conflict, setConflict] = useState<StoryConflict | null>(null);
  const idInputRef = useRef<HTMLInputElement | null>(null);
  const discardAfterStop = useRef(false);

  useEffect(() => {
    if (setupMode === 'resume' && resumeTarget) {
      setForm((current) => ({ ...current, id: resumeTarget.id, premise: resumeTarget.premisePreview ?? '' }));
      setError(resumeTarget.lastError ?? '');
      setLimitError(resumeTarget.lastCode === 'SLOT2_MAX_STEPS' || resumeTarget.lastCode === 'SLOT2_MAX_DURATION'
        ? { code: resumeTarget.lastCode, message: resumeTarget.lastError, phase: resumeTarget.lastPhase, recoverable: true }
        : null);
      setCheckpoints({ repo: resumeTarget.checkpoints.repo ? 'skipped' : 'pending', archives: resumeTarget.checkpoints.archives ? 'skipped' : 'pending', entities: resumeTarget.checkpoints.entities ? 'skipped' : 'pending', intent: resumeTarget.checkpoints.authorIntent ? 'skipped' : 'pending', unit_00: resumeTarget.checkpoints.unit00 ? 'done' : 'pending' });
      if ((resumeTarget.lastCode === 'SLOT2_MAX_STEPS' || resumeTarget.lastCode === 'SLOT2_MAX_DURATION') && resumeTarget.lastPhase === 'ingesting_canon') setCheckpoints((current) => ({ ...current, entities: 'paused' }));
    }
  }, [setupMode, resumeTarget]);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [activity, intent]);

  const set = <K extends keyof GenesisData>(key: K, value: GenesisData[K]) =>
    setForm((v) => ({ ...v, [key]: value }));

  const applyPreset = (preset: NarrativeProfilePreset) => {
    setForm((v) => ({
      ...v,
      presetId: preset.id,
      deliveryScope: preset.profile.delivery_scope,
      cycle: preset.profile.preferred_cycle,
      agencyLock: preset.profile.agency_lock,
      strictEngine: preset.profile.strict_engine_authority,
      beatQueueMax: preset.profile.beat_queue_max ?? 3,
      chapterMarkers: preset.profile.chapter_markers ?? false,
    }));
  };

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

  const rename = () => {
    setConflict(null);
    idInputRef.current?.focus();
    idInputRef.current?.select();
  };

  const ignite = async (recovery?: { ingestAction: 'continue' | 'skip'; extraSteps?: number }, onConflict?: 'replace') => {
    setConflict(null);
    keepRef.current = false;
    setPaused(false);
    const abort = new AbortController();
    abortRef.current = abort;
    setIgniting(true);
    setShowConsole(true);
    setError('');
    setLimitError(null);
    setPhase('');
    setActivity([]);
    setFiles([]);
    setIntent('');
    try {
      await onIgnite({ ...form, resume: setupMode === 'resume' || !!recovery, saveInputs: setupMode === 'resume' && editInputs, ...recovery, onConflict }, abort.signal, (frame) => {
        const data = frame.data as Record<string, unknown>;
        if (frame.event === 'phase') setPhase(String(data.phase ?? ''));
        if (frame.event === 'phase' && typeof data.step === 'string' && typeof data.status === 'string') setCheckpoints((current) => ({ ...current, [data.step as string]: data.status as string }));
        if (frame.event === 'token') setIntent((v) => v + String(data.token ?? ''));
        if (frame.event === 'error') {
          const typedError = data as GenesisSseError;
          if (typedError.recoverable && (typedError.code === 'SLOT2_MAX_STEPS' || typedError.code === 'SLOT2_MAX_DURATION')) {
            setLimitError(typedError);
            if (typedError.phase === 'ingesting_canon') setCheckpoints((current) => ({ ...current, entities: 'paused' }));
          }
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
      if (discardAfterStop.current) {
        discardAfterStop.current = false;
        await onDiscard(form.id);
        onClose();
        return;
      }
    } catch (e) {
      if (discardAfterStop.current) {
        discardAfterStop.current = false;
        try { await onDiscard(form.id); onClose(); return; }
        catch (discardError) { setError((discardError as Error).message); }
      }
      const taken = storyConflict(e);
      if (taken) {
        // Nothing was created or changed: return to the form and let the reader choose.
        setShowConsole(false);
        setConflict(taken);
      } else if ((e as Error).name !== 'AbortError') {
        setError((e as Error).message);
      } else {
        setPaused(keepRef.current);
        setError(keepRef.current ? 'Paused by user' : '');
        setActivity((v) => [...v, keepRef.current ? 'Setup paused and saved for resume.' : 'Ignition cancelled.']);
      }
      setIgniting(false);
      abortRef.current = null;
    } finally {
      setIgniting(false);
      abortRef.current = null;
    }
  };

  const discard = async () => {
    if (!discardConfirm) { setDiscardConfirm(true); return; }
    if (igniting) { discardAfterStop.current = true; keepRef.current = false; abortRef.current?.abort(); return; }
    try { await onDiscard(form.id); onClose(); } catch (e) { setError((e as Error).message); setDiscardConfirm(false); }
  };

  const activeStepIdx = STEP_KEYS.indexOf(phase as (typeof STEP_KEYS)[number]);
  const activeLimitCode = limitError?.code ?? (!igniting ? resumeTarget?.lastCode : undefined);
  const activeLimitPhase = limitError?.phase ?? resumeTarget?.lastPhase;
  const isLimitPause = activeLimitPhase === 'ingesting_canon' && (activeLimitCode === 'SLOT2_MAX_STEPS' || activeLimitCode === 'SLOT2_MAX_DURATION');
  const maxSteps = (limitError?.maxSteps ?? Number(resumeTarget?.lastError?.match(/maxSteps\s*\((\d+)\)/i)?.[1])) || 25;
  const maxDurationMs = (limitError?.maxDurationMs ?? Number(resumeTarget?.lastError?.match(/maxDurationMs\s*\((\d+)\)/i)?.[1])) || undefined;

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
          <h1 id="genesis-title">{setupMode === 'resume' ? 'Resume Story Setup' : 'Every story starts somewhere.'}</h1>
          {setupMode === 'resume' && <code className="resume-id">{resumeTarget?.id}</code>}
          <p>
            {showConsole
              ? 'Preparing your archive and drafting initial canon.'
              : 'Set the first few coordinates. The world will find its shape as you write.'}
          </p>
        </div>

        {isLimitPause && !igniting && <div className="resume-error limit-warning" role="status"><strong>{activeLimitCode === 'SLOT2_MAX_STEPS' ? `Ingestion hit the step limit (${maxSteps} steps)` : `Ingestion hit the time limit${maxDurationMs ? ` (${Math.round(maxDurationMs / 1000)} seconds)` : ''}`}</strong><p>Partial canon files written so far are safely saved on disk. You can give Slot 2 another pass to finish, or skip remaining ingestion and continue to Author Intent.</p><div className="modal-actions genesis-footer limit-recovery-actions"><button className="secondary-button" onClick={() => void ignite({ ingestAction: 'skip' })}>Skip Remaining</button><span/><button className="primary-button" onClick={() => void ignite({ ingestAction: 'continue', extraSteps: 25 })}><Sparkles size={14}/> Continue (+25 steps)</button></div></div>}
        {setupMode === 'resume' && error && !igniting && !isLimitPause && <div className="resume-error">{resumeTarget?.lastPhase && `Failed during ${resumeTarget.lastPhase}\n`}{error}</div>}
        {(setupMode === 'resume' || showConsole) && <div className="resume-checklist">{(['repo', 'archives', 'intent', 'entities', 'unit_00'] as const).map((step) => { const labels: Record<string, string> = { repo: 'Repository', archives: 'Archives', entities: 'Entities', intent: 'Author Intent', unit_00: 'Initial Commit (unit_00)' }; const status = checkpoints[step] ?? 'pending'; const rowClass = status === 'done' || status === 'skipped' ? 'done' : status === 'running' ? 'active' : status === 'failed' ? 'error' : status === 'paused' ? 'paused' : ''; const statusLabel = status === 'paused' ? 'Paused · Limit hit' : status === 'skipped' ? 'Cached' : status; return <div className={`resume-row ${rowClass}`} key={step}>{status === 'running' ? <Loader2 className="spin" size={15}/> : status === 'failed' || status === 'paused' ? <AlertCircle size={15}/> : status === 'done' || status === 'skipped' ? <Check size={15}/> : <Circle size={14}/>}<span>{labels[step]}</span>{status !== 'pending' && <small>{statusLabel}</small>}</div>; })}</div>}
        {showConsole ? (
          <section className="ignition-console" aria-live="polite">
            <header>
              <strong>{paused ? 'Setup paused' : 'Live ignition'}</strong>
              <span>{phase.replaceAll('_', ' ') || 'Preparing'}</span>
              {igniting ? (
                <><button className="text-button" onClick={() => { keepRef.current = true; abortRef.current?.abort(); }}>Stop & Keep</button><button className="text-button" onClick={() => void discard()}>{discardConfirm ? 'Confirm Discard' : 'Discard Draft'}</button></>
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
              {!igniting && <button className="text-button" onClick={() => void discard()}>{discardConfirm ? 'Confirm Discard' : 'Discard Draft'}</button>}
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

            <div className="ignition-log" ref={logRef}>
              {activity.map((line, i) => (
                <div key={`${i}-${line}`}>{line}</div>
              ))}
              {!activity.length && <div>Preparing archive tools…</div>}
            </div>

            {(phase === 'synthesizing_intent' || intent.length > 0) && (
              <pre className="intent-preview">{intent || 'Author Intent is being drafted…'}</pre>
            )}

            {error && !isLimitPause && (
              <div className="ignition-error-box" role="alert">
                {error}
              </div>
            )}
          </section>
        ) : setupMode === 'resume' && !editInputs ? (
          <div className="resume-idle"><p className="draft-preview">{resumeTarget?.premisePreview || 'Saved setup is ready to resume.'}</p><button className="text-button" onClick={() => setEditInputs(true)}>Edit saved premise / inputs</button><div className="modal-actions genesis-footer"><button className="text-button" onClick={() => void discard()}>{discardConfirm ? 'Confirm Discard' : 'Discard Draft'}</button><span/><button className="text-button" onClick={onClose}>Close</button>{!isLimitPause && <button className="primary-button" onClick={() => void ignite()}><Sparkles size={15}/> Resume Setup</button>}</div></div>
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

            {setupMode === 'create' && (
              <div className="genesis-presets">
                <span className="genesis-presets-label">USE CASE PRESET</span>
                <div className="profile-preset-bar" role="group" aria-label="Use case presets">
                  {narrativePresets.map((preset) => {
                    const active = form.presetId === preset.id;
                    return (
                      <div key={preset.id} className={`profile-preset-chip-wrap${active ? ' active' : ''}`}>
                        <button
                          type="button"
                          className={`profile-preset-chip${active ? ' active' : ''}`}
                          aria-pressed={active}
                          title={preset.description}
                          onClick={() => applyPreset(preset)}
                        >
                          {preset.label}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className={`form-grid ${mode === 'bible' ? 'single-col' : ''}`}>
              <label>
                Story ID
                <input
                  ref={idInputRef}
                  value={form.id}
                  onChange={(e) => { setConflict(null); set('id', e.target.value); }}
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

            {conflict && (
              <div className="resume-error limit-warning" role="alert">
                <strong>A story with the ID “{conflict.storyId}” already exists</strong>
                <p>
                  {conflict.status === 'ready' ? `It has ${conflict.unitCount} committed unit${conflict.unitCount === 1 ? '' : 's'}.` : 'Its setup is unfinished.'}{' '}
                  Choose another ID, or permanently delete it and start over. Deleting cannot be undone.
                </p>
                <div className="modal-actions genesis-footer limit-recovery-actions">
                  <button className="secondary-button" onClick={rename}>Rename</button>
                  <span />
                  <button className="secondary-button" onClick={() => void ignite(undefined, 'replace')}>Delete and replace</button>
                </div>
              </div>
            )}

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
                {setupMode === 'resume' ? 'Retry / Resume' : mode === 'bible' ? 'Ignite From Bible' : 'Create Story'}
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
