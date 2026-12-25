import { useEffect, useMemo, useState } from 'react';
import { RotateCcw, Save, SlidersHorizontal } from 'lucide-react';
import type { NarrativeProfile } from '@story-harness/shared';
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
  };
}

export function ProfilePanel({ storyId, state }: { storyId: string; state: StoryState }) {
  const updateNarrativeProfile = useWorkspace((store) => store.updateNarrativeProfile);
  const serverProfile = state.narrative_profile;
  const [draft, setDraft] = useState<ProfileDraft>(() => draftFrom(serverProfile));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const baseline = useMemo(() => JSON.stringify(draftFrom(serverProfile)), [serverProfile, storyId]);
  const dirty = JSON.stringify(draft) !== baseline;

  useEffect(() => {
    setDraft(draftFrom(serverProfile));
  }, [storyId, serverProfile]);

  useEffect(() => {
    setError('');
    setSaved(false);
  }, [storyId]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 2500);
    return () => window.clearTimeout(timer);
  }, [saved]);

  const set = <K extends keyof NarrativeProfile>(key: K, value: NarrativeProfile[K] | undefined) =>
    setDraft((current) => ({ ...current, [key]: value }));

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

  const freehand = state.execution_mode === 'freehand_single';
  const strict = Boolean(draft.strict_engine_authority);
  const preDisplayOn = strict || draft.preDisplayVerify === true;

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
          <h4 className="profile-editor-section-label">EXECUTION</h4>
          <div className={`profile-cycle-track${freehand ? ' disabled' : ''}`} aria-label="Preferred cycle">
            {(['A', 'B'] as const).map((cycle) => (
              <button key={cycle} type="button" className={draft.preferred_cycle === cycle ? 'active' : ''} aria-pressed={draft.preferred_cycle === cycle} disabled={freehand || saving} onClick={() => set('preferred_cycle', cycle)}>Cycle {cycle}</button>
            ))}
          </div>
          {freehand && <p className="profile-callout">FreeHand single-slot mode runs all turns directly and ignores preferred_cycle.</p>}
          <label className="profile-editor-field">Delivery scope<input value={draft.delivery_scope ?? ''} onChange={(event) => set('delivery_scope', event.target.value)} /></label>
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
