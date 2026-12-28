import { BookOpen, FileText } from 'lucide-react';
import type { StoryUnit } from '../api/client';
import { unitId } from '../api/client';

export function UnitSidebar({
  units,
  staged,
  unitMeta,
  selected,
  onSelect,
}: {
  units: StoryUnit[];
  staged: StoryUnit[];
  unitMeta?: Record<string, { chapter_title?: string }>;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  // unit_00 is the story summary: listed, but not counted as a written unit.
  const written = units.filter((unit) => unitId(unit) !== 'unit_00');
  const rows = [...units.map((unit) => ({ unit, isStaged: false })), ...staged.map((unit) => ({ unit, isStaged: true }))];
  return <aside className="sidebar">
    <div className="sidebar-heading"><span>MANUSCRIPT</span><span>{written.length.toString().padStart(2, '0')}</span></div>
    <div className="sidebar-section"><BookOpen size={14}/><span>Reading order</span></div>
    {rows.length === 0 ? <div className="empty-sidebar">Your story will take shape here.</div> : rows.map(({ unit, isStaged }) => {
      const id = unitId(unit);
      const chapterTitle = unitMeta?.[id]?.chapter_title?.trim();
      return <div key={id} className="unit-item">
        {chapterTitle && (
          <div className="unit-chapter-eyebrow" title={chapterTitle}>
            {chapterTitle}
          </div>
        )}
        <button className={`unit-row ${selected === id ? 'selected' : ''}`} onClick={() => onSelect(id)}>
          <FileText size={15}/><span>{id.replaceAll('_', ' ')}</span>{isStaged && <small>Staged</small>}
        </button>
      </div>;
    })}
    <div className="sidebar-foot">Markdown archive <span>·</span> Git-backed</div>
  </aside>;
}
