export interface RuntimeMeterInput {
  ctxTokens: number;
  ctxLimit: number;
  cacheHitPct: number;
  elapsedMs: number;
  step?: number;
  maxSteps?: number;
}

function compactTokens(value: number): string {
  return value >= 1000 ? `${(Math.floor(value / 100) / 10).toFixed(1)}k` : String(Math.max(0, Math.round(value)));
}

export function formatRuntimeMeter({ ctxTokens, ctxLimit, cacheHitPct, elapsedMs, step, maxSteps }: RuntimeMeterInput): string {
  const context = Math.max(0, Math.round(ctxTokens));
  const limit = Math.max(1, Math.round(ctxLimit));
  const displayedContext = limit >= 1000 ? context / 1000 : context;
  const displayedLimit = limit >= 1000 ? Math.floor(limit / 100) / 10 : limit;
  const percent = Math.round((displayedContext / displayedLimit) * 100);
  const stepLabel = step === undefined ? '' : ` | step=${step}${maxSteps !== undefined && step >= maxSteps - 3 ? `/${maxSteps}` : ''}`;
  return `[meter: ctx=${compactTokens(context)}/${compactTokens(limit)} (${percent}%) | cache=${Math.round(Math.max(0, Math.min(100, cacheHitPct)))}% | elapsed=${(Math.max(0, elapsedMs) / 1000).toFixed(1)}s${stepLabel}]`;
}

export function runtimeContextLimit(): number {
  const configured = Number(process.env.LLAMA_CTX_LIMIT ?? 24576);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 24576;
}
