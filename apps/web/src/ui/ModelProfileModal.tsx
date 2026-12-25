import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { ModelProfileSchema, type ModelProfile } from '@story-harness/shared';
import YAML from 'yaml';
import { useWorkspace } from '../store';

type Tab = 'form' | 'yaml';
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const emptyProfile: ModelProfile = { execution_mode: 'split_slots', tools: ['bash', 'str_replace'], include_layout_examples: true, reasoning: { slot0_enable_thinking: false, slot1_tool_budget_tokens: 128, slot1_non_tool_enable_thinking: false, slot2_tool_budget_tokens: 128, budget_message: '\n\nI have enough to act now.\n' }, samplers: {}, ratios: { desk_showrunner_ratio: .15, desk_stage_ratio: .05, rolling_prose_ratio: .15, compaction_warn_ratio: .75 }, safety: { default_timeout_s: 30, max_timeout_s: 300, safety_max_steps: 25, fallback_n_ctx: 24576 } };

/** Reasoning budget input: -1 = unrestricted, 0 = off, > 0 = cap. Keeps a text draft so "-1" can be typed. */
export function BudgetField({ label, value, fallback, onChange }: { label: string; value: number; fallback: number; onChange: (value: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [lastCap, setLastCap] = useState(value > 0 ? value : fallback);
  const unrestricted = value === -1;
  const commit = (next: number) => { if (next > 0) setLastCap(next); onChange(next); };
  return <div className="mp-budget">
    <label>{label}<input type="number" min="-1" step="1" disabled={unrestricted} value={draft ?? value} onChange={(e) => { setDraft(e.target.value); const next = Number(e.target.value); if (e.target.value !== '' && Number.isInteger(next) && next >= -1) commit(next); }} onBlur={() => setDraft(null)}/></label>
    <div className="mp-toggle-row" title="Uses the model/server's native default reasoning without harness caps or overrides."><button type="button" className={`toggle${unrestricted ? ' on' : ''}`} role="switch" aria-label={`${label}: unrestricted`} aria-checked={unrestricted} onClick={() => { setDraft(null); commit(unrestricted ? lastCap : -1); }}><span /></button><span>Unrestricted</span></div>
  </div>;
}

export function ModelProfileModal() {
  const open = useWorkspace((s) => s.modelProfileModalOpen);
  const close = useWorkspace((s) => s.closeModelProfileModal);
  const profiles = useWorkspace((s) => s.profiles);
  const active = useWorkspace((s) => s.activeProfileFile);
  const save = useWorkspace((s) => s.saveModelProfile);
  const activate = useWorkspace((s) => s.selectActiveProfile);
  const error = useWorkspace((s) => s.profilesError);
  const notice = useWorkspace((s) => s.profileNotice);
  const [selected, setSelected] = useState('');
  const [profile, setProfile] = useState<ModelProfile>(emptyProfile);
  const [baseline, setBaseline] = useState('');
  const [baselineRaw, setBaselineRaw] = useState('');
  const [raw, setRaw] = useState('');
  const [tab, setTab] = useState<Tab>('form');
  const [switchTarget, setSwitchTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState('');
  const [saved, setSaved] = useState(false);
  const entry = profiles.find((item) => item.file === selected);
  useEffect(() => {
    if (open) return;
    // Drop the draft on close so the next open starts from the stored profile.
    setSelected(''); setSwitchTarget(''); setLocalError(''); setSaved(false);
  }, [open]);
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 2500);
    return () => window.clearTimeout(timer);
  }, [saved]);
  const cleanProfile = useMemo(() => JSON.stringify(profile), [profile]);
  const dirty = tab === 'yaml' ? raw !== baselineRaw : cleanProfile !== baseline;
  useEffect(() => { if (open && profiles.length && !profiles.some((item) => item.file === selected)) choose(profiles.find((p) => p.file === active) ?? profiles[0]); }, [open, profiles, active, selected]);
  if (!open) return null;
  const reasoning = profile.reasoning;
  const budget = (label: string, key: string, value: number, fallback: number) => <BudgetField key={`${selected}:${key}`} label={label} value={value} fallback={fallback} onChange={(next) => updateNested('reasoning', key, next)}/>;
  function choose(item: (typeof profiles)[number]) {
    setSelected(item.file); const next = item.profile ?? emptyProfile; setProfile(clone(next)); setRaw(item.rawYaml); setBaseline(JSON.stringify(next)); setBaselineRaw(item.rawYaml); setTab(item.error ? 'yaml' : 'form'); setSwitchTarget(''); setLocalError(''); setSaved(false);
  }
  const setField = (key: string, value: unknown) => setProfile((p) => ({ ...p, [key]: value } as ModelProfile));
  const updateNested = (group: 'reasoning' | 'samplers' | 'ratios' | 'safety', key: string, value: unknown) => setProfile((p) => ({ ...p, [group]: { ...p[group], ...(value === undefined ? (() => { const next = { ...p[group] } as Record<string, unknown>; delete next[key]; return next; })() : { [key]: value }) } }));
  const switchTab = (next: Tab) => {
    if (next === tab) return;
    if (next === 'yaml') { const serialized = YAML.stringify(profile); setRaw(serialized); if (cleanProfile === baseline) setBaselineRaw(serialized); setTab(next); setLocalError(''); return; }
    try {
      const parsed: unknown = YAML.parse(raw);
      if (!parsed || typeof parsed !== 'object') throw new Error('Expected a profile mapping.');
      const result = ModelProfileSchema.safeParse(parsed);
      if (!result.success) throw new Error(result.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '));
      setProfile(result.data); setTab(next); setLocalError('');
    }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  };
  const doSave = async () => { setBusy(true); setLocalError(''); try { await save(selected, tab === 'yaml' ? { rawYaml: raw } : { profile }); const updated = useWorkspace.getState().profiles.find((p) => p.file === selected); const normalized = updated?.profile ?? profile; setProfile(clone(normalized)); setRaw(updated?.rawYaml ?? raw); setBaseline(JSON.stringify(normalized)); setBaselineRaw(updated?.rawYaml ?? raw); setSaved(true); } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); } };
  const doActivate = async () => { setBusy(true); setLocalError(''); try { await activate(selected); } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); } };
  const num = (label: string, group: 'reasoning'|'samplers'|'ratios'|'safety', key: string, optional = false, ratio = false) => <label key={key}>{label}<input type="number" step={ratio || group === 'samplers' ? '0.01' : '1'} min={ratio || group === 'samplers' ? 0 : undefined} max={ratio ? 1 : undefined} placeholder={optional ? 'Unset' : undefined} value={(profile[group] as Record<string, number | undefined>)[key] ?? ''} onChange={(e) => updateNested(group, key, e.target.value === '' && optional ? undefined : Number(e.target.value))}/></label>;
  const bool = (label: string, group: 'reasoning'|'top', key: string) => {
    const checked = group === 'top' ? Boolean(profile[key as keyof ModelProfile]) : Boolean(profile.reasoning[key as keyof ModelProfile['reasoning']]);
    return <div className="mp-toggle-row" key={key}><button type="button" className={`toggle${checked ? ' on' : ''}`} role="switch" aria-label={label} aria-checked={checked} onClick={() => group === 'top' ? setField(key, !checked) : updateNested('reasoning', key, !checked)}><span /></button><span>{label}</span></div>;
  };
  return <div className="modal-scrim model-profile-scrim" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}><section className="model-profile-modal" role="dialog" aria-modal="true" aria-label="Model Profiles">
    <header className="mp-header"><div><h2>Model Profiles</h2><span className="mp-pill">{active ?? 'No active profile'}</span></div><button type="button" className="icon-button" onClick={close} aria-label="Close"><X size={17}/></button></header>
    <div className="mp-body"><aside className="mp-sidebar"><div className="mp-list">{profiles.map((item) => <button type="button" className={`mp-profile-row ${selected === item.file ? 'selected' : ''}`} key={item.file} onClick={() => dirty ? setSwitchTarget(item.file) : choose(item)}><strong>{item.file}</strong>{item.name && <small>{item.name}</small>}<span><i>{item.execution_mode === 'freehand_single' ? 'FreeHand' : 'Split Slots'}</i>{item.error ? <i className="invalid">Invalid</i> : item.file === active ? <i className="active">Active</i> : null}</span></button>)}</div><div className="mp-side-footer"><button type="button" className="secondary-button" disabled={!entry || !!entry.error || selected === active || busy || dirty} onClick={() => void doActivate()}>Set Active</button><small>Applies to new stories and unloaded sessions.</small></div></aside>
    <div className="mp-editor"><div className="mp-subhead"><div><strong>{selected}</strong> {dirty ? <i className="warning">Unsaved</i> : saved ? <i className="success">Saved</i> : null}</div><div className="mp-tabs"><button type="button" aria-pressed={tab === 'form'} className={tab === 'form' ? 'selected' : ''} disabled={!!entry?.error && tab !== 'form'} title={entry?.error ? 'This profile is invalid; repair it in Raw YAML.' : undefined} onClick={() => switchTab('form')}>Form</button><button type="button" aria-pressed={tab === 'yaml'} className={tab === 'yaml' ? 'selected' : ''} onClick={() => switchTab('yaml')}>Raw YAML</button></div></div>
      {switchTarget && <div className="mp-confirm">Unsaved changes — Discard &amp; switch? <button type="button" onClick={() => setSwitchTarget('')}>Stay</button><button type="button" onClick={() => { const next = profiles.find((p) => p.file === switchTarget); if (next) choose(next); }}>Discard</button></div>}
      <div className="mp-content"><p className="mp-scope">Structural changes (<code>execution_mode</code>, <code>tools</code>, <code>include_layout_examples</code>) apply to new stories or after restarting the harness.</p>{tab === 'yaml' ? <textarea className="mp-yaml" spellCheck={false} value={raw} onChange={(e) => setRaw(e.target.value)}/> : <>
        <section><h3>IDENTITY &amp; MODE</h3><label>Name<input value={profile.name ?? ''} onChange={(e) => setField('name', e.target.value || undefined)}/></label><div className="mp-segment"><button type="button" aria-pressed={profile.execution_mode === 'split_slots'} className={profile.execution_mode === 'split_slots' ? 'selected' : ''} onClick={() => setField('execution_mode', 'split_slots')}>Split Slots</button><button type="button" aria-pressed={profile.execution_mode === 'freehand_single'} className={profile.execution_mode === 'freehand_single' ? 'selected' : ''} onClick={() => setField('execution_mode', 'freehand_single')}>FreeHand Single</button></div><div className="mp-tools">{(['bash','str_replace'] as const).map((tool) => <label className="mp-check" key={tool}><input type="checkbox" checked={profile.tools.includes(tool)} disabled={profile.tools.length === 1 && profile.tools[0] === tool} onChange={(e) => setField('tools', e.target.checked ? [...new Set([...profile.tools, tool])] : profile.tools.filter((x) => x !== tool))}/>{tool}</label>)}{new Set(profile.tools).size === 1 && <small>At least one tool is required.</small>}</div>{bool('Include layout examples', 'top', 'include_layout_examples')}</section>
        <section><h3>REASONING</h3>{bool('Slot 0 thinking', 'reasoning', 'slot0_enable_thinking')}{bool('Slot 1 non-tool thinking', 'reasoning', 'slot1_non_tool_enable_thinking')}<small>Budgets in tokens: -1 = unrestricted (uses the model/server's native default reasoning without harness caps or overrides), 0 = off, above 0 = capped.</small><div className="mp-grid">{reasoning.slot0_enable_thinking && budget('Slot 0 thinking budget', 'slot0_thinking_budget_tokens', reasoning.slot0_thinking_budget_tokens ?? -1, 512)}{reasoning.slot1_non_tool_enable_thinking && budget('Slot 1 non-tool budget', 'slot1_non_tool_thinking_budget_tokens', reasoning.slot1_non_tool_thinking_budget_tokens ?? -1, 512)}{budget('Slot 1 tool budget', 'slot1_tool_budget_tokens', reasoning.slot1_tool_budget_tokens, 128)}{budget('Slot 2 tool budget', 'slot2_tool_budget_tokens', reasoning.slot2_tool_budget_tokens, 128)}</div><label>Budget message (injected when budget hits)<textarea value={profile.reasoning.budget_message} onChange={(e) => updateNested('reasoning', 'budget_message', e.target.value)}/></label></section>
        <section><h3>SAMPLERS</h3><div className="mp-grid three">{num('Dry multiplier', 'samplers', 'dry_multiplier', true)}{num('Min P', 'samplers', 'min_p', true)}{num('Repeat penalty', 'samplers', 'repeat_penalty', true)}</div></section>
        <section><h3>CONTEXT RATIOS</h3><div className="mp-grid">{num('Showrunner', 'ratios', 'desk_showrunner_ratio', false, true)}{num('Stage', 'ratios', 'desk_stage_ratio', false, true)}{num('Rolling prose', 'ratios', 'rolling_prose_ratio', false, true)}{num('Compaction warning', 'ratios', 'compaction_warn_ratio', false, true)}</div></section>
        <section><h3>SAFETY &amp; LIMITS</h3><div className="mp-grid">{num('Default timeout (s)', 'safety', 'default_timeout_s')}{num('Maximum timeout (s)', 'safety', 'max_timeout_s')}{num('Safety max steps', 'safety', 'safety_max_steps')}{num('Fallback context', 'safety', 'fallback_n_ctx')}</div></section>
      </>}</div>{(localError || error || notice) && <div className={localError || error ? 'mp-callout danger' : 'mp-callout'}>{localError || error || notice}</div>}
    </div></div><footer className="mp-footer"><button type="button" className="text-button" disabled={!dirty || busy} onClick={() => entry && choose(entry)}>Reset</button><div><button type="button" className="secondary-button" onClick={close}>Close</button><button type="button" className="primary-button" disabled={!dirty || busy} onClick={() => void doSave()}>{busy ? 'Saving…' : 'Save Profile'}</button></div></footer>
  </section></div>;
}
