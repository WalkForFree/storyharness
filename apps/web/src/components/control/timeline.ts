export interface TimelineUnit { id: string; strand: string; timeLabel: string; entities: string[]; meaning: string; }
export function parseTimeline(markdown: string): TimelineUnit[] {
  let strand = 'main';
  const units: TimelineUnit[] = [];
  for (const raw of markdown.replace(/\r\n/g, '\n').split('\n')) {
    const heading = raw.match(/^##\s+(?:Strand:\s*(.+)|Unanchored\s*\/\s*Liminal)$/i);
    if (heading) { strand = heading[1]?.trim() || 'Unanchored / Liminal'; continue; }
    const match = raw.match(/^\s*-\s*\[([^\]]+)\]\s*(?:\("([^"]*)"\))?\s*\[([^\]]*)\]\s*[—–-]\s*(.*)$/);
    if (!match) continue;
    units.push({ id: match[1]!.trim(), strand, timeLabel: match[2] ?? '', entities: match[3]!.split(',').map((entity) => entity.trim()).filter(Boolean), meaning: match[4]!.trim() });
  }
  return units;
}
