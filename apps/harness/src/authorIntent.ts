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
