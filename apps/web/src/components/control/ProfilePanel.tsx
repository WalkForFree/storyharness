import { useEffect, useMemo, useState } from 'react';
import { BookmarkPlus, RotateCcw, Save, SlidersHorizontal, X } from 'lucide-react';
import type { NarrativeProfile, NarrativeProfilePreset } from '@story-harness/shared';
import type { StoryState } from '../../api/client';
import { useWorkspace } from '../../store';

type ProfileDraft = Partial<NarrativeProfile>;

function draftFrom(profile?: Partial<NarrativeProfile>): ProfileDraft {
  return {
    delivery_scope: profile?.delivery_scope ?? '',
    agency_lock: profile?.agency_lock ?? false,
    strict_engine_authority: profile?.strict_engine_authority ?? false,
    preDisplayVerify: profile?.preDisplayVerify,
    preferred_cycle: profile?.preferred_cycle ?? 'A',
    style_notes: profile?.style_notes ?? '',
    beat_queue_max: profile?.beat_queue_max ?? 3,
    chapter_markers: profile?.chapter_markers ?? false,
  };
}

function matchesPreset(draft: ProfileDraft, preset: NarrativeProfilePreset): boolean {
  const p = preset.profile;
  return (
    draft.preferred_cycle === p.preferred_cycle &&
    draft.delivery_scope === p.delivery_scope &&
    (draft.beat_queue_max ?? 3) === (p.beat_queue_max ?? 3) &&
    Boolean(draft.chapter_markers) === Boolean(p.chapter_markers) &&
    Boolean(draft.agency_lock) === Boolean(p.agency_lock) &&
    Boolean(draft.strict_engine_authority) === Boolean(p.strict_engine_authority)
  );
}

export function ProfilePanel({ storyId, state }: { storyId: string; state: StoryState }) {
  const updateNarrativeProfile = useWorkspace((store) => store.updateNarrativeProfile);
  const narrativePresets = useWorkspace((store) => store.narrativePresets);
  const loadNarrativePresets = useWorkspace((store) => store.loadNarrativePresets);
  const saveNarrativePreset = useWorkspace((store) => store.saveNarrativePreset);
  const deleteNarrativePreset = useWorkspace((store) => store.deleteNarrativePreset);
  const serverProfile = state.narrative_profile;
  const [draft, setDraft] = useState<ProfileDraft>(() => draftFrom(serverProfile));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [savePresetOpen, setSavePresetOpen] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [presetDesc, setPresetDesc] = useState('');
  const [presetBusy, setPresetBusy] = useState(false);
  const [presetError, setPresetError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const baseline = useMemo(() => JSON.stringify(draftFrom(serverProfile)), [serverProfile, storyId]);
  const dirty = JSON.stringify(draft) !== baseline;

  useEffect(() => {
    void loadNarrativePresets();
  }, [loadNarrativePresets]);

  useEffect(() => {
    setDraft(draftFrom(serverProfile));
    // Keyed on the values, not the object: live refreshes must not discard unsaved edits.
  }, [storyId, baseline]);

  useEffect(() => {
    setError('');
    setSaved(false);
    setSavePresetOpen(false);
    setPresetError('');
    setConfirmDeleteId(null);
  }, [storyId]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 2500);
    return () => window.clearTimeout(timer);
  }, [saved]);

  const set = <K extends keyof NarrativeProfile>(key: K, value: NarrativeProfile[K] | undefined) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const applyPreset = (preset: NarrativeProfilePreset) => {
    setDraft((current) => ({
      ...current,
      delivery_scope: preset.profile.delivery_scope,
      preferred_cycle: preset.profile.preferred_cycle,
      beat_queue_max: preset.profile.beat_queue_max ?? 3,
      chapter_markers: preset.profile.chapter_markers ?? false,
      agency_lock: preset.profile.agency_lock,
      strict_engine_authority: preset.profile.strict_engine_authority,
    }));
  };

  const clampQueueMax = (value: number) => Math.max(1, Math.min(12, Math.floor(value)));

  const save = async () => {
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      await updateNarrativeProfile(draft);
      setSaved(true);
    } catch (saveError) {
      setError((saveError as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleSavePreset = async () => {
    const label = presetName.trim();
    if (!label) {
      setPresetError('Preset name is required.');
      return;
    }
    setPresetBusy(true);
    setPresetError('');
    try {
      await saveNarrativePreset({
        label,
        ...(presetDesc.trim() ? { description: presetDesc.trim() } : {}),
        profile: {
          delivery_scope: draft.delivery_scope?.trim() || 'Long-form narrative',
          agency_lock: Boolean(draft.agency_lock),
          strict_engine_authority: Boolean(draft.strict_engine_authority),
          ...(draft.preDisplayVerify !== undefined ? { preDisplayVerify: draft.preDisplayVerify } : {}),
          preferred_cycle: draft.preferred_cycle ?? 'A',
          ...(draft.style_notes?.trim() ? { style_notes: draft.style_notes.trim() } : {}),
          beat_queue_max: draft.beat_queue_max ?? 3,
          chapter_markers: Boolean(draft.chapter_markers),
        },
      });
      setSavePresetOpen(false);
      setPresetName('');
      setPresetDesc('');
    } catch (saveError) {
      setPresetError((saveError as Error).message);
    } finally {
      setPresetBusy(false);
    }
  };

  const handleDeletePreset = async (id: string) => {
    setPresetBusy(true);
    setPresetError('');
    try {
      await deleteNarrativePreset(id);
      setConfirmDeleteId(null);
    } catch (delError) {
      setPresetError((delError as Error).message);
    } finally {
      setPresetBusy(false);
    }
  };

  const freehand = state.execution_mode === 'freehand_single';
  const cycleB = draft.preferred_cycle === 'B';
  const queueDimmed = freehand || cycleB;
  const strict = Boolean(draft.strict_engine_authority);
  const preDisplayOn = strict || draft.preDisplayVerify === true;
  const matchedPreset = narrativePresets.find((preset) => matchesPreset(draft, preset));
  const queueMax = draft.beat_queue_max ?? 3;

  return (
    <section className="profile-editor">
      <header className="profile-editor-head">
        <div className="profile-editor-heading">
          <div className="profile-editor-title"><SlidersHorizontal size={14} /><h3>Narrative Profile</h3></div>
          {(state.execution_mode || state.model_profile_name) && (
            <div className="profile-editor-meta">
              {freehand ? 'FreeHand' : state.execution_mode === 'split_slots' ? 'Split Slots' : null}
              {state.execution_mode && state.model_profile_name ? ' · ' : ''}{state.model_profile_name}
            </div>
          )}
        </div>
        {dirty && <span className="profile-save-state dirty">Unsaved</span>}
        {!dirty && saved && <span className="profile-save-state saved">Saved</span>}
      </header>

      <div className="profile-editor-body">
        <section className="profile-editor-section">
          <div className="profile-section-head-row">
            <h4 className="profile-editor-section-label">PRESET</h4>
            <div className="profile-section-head-actions">
              {!matchedPreset && <span className="profile-preset-custom">Custom</span>}
              <button
                type="button"
                className="profile-save-preset-trigger"
                disabled={saving || presetBusy}
                onClick={() => { setPresetError(''); setSavePresetOpen((v) => !v); }}
              >
                <BookmarkPlus size={12} /> Save as Preset
              </button>
            </div>
          </div>
          <div className="profile-preset-bar" role="group" aria-label="Narrative profile presets">
            {narrativePresets.map((preset) => {
              const active = matchedPreset?.id === preset.id;
              const confirmingDelete = confirmDeleteId === preset.id;
              return (
                <div key={preset.id} className={`profile-preset-chip-wrap${active ? ' active' : ''}`}>
                  <button
                    type="button"
                    className={`profile-preset-chip${active ? ' active' : ''}`}
                    aria-pressed={active}
                    disabled={saving || presetBusy}
                    title={preset.description}
                    onClick={() => applyPreset(preset)}
                  >
                    {preset.label}
                  </button>
                  {!preset.builtIn && !confirmingDelete && (
                    <button
                      type="button"
                      className="profile-preset-delete"
                      aria-label={`Delete preset ${preset.label}`}
                      disabled={saving || presetBusy}
                      onClick={() => { setPresetError(''); setConfirmDeleteId(preset.id); }}
                    >
                      <X size={11} />
                    </button>
                  )}
                  {!preset.builtIn && confirmingDelete && (
                    <span className="profile-preset-confirm">
                      <button
                        type="button"
                        className="profile-preset-confirm-del"
                        disabled={presetBusy}
                        onClick={() => void handleDeletePreset(preset.id)}
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        className="profile-preset-confirm-cancel"
                        disabled={presetBusy}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Cancel
                      </button>
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {savePresetOpen && (
            <div className="profile-save-preset-form">
              <label className="profile-editor-field">
                Name
                <input
                  value={presetName}
                  placeholder="e.g. Noir Mystery"
                  maxLength={60}
                  disabled={presetBusy}
                  onChange={(event) => setPresetName(event.target.value)}
                />
              </label>
              <label className="profile-editor-field">
                Description (optional)
                <input
                  value={presetDesc}
                  placeholder="Short description of pacing and authority"
                  maxLength={200}
                  disabled={presetBusy}
                  onChange={(event) => setPresetDesc(event.target.value)}
                />
              </label>
              <div className="profile-save-preset-actions">
                <button
                  type="button"
                  className="text-button"
                  disabled={presetBusy}
                  onClick={() => { setSavePresetOpen(false); setPresetError(''); }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="primary-button"
                  disabled={presetBusy || !presetName.trim()}
                  onClick={() => void handleSavePreset()}
                >
                  {presetBusy ? 'Saving…' : 'Save Preset'}
                </button>
              </div>
            </div>
          )}
          {presetError && <div className="profile-preset-error" role="alert">{presetError}</div>}
        </section>

        <section className="profile-editor-section">
          <h4 className="profile-editor-section-label">EXECUTION</h4>
          <div className={`profile-cycle-track${freehand ? ' disabled' : ''}`} aria-label="Preferred cycle">
            {(['A', 'B'] as const).map((cycle) => (
              <button key={cycle} type="button" className={draft.preferred_cycle === cycle ? 'active' : ''} aria-pressed={draft.preferred_cycle === cycle} disabled={freehand || saving} onClick={() => set('preferred_cycle', cycle)}>Cycle {cycle}</button>
            ))}
          </div>
          {freehand && <p className="profile-callout">FreeHand single-slot mode runs all turns directly and ignores preferred_cycle.</p>}
          <label className="profile-editor-field">Delivery scope<input value={draft.delivery_scope ?? ''} onChange={(event) => set('delivery_scope', event.target.value)} /></label>
          <div className={`profile-editor-row profile-stepper-row${queueDimmed ? ' profile-toggle-overridden' : ''}`}>
            <div className="profile-editor-row-copy">
              <b>Beat Queue Max</b>
              <small>Max unit beats Slot 1 queues per plan; ignored in FreeHand / Cycle B</small>
            </div>
            <div className="profile-stepper" role="group" aria-label="Beat Queue Max">
              <button
                type="button"
                aria-label="Decrease beat queue max"
                disabled={saving || queueMax <= 1}
                onClick={() => set('beat_queue_max', clampQueueMax(queueMax - 1))}
              >
                −
              </button>
              <input
                type="number"
                min={1}
                max={12}
                aria-label="Beat queue max value"
                disabled={saving}
                value={queueMax}
                onChange={(event) => {
                  const parsed = Number.parseInt(event.target.value, 10);
                  if (Number.isFinite(parsed)) set('beat_queue_max', clampQueueMax(parsed));
                }}
              />
              <button
                type="button"
                aria-label="Increase beat queue max"
                disabled={saving || queueMax >= 12}
                onClick={() => set('beat_queue_max', clampQueueMax(queueMax + 1))}
              >
                +
              </button>
            </div>
          </div>
          <ProfileToggle
            label="Chapter Section Titles"
            description="Allow Slot 1 to mark major beat transitions with chapter titles"
            checked={Boolean(draft.chapter_markers)}
            disabled={saving}
            onChange={(value) => set('chapter_markers', value)}
          />
        </section>

        <section className="profile-editor-section">
          <h4 className="profile-editor-section-label">AUTHORITY &amp; GATES</h4>
          <ProfileToggle label="Agency Lock" description="Prevents the writer from overriding player/user decisions." checked={Boolean(draft.agency_lock)} disabled={saving} onChange={(value) => set('agency_lock', value)} />
          <ProfileToggle label="Strict Engine Authority" description="Requires external engine constraints and always enables the Cycle B pre-display gate." checked={strict} disabled={saving} onChange={(value) => set('strict_engine_authority', value)} />
          <div className={strict ? 'profile-editor-row profile-toggle-overridden' : 'profile-editor-row'}>
            <div className="profile-editor-row-copy"><b>Pre-display Verify</b><small>Runs the Cycle B turn gate before streaming when Agency Lock is on.</small>{strict ? <small>Always active while Strict Engine Authority is enabled</small> : !draft.agency_lock ? <small>Only runs when Agency Lock or Strict Engine Authority is enabled.</small> : null}</div>
            <button type="button" className={`toggle${preDisplayOn ? ' on' : ''}`} role="switch" aria-label="Pre-display Verify" aria-checked={preDisplayOn} disabled={saving || strict} onClick={() => set('preDisplayVerify', !preDisplayOn)}><span /></button>
          </div>
        </section>

        <section className="profile-editor-section">
          <h4 className="profile-editor-section-label">STYLE NOTES</h4>
          <label className="profile-editor-field">Per-story preferences<textarea value={draft.style_notes ?? ''} placeholder="Per-story tone, POV, pacing, or formatting preferences…" onChange={(event) => set('style_notes', event.target.value)} /></label>
        </section>
      </div>

      {error && <div className="control-error profile-error" role="alert">{error}</div>}
      <footer className="profile-editor-footer">
        <button type="button" className="text-button" disabled={!dirty || saving} onClick={() => { setDraft(draftFrom(serverProfile)); setError(''); setSaved(false); }}><RotateCcw size={13} /> Reset</button>
        <button type="button" className="primary-button" disabled={!dirty || saving} onClick={() => void save()}>{saving ? 'Saving…' : <><Save size={13} /> Save Changes</>}</button>
      </footer>
    </section>
  );
}

function ProfileToggle({ label, description, checked, disabled, onChange }: { label: string; description: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void }) {
  return <div className="profile-editor-row"><div className="profile-editor-row-copy"><b>{label}</b><small>{description}</small></div><button type="button" className={`toggle${checked ? ' on' : ''}`} role="switch" aria-label={label} aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}><span /></button></div>;
}
