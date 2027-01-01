import type { LlamaClient } from '@story-harness/llm';
import { countTokens } from '@story-harness/repo';

/** Per-slot context size derived from llama-server `/props` (cached by the client). */
export async function fetchSlotCtx(
  client: LlamaClient,
  fallbackNCtx = 24576,
  signal?: AbortSignal,
  budgetSlots?: number
): Promise<number> {
  const props = await client.fetchProps(fallbackNCtx, signal);
  // budgetSlots caps the server's slot count. A fallback result has no real count to cap.
  const slotCount = props.source === 'fallback'
    ? budgetSlots ?? props.totalSlots
    : Math.min(props.totalSlots, budgetSlots ?? props.totalSlots);
  return Math.max(1024, Math.floor(props.nCtx / Math.max(1, Math.floor(slotCount))));
}

/**
 * Tokens left for preloaded files after the fixed prompt text.
 * Single-shot callers only reserve output headroom. Tool-loop callers pass the profile's
 * compaction_warn_ratio: the initial prompt then stops as far below the warn line as the
 * warn line is below the full slot (at least half the warn line), leaving that room for
 * tool output and reasoning.
 */
export interface PreloadBudgetOptions {
  reserveTokens: number;
  tokenizerMargin?: number;
}

/**
 * Tokens left for preloaded files after the fixed prompt text.
 * Single-shot callers only reserve output headroom. Tool-loop callers pass the profile's
 * compaction_warn_ratio: the initial prompt then stops as far below the warn line as the
 * warn line is below the full slot (at least half the warn line), leaving that room for
 * tool output and reasoning. Callers passing `{ reserveTokens, tokenizerMargin }` reserve
 * an explicit token count without double-discounting.
 */
export function derivePreloadBudget(
  slotCtx: number,
  fixedText: string,
  toolLoopWarnRatioOrOptions?: number | PreloadBudgetOptions
): number {
  const fixedTokens = countTokens(fixedText);
  if (typeof toolLoopWarnRatioOrOptions === 'object') {
    const margin = toolLoopWarnRatioOrOptions.tokenizerMargin ?? 0.9;
    return Math.max(0, Math.floor((slotCtx - toolLoopWarnRatioOrOptions.reserveTokens - fixedTokens) * margin));
  }
  const ceiling = toolLoopWarnRatioOrOptions === undefined
    ? slotCtx - Math.min(2048, Math.max(512, Math.floor(slotCtx * 0.15)))
    : Math.floor(slotCtx * Math.max(toolLoopWarnRatioOrOptions / 2, 2 * toolLoopWarnRatioOrOptions - 1));
  return ceiling - fixedTokens;
}

/** Matches the compaction_warn_ratio schema default, for callers without a profile. */
export const DEFAULT_COMPACTION_WARN_RATIO = 0.75;

/**
 * Greedy, whole-block preloader: a block is added only if everything so far still fits
 * the budget; otherwise its (short) omission note is recorded instead.
 */
export function createPreload(budgetTokens: number) {
  const blocks: string[] = [];
  const omissions: string[] = [];
  const usedTokens = (): number => (blocks.length === 0 ? 0 : countTokens(blocks.join('\n\n')));
  return {
    /** For input the task cannot do without; counts against the budget of later blocks. */
    require(block: string): void {
      blocks.push(block);
    },
    add(block: string, omissionNote: string): boolean {
      const fits = countTokens([...blocks, block].join('\n\n')) <= budgetTokens;
      if (!fits) omissions.push(omissionNote);
      blocks.push(fits ? block : omissionNote);
      return fits;
    },
    text: (): string => blocks.join('\n\n'),
    omissions: (): string[] => [...omissions],
    usedTokens,
    remaining: (): number => Math.max(0, budgetTokens - usedTokens()),
  };
}

export function preloadFileBlock(label: string, content: string): string {
  return `#### ${label}\n${content.trimEnd()}`;
}

export function preloadOmission(label: string): string {
  return `Omitted (does not fit the preload token budget): ${label} — read it with \`cat ${label}\`.`;
}
