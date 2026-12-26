/** The Story Briefing: everything on disk when it is small, clearly marked cuts when it is not. */
export const BRIEFING_LIMIT = 12_000;

export interface UnitState { unitId: string; frontmatter?: { meaning?: string }; body?: string }
export interface StoryState {
  narrative_profile?: Record<string, unknown>;
  authorIntent?: string;
  archiveIndex?: string;
  reader_taste?: string;
  timeline?: string;
  entitiesIndex?: string;
  debts?: Array<Record<string, unknown>>;
  deskStage?: string;
  deskShowrunner?: string;
  units?: UnitState[];
  entities?: string[];
}

const unitNumber = (id: string) => Number(id.match(/(\d+)$/)?.[1] ?? -1);

/** Newest unit whose meaning has been filled in, which happens when it is committed. */
export function latestCommittedUnit(state: StoryState): UnitState | undefined {
  return [...(state.units ?? [])]
    .filter((unit) => unit.frontmatter?.meaning !== 'PENDING')
    .sort((a, b) => unitNumber(a.unitId) - unitNumber(b.unitId))
    .at(-1);
}

type Keep = 'head' | 'tail' | 'ends';

export function cut(text: string, max: number, keep: Keep, hint: string): string {
  if (text.length <= max) return text;
  const marker = `[… truncated; ${hint} …]`;
  if (keep === 'head') return `${text.slice(0, max)}\n${marker}`;
  if (keep === 'tail') return `${marker}\n${text.slice(-max)}`;
  // Keeps the heading of a list along with its newest rows.
  const head = Math.min(200, Math.floor(max / 4));
  return `${text.slice(0, head)}\n${marker}\n${text.slice(-(max - head))}`;
}

export function buildBriefing(storyId: string, viewerUrl: string, state: StoryState): Record<string, unknown> {
  const latest = latestCommittedUnit(state);
  const briefing = {
    story_id: storyId,
    viewer_url: viewerUrl,
    narrative_profile: state.narrative_profile ?? {},
    author_intent: state.authorIntent ?? '',
    reader_taste: state.reader_taste ?? '',
    timeline: state.timeline ?? '',
    entities_index: state.entitiesIndex ?? '',
    debts: state.debts ?? [],
    desk_stage: state.deskStage ?? '',
    desk_showrunner: state.deskShowrunner ?? '',
    latest_unit: latest ? { unit_id: latest.unitId, meaning: latest.frontmatter?.meaning ?? '', prose: (latest.body ?? '').trim() } : null,
  };
  const size = () => JSON.stringify(briefing).length;
  const truncated = new Set<string>();
  type TextField = 'author_intent' | 'reader_taste' | 'timeline' | 'entities_index' | 'desk_stage' | 'desk_showrunner';
  const shrink = (field: TextField, max: number, keep: Keep, target: string) => {
    if (size() <= BRIEFING_LIMIT || briefing[field].length <= max) return;
    briefing[field] = cut(briefing[field], max, keep, `story_read target=${target}`);
    truncated.add(field);
  };
  const shrinkProse = (max: number) => {
    const unit = briefing.latest_unit;
    if (size() <= BRIEFING_LIMIT || !unit || unit.prose.length <= max) return;
    unit.prose = cut(unit.prose, max, 'tail', `story_read target=unit name=${unit.unit_id}`);
    truncated.add('latest_unit.prose');
  };
  const shrinkDebts = (count: number, summary: number) => {
    if (size() <= BRIEFING_LIMIT) return;
    const open = briefing.debts.filter((debt) => debt.status !== 'RESOLVED');
    const compact = open.slice(-count).map((debt) => ({
      debt_id: debt.debt_id,
      type: debt.type,
      status: debt.status,
      summary: String(debt.summary ?? '').slice(0, summary),
      ...(debt.earliest_unit !== undefined ? { earliest_unit: debt.earliest_unit } : {}),
    }));
    briefing.debts = compact;
    truncated.add('debts');
  };

  // Gentle cuts first, then hard ones; each stops as soon as the briefing fits.
  for (const scale of [1, 0.4]) {
    const n = (value: number) => Math.floor(value * scale);
    shrink('timeline', n(2500), 'ends', 'timeline');
    shrinkProse(n(3500));
    shrinkDebts(n(30), n(200));
    shrink('entities_index', n(2000), 'head', 'entities_index');
    shrink('desk_showrunner', n(1500), 'head', 'desk_showrunner');
    shrink('desk_stage', n(1500), 'head', 'desk_stage');
    shrink('author_intent', n(2500), 'head', 'author_intent');
    shrink('reader_taste', n(1500), 'tail', 'taste');
  }
  const notes = briefing.narrative_profile.style_notes;
  if (size() > BRIEFING_LIMIT && typeof notes === 'string') {
    briefing.narrative_profile = { ...briefing.narrative_profile, style_notes: cut(notes, 500, 'head', 'story_read target=file name=narrative_profile.yaml') };
    truncated.add('narrative_profile.style_notes');
  }
  return truncated.size ? { ...briefing, truncated_fields: [...truncated] } : briefing;
}
