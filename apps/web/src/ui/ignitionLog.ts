const MAX_LINES = 40;

/**
 * Adds one progress event to the ignition log. A named stage keeps a single line that counts up
 * and moves to the bottom when it changes; agent tool steps are appended.
 */
export function appendProgress(lines: string[], data: Record<string, unknown>): string[] {
  const kind = String(data.type ?? '');
  if (kind === 'stage') {
    const label = String(data.label ?? data.stage ?? 'Working');
    const done = Number(data.done ?? 0);
    const total = Number(data.total ?? 0);
    const count = total > 1 ? `${done}/${total}` : done >= total ? 'done' : 'running';
    return [...lines.filter((line) => !line.startsWith(`${label} · `)), `${label} · ${count}`].slice(-MAX_LINES);
  }
  // Genesis counts its routing calls against the step limit; the stage line already shows them.
  if (kind === 'step_start' && data.stage) return lines;
  const step = Number(data.step ?? 0);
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
  return [...lines, line].slice(-MAX_LINES);
}
