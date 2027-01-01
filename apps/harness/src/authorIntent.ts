export function cleanAuthorIntent(content: string): string {
  return content
    .replace(/^\uFEFF/, '')
    .replace(/(?:^|\n)[ \t]*(?:(?:\*\*\*|---)[ \t]*\n[ \t]*)?(?:\*\*)?Runtime Meter:(?:\*\*)?[\s\S]*$/i, '')
    .trim();
}

export function isValidAuthorIntent(content: string): boolean {
  const text = cleanAuthorIntent(content);
  if (!text || /\[PENDING\b/i.test(text)) return false;
  if (/Runtime Meter:/i.test(text)) return false;
  const prose = text
    .replace(/^#{1,6}\s.*$/gm, '')
    .replace(/^\s*(?:\*\*\*|---)\s*$/gm, '')
    .replace(/\s+/g, '')
    .trim();
  return prose.length > 0;
}

const BOUNDARY_TITLE = /^\s*(?:#{1,6}\s*)?(?:\d+[.)]\s*)?(?:\*\*)?\s*non-negotiable canon boundaries\b/i;
const STYLE_TITLE = /^##\s+Style Directives\b/i;
const T0_TITLE = /^##\s+T0\b/i;
const CRAFT_TITLE = /^##\s+Craft Constraints \(from archive\)/i;

/** [start, end) of a titled section: up to the next heading of its level, or the next bold title or rule. */
function sectionRange(lines: string[], title: RegExp): [number, number] | undefined {
  const start = lines.findIndex((line) => title.test(line));
  if (start < 0) return undefined;
  const level = lines[start]!.match(/^\s*(#{1,6})\s/)?.[1]?.length;
  const end = lines.findIndex((line, i) => {
    if (i <= start) return false;
    const depth = line.match(/^(#{1,6})\s/)?.[1]?.length;
    if (depth) return depth <= (level ?? 6);
    return !level && /^\s*(?:\*\*[^*]+\*\*:?|---)\s*$/.test(line);
  });
  return [start, end < 0 ? lines.length : end];
}

/**
 * Holds a consolidation rewrite to the previous document: canon boundaries and archive craft
 * constraints stay verbatim, and a dropped `## T0` comes back (a rewritten one stands, since it
 * states the current phase).
 */
export function preserveIntentSections(previous: string, next: string): string {
  const before = previous.split('\n');
  let lines = next.split('\n');
  const take = (title: RegExp) => {
    const range = sectionRange(before, title);
    return range && before.slice(...range).join('\n').trimEnd().split('\n');
  };
  const t0 = take(T0_TITLE);
  if (t0 && !sectionRange(lines, T0_TITLE)) {
    const at = /^#\s/.test(lines[0] ?? '') ? 1 : 0;
    lines = [...lines.slice(0, at), '', ...t0, '', ...lines.slice(at)];
  }
  const boundaries = take(BOUNDARY_TITLE);
  if (boundaries) {
    const range = sectionRange(lines, BOUNDARY_TITLE);
    if (range) lines.splice(range[0], range[1] - range[0], ...boundaries, '');
    else lines.push('', ...boundaries);
  }
  const style = take(STYLE_TITLE);
  if (style) {
    const range = sectionRange(lines, STYLE_TITLE);
    if (range) lines.splice(range[0], range[1] - range[0], ...style, '');
    else lines.push('', ...style);
  }
  const craft = take(CRAFT_TITLE);
  if (craft) {
    const range = sectionRange(lines, CRAFT_TITLE);
    if (range) lines.splice(range[0], range[1] - range[0]);
    // Always last: a recompile replaces everything from this heading on.
    while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop();
    lines.push('', ...craft);
  }
  return lines.join('\n').trim();
}
