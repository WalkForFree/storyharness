import { runtimeContextLimit, type LlamaClient } from '@story-harness/llm';
import type { LintRepoOptions } from '@story-harness/repo';
import { deriveBudgetsFromProps, type ContextProps, type DerivedContextBudgets, type ModelProfile } from '@story-harness/shared';

/** The one place a profile's slot context and desk limits come from, shared by every consumer. */
export interface BudgetSource {
  /** Latest known budgets, without I/O. */
  current(): DerivedContextBudgets;
  /** Asks /props (cached by the client) first. */
  refresh(signal?: AbortSignal): Promise<DerivedContextBudgets>;
}

export function createBudgetSource(client: LlamaClient, profile: ModelProfile): BudgetSource {
  let seen: ContextProps | undefined;
  const current = () => deriveBudgetsFromProps(profile, seen ?? client.peekProps() ?? {
    nCtx: runtimeContextLimit(profile.safety.fallback_n_ctx),
    totalSlots: 1,
    source: 'fallback',
  });
  return {
    current,
    async refresh(signal) {
      seen = await client.fetchProps(profile.safety.fallback_n_ctx, signal);
      return current();
    },
  };
}

export function deskBudgetsOf(budgets: DerivedContextBudgets): NonNullable<LintRepoOptions['deskBudgets']> {
  return {
    'desk_showrunner.md': budgets.deskShowrunnerTokens,
    'desk_stage.md': budgets.deskStageTokens,
  };
}
