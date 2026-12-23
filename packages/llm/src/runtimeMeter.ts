export interface DeskMeterEntry {
  used: number;
  max: number;
}

export interface RuntimeMeterInput {
  ctxTokens: number;
  ctxLimit: number;
  cacheHitPct: number;
  elapsedMs: number;
  step?: number;
  maxSteps?: number;
  desks?: {
    showrunner?: DeskMeterEntry;
    stage?: DeskMeterEntry;
  };
  notice?: string;
}

function compactTokens(value: number): string {
  return value >= 1000
    ? `${(Math.floor(value / 100) / 10).toFixed(1)}k`
    : String(Math.max(0, Math.round(value)));
}

export function formatRuntimeMeter({
  ctxTokens,
  ctxLimit,
  cacheHitPct,
  elapsedMs,
  step,
  maxSteps,
  desks,
  notice,
}: RuntimeMeterInput): string {
  const context = Math.max(0, Math.round(ctxTokens));
  const limit = Math.max(1, Math.round(ctxLimit));
  const displayedContext = limit >= 1000 ? context / 1000 : context;
  const displayedLimit = limit >= 1000 ? Math.floor(limit / 100) / 10 : limit;
  const percent = Math.round((displayedContext / displayedLimit) * 100);
  const parts = [
    `ctx=${compactTokens(context)}/${compactTokens(limit)} (${percent}%)`,
    `cache=${Math.round(Math.max(0, Math.min(100, cacheHitPct)))}%`,
    `elapsed=${(Math.max(0, elapsedMs) / 1000).toFixed(1)}s`,
  ];
  if (step !== undefined) {
    parts.push(`step=${step}${maxSteps !== undefined && step >= maxSteps - 3 ? `/${maxSteps}` : ''}`);
  }
  if (desks?.showrunner || desks?.stage) {
    const deskParts: string[] = [];
    if (desks.showrunner) {
      deskParts.push(`showrunner ${compactTokens(desks.showrunner.used)}/${compactTokens(desks.showrunner.max)}`);
    }
    if (desks.stage) {
      deskParts.push(`stage ${compactTokens(desks.stage.used)}/${compactTokens(desks.stage.max)}`);
    }
    parts.push(`desks: ${deskParts.join(', ')}`);
  }
  const base = `[meter: ${parts.join(' | ')}]`;
  return notice ? `${base} [${notice}]` : base;
}

export function runtimeContextLimit(fallback?: number): number {
  const configured = Number(process.env.LLAMA_CTX_LIMIT ?? process.env.FALLBACK_N_CTX ?? fallback ?? 24576);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 24576;
}
