import { useMemo, useState } from 'react';
import { LoaderCircle, Search, X } from 'lucide-react';
import { api, type StoryState } from '../../api/client';

interface EntityRow { slug: string; kind: string; status: string; aliases: string[]; epochChain: string; }
function parseEntityIndex(markdown: string): EntityRow[] {
  const lines = markdown.split(/\r?\n/); const result: EntityRow[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(/^-\s+([\w-]+)\s+\(([^|)]+)\s*\|\s*([^)]*)\)(.*)$/);
    if (!match) continue;
    const meta = match[4] ?? ''; const aliasesText = meta.match(/aliases:\s*([^|]+)/)?.[1] ?? '';
    const chain = lines[i + 1]?.match(/epochs:\s*(.*)$/)?.[1]?.trim() ?? 'none';
    result.push({ slug: match[1]!, kind: match[2]!.trim(), status: match[3]!.trim(), aliases: aliasesText.split(',').map((x) => x.trim()).filter(Boolean), epochChain: chain });
  }
  return result;
}
function sectionBody(markdown: string, heading: RegExp): string {
  const lines = markdown.split(/\r?\n/); const start = lines.findIndex((line) => heading.test(line.trim())); if (start < 0) return '';
  let end = start + 1; while (end < lines.length && !/^#{1,3}\s/.test(lines[end]!)) end++;
  return lines.slice(start + 1, end).join('\n').trim();
}
function TokenMeter({ label, used, max }: { label: string; used: number; max: number }) {
  const percent = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return <div className="token-meter"><div><span>{label}</span><b>{used.toLocaleString()} <small>/ {max.toLocaleString()} tokens</small></b></div><div className="meter-track"><span style={{ width: `${percent}%` }} className={percent > 90 ? 'near-limit' : ''}/></div></div>;
}

export function EntitiesDesksPanel({ storyId, state }: { storyId: string; state: StoryState }) {
  const entities = useMemo(() => parseEntityIndex(state.entitiesIndex ?? ''), [state.entitiesIndex]); const [query, setQuery] = useState(''); const [selected, setSelected] = useState<EntityRow | null>(null); const [detail, setDetail] = useState(''); const [loading, setLoading] = useState(false); const [epochView, setEpochView] = useState<'Showrunner' | 'Stage'>('Showrunner'); const [epochId, setEpochId] = useState(''); const [error, setError] = useState('');
  const filtered = entities.filter((entity) => `${entity.slug} ${entity.kind} ${entity.status} ${entity.aliases.join(' ')}`.toLowerCase().includes(query.trim().toLowerCase()));
  const loadEntity = async (entity: EntityRow) => { setSelected(entity); setLoading(true); setError(''); setEpochId(''); try { setDetail(await api.entity(storyId, entity.slug)); } catch (e) { setError((e as Error).message); setDetail(''); } finally { setLoading(false); } };
  const epochs = [...detail.matchAll(/^##\s+Epoch:\s*([^\n(]+).*$/gm)].map((match) => match[1]!.trim());
  const activeEpoch = epochs.includes(epochId) ? epochId : epochs[0] ?? 'main';
  const epochBody = (view: 'Showrunner' | 'Stage') => {
    const lines = detail.split(/\r?\n/); const epochHeading = lines.findIndex((line) => new RegExp(`^##\\s+Epoch:\\s*${activeEpoch}(?:\\s|\\(|$)`, 'i').test(line.trim()));
    if (epochHeading < 0) return '';
    let epochEnd = epochHeading + 1; while (epochEnd < lines.length && !/^##\s+(?:Epoch:|Invariants)/i.test(lines[epochEnd]!)) epochEnd++;
    const slice = lines.slice(epochHeading + 1, epochEnd); const sectionStart = slice.findIndex((line) => new RegExp(`^###\\s+${view}\\s*$`, 'i').test(line.trim()));
    if (sectionStart < 0) return '';
    let sectionEnd = sectionStart + 1; while (sectionEnd < slice.length && !/^#{1,3}\s/.test(slice[sectionEnd]!)) sectionEnd++;
    return slice.slice(sectionStart + 1, sectionEnd).join('\n').trim();
  };
  const stats = state.deskStats ?? { showrunnerTokens: 0, showrunnerMax: 3500, stageTokens: 0, stageMax: 800 };
  return <section className="control-panel"><div className="panel-title-row"><div><span className="eyebrow">CANON & CONTEXT</span><h3>Entities & desks</h3></div><span className="panel-count">{entities.length} entities</span></div><label className="filter-box"><Search size={14}/><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search roster…"/>{query && <button onClick={() => setQuery('')} aria-label="Clear search"><X size={13}/></button>}</label>
    <div className="entity-roster">{filtered.map((entity) => { const inactive = /deceased|destroyed/i.test(entity.status); return <button className={`entity-row ${selected?.slug === entity.slug ? 'active' : ''} ${inactive ? 'inactive' : ''}`} key={entity.slug} onClick={() => void loadEntity(entity)}><span className="entity-status-dot"/><span className="entity-row-main"><b>{entity.slug}</b><small>{entity.kind}{entity.aliases.length ? ` · ${entity.aliases.join(', ')}` : ''}</small></span><span className={`entity-state ${inactive ? 'inactive' : ''}`}>{entity.status}</span></button>; })}{filtered.length === 0 && <p className="control-muted">No matching entities.</p>}</div>
    {selected && <article className="entity-detail"><div className="detail-heading"><div><span className="eyebrow">ENTITY FILE</span><h4>{selected.slug}</h4></div><button onClick={() => { setSelected(null); setDetail(''); }} aria-label="Close entity detail"><X size={15}/></button></div>{loading ? <p className="pending-note"><LoaderCircle className="spin" size={13}/> Loading entity…</p> : error ? <p className="control-error">{error}</p> : <><div className="entity-invariants"><b>Invariants</b><pre>{sectionBody(detail, /^##\s+Invariants\s*$/i) || 'No invariants recorded.'}</pre></div>{epochs.length > 0 && <><div className="epoch-picker">{epochs.map((epoch) => <button className={activeEpoch === epoch ? 'active' : ''} key={epoch} onClick={() => setEpochId(epoch)}>{epoch}</button>)}</div><div className="view-switch">{(['Showrunner','Stage'] as const).map((view) => <button className={epochView === view ? 'active' : ''} key={view} onClick={() => setEpochView(view)}>{view}</button>)}</div><pre className="epoch-text">{epochBody(epochView) || 'No notes in this epoch section.'}</pre></>}</>}</article>}
    <div className="control-subhead desk-subhead">LIVE DUAL-DESK PEEK</div><TokenMeter label="Showrunner desk" used={stats.showrunnerTokens} max={stats.showrunnerMax}/><details className="desk-peek"><summary>Pointer manifest</summary><pre>{state.deskShowrunner || 'No showrunner pointers yet.'}</pre></details><TokenMeter label="Stage desk" used={stats.stageTokens} max={stats.stageMax}/><details className="desk-peek"><summary>Pointer manifest</summary><pre>{state.deskStage || 'No stage pointers yet.'}</pre></details><details className="desk-peek compass-peek"><summary>Macro Compass</summary><pre>{state.macroCompass || 'No compass notes yet.'}</pre></details>
  </section>;
}
