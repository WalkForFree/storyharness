import { z } from 'zod';

// ---------------------------------------------------------------------------
// 1. Temporal Reference & Pure Arithmetic Evaluation
// ---------------------------------------------------------------------------

export const TemporalRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('permanent') }),
  z.object({ kind: z.literal('point'), phase_id: z.string().trim().min(1) }),
  z.object({
    kind: z.literal('range'),
    start_phase_id: z.string().trim().min(1),
    end_phase_id: z.string().trim().min(1),
  }),
  z.object({ kind: z.literal('from'), phase_id: z.string().trim().min(1) }),
  z.object({ kind: z.literal('after'), phase_id: z.string().trim().min(1) }),
  z.object({ kind: z.literal('before'), phase_id: z.string().trim().min(1) }),
  z.object({ kind: z.literal('untimed') }),
]);

export type TemporalRef = z.infer<typeof TemporalRefSchema>;

export type TemporalStatus =
  | 'permanent'
  | 'prior'
  | 'active'
  | 'future'
  | 'ambiguous'
  | 'excluded';

export const PhaseNodeSchema = z.object({
  id: z.string().trim().min(1),
  label: z.string().trim().min(1),
  order: z.number().int().nonnegative().optional(),
  parents: z.array(z.string().trim().min(1)).optional(),
});

export type PhaseNode = z.infer<typeof PhaseNodeSchema>;

export const EntityRoleSchema = z.enum([
  'actor',
  'faction',
  'setting',
  'rule',
  'item',
  'concept',
]);

export const ProseMatchModeSchema = z.enum(['name_and_aliases', 'wikilink_only']);

export const EntityRecordSchema = z.object({
  slug: z.string().trim().min(1),
  name: z.string().trim().min(1),
  aliases: z.array(z.string().trim().min(1)).default([]),
  role: EntityRoleSchema,
  prose_match: ProseMatchModeSchema.default('name_and_aliases'),
  introduced: TemporalRefSchema.nullable().default(null),
});

export type EntityRecord = z.infer<typeof EntityRecordSchema>;

// ---------------------------------------------------------------------------
// 2. Five-Axiom Data Contracts
// ---------------------------------------------------------------------------

export const SourceAuthoritySchema = z.enum(['settled', 'revision', 'tentative']);

export const SourceDocSchema = z.object({
  id: z.string().trim().min(1),
  path: z.string().trim().min(1),
  authority: SourceAuthoritySchema,
  sha256: z.string().trim().min(1),
});

export const SourceClaimTierSchema = z.enum(['spine', 'texture']);

export const PermanentFactSchema = z.object({
  id: z.string().trim().min(1),
  entity: z.string().trim().min(1),
  text: z.string().trim().min(1),
  tier: SourceClaimTierSchema,
  sources: z.array(z.string().trim().min(1)).default([]),
});

export const TimedFactSchema = z.object({
  id: z.string().trim().min(1),
  entity: z.string().trim().min(1),
  text: z.string().trim().min(1),
  temporal: TemporalRefSchema,
  tier: SourceClaimTierSchema,
  sources: z.array(z.string().trim().min(1)).default([]),
});

export const BeliefClaimSchema = z.object({
  id: z.string().trim().min(1),
  entity: z.string().trim().min(1),
  holder: z.string().trim().min(1),
  text: z.string().trim().min(1),
  temporal: TemporalRefSchema,
  sources: z.array(z.string().trim().min(1)).default([]),
});

export const SecretClaimSchema = z.object({
  id: z.string().trim().min(1),
  entity: z.string().trim().min(1),
  known_by: z.array(z.string().trim().min(1)).default([]),
  hidden_from: z.array(z.string().trim().min(1)).default([]),
  text: z.string().trim().min(1),
  temporal: TemporalRefSchema,
  sources: z.array(z.string().trim().min(1)).default([]),
});

export const SourceLedgerSchema = z.object({
  version: z.literal(1),
  archive_sha256: z.string().trim().min(1),
  phases: z.array(PhaseNodeSchema).default([]),
  entities: z.array(EntityRecordSchema).default([]),
  permanent_facts: z.array(PermanentFactSchema).default([]),
  timed_facts: z.array(TimedFactSchema).default([]),
  beliefs: z.array(BeliefClaimSchema).default([]),
  secrets: z.array(SecretClaimSchema).default([]),
  author_rules: z.array(z.object({ id: z.string(), text: z.string(), sources: z.array(z.string()) })).default([]),
  open_questions: z.array(z.object({ id: z.string(), text: z.string(), sources: z.array(z.string()) })).default([]),
  brainstorm_sections: z.array(z.string().trim().min(1)).default([]),
  revisions_applied: z
    .array(
      z.object({
        revision_text: z.string(),
        supersedes_ids: z.array(z.string()),
        replacement_ids: z.array(z.string()),
      })
    )
    .default([]),
});

export type SourceLedger = z.infer<typeof SourceLedgerSchema>;

export const T0SpecSchema = z.object({
  phase_id: z.string().trim().min(1).nullable(),
  branch: z.string().trim().min(1).nullable().optional(),
  premise: z.string().trim().min(1),
  premise_overrides: z.array(z.string().trim().min(1)).default([]),
  selected_by: z.enum(['user', 'auto_baseline']),
});

export type T0Spec = z.infer<typeof T0SpecSchema>;

export const MetaOperationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('steer_taste'), note: z.string().trim().min(1) }),
  z.object({ kind: z.literal('steer_defer'), description: z.string().trim().min(1), earliest_unit: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('steer_pivot'), target_unit: z.string().trim().min(1), instruction: z.string().trim().min(1) }),
]);

export const TurnInputSchema = z.object({
  kind: z.enum(['advance', 'action']),
  attempt: z.string().trim().min(1).optional(),
  rulings: z
    .object({
      world_constraints: z.array(z.string().trim().min(1)).optional(),
      authorized_events: z.array(z.string().trim().min(1)).optional(),
    })
    .optional(),
  framing_directives: z.array(z.string().trim().min(1)).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

// ---------------------------------------------------------------------------
// 3. Pure Graph / Arithmetic Temporal Evaluation (Zero Regexes)
// ---------------------------------------------------------------------------

function buildGraphReachability(phases: PhaseNode[]) {
  const byId = new Map(phases.map((p) => [p.id, p]));
  const usesDag = phases.some((p) => (p.parents?.length ?? 0) > 0);
  const children = new Map<string, string[]>();
  for (const p of phases) {
    for (const parent of p.parents ?? []) {
      const list = children.get(parent) ?? [];
      list.push(p.id);
      children.set(parent, list);
    }
  }

  const ancestorsOf = (id: string): Set<string> => {
    const out = new Set<string>();
    const stack = [...(byId.get(id)?.parents ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (out.has(cur) || !byId.has(cur)) continue;
      out.add(cur);
      for (const p of byId.get(cur)!.parents ?? []) stack.push(p);
    }
    return out;
  };

  const descendantsOf = (id: string): Set<string> => {
    const out = new Set<string>();
    const stack = [...(children.get(id) ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (out.has(cur) || !byId.has(cur)) continue;
      out.add(cur);
      for (const ch of children.get(cur) ?? []) stack.push(ch);
    }
    return out;
  };

  const orderOf = (id: string): number | null => {
    const node = byId.get(id);
    if (!node) return null;
    if (typeof node.order === 'number') return node.order;
    const idx = phases.indexOf(node);
    return idx >= 0 ? idx : null;
  };

  return { byId, usesDag, ancestorsOf, descendantsOf, orderOf };
}

export function evalTemporal(ref: TemporalRef, t0PhaseId: string | null, phases: PhaseNode[]): TemporalStatus {
  if (ref.kind === 'permanent') return 'permanent';
  if (ref.kind === 'untimed') return 'ambiguous';
  if (!t0PhaseId) return 'ambiguous';

  const { byId, usesDag, ancestorsOf, descendantsOf, orderOf } = buildGraphReachability(phases);
  if (!byId.has(t0PhaseId)) return 'ambiguous';

  if (!usesDag) {
    const t0 = orderOf(t0PhaseId);
    if (t0 === null) return 'ambiguous';

    if (ref.kind === 'point') {
      const p = orderOf(ref.phase_id);
      if (p === null) return 'ambiguous';
      return t0 > p ? 'prior' : t0 === p ? 'active' : 'future';
    }
    if (ref.kind === 'range') {
      const s = orderOf(ref.start_phase_id);
      const e = orderOf(ref.end_phase_id);
      if (s === null || e === null || s > e) return 'ambiguous';
      return t0 > e ? 'prior' : t0 >= s ? 'active' : 'future';
    }
    if (ref.kind === 'from') {
      const p = orderOf(ref.phase_id);
      if (p === null) return 'ambiguous';
      return t0 >= p ? 'active' : 'future';
    }
    if (ref.kind === 'after') {
      const p = orderOf(ref.phase_id);
      if (p === null) return 'ambiguous';
      return t0 > p ? 'active' : 'future';
    }
    if (ref.kind === 'before') {
      const p = orderOf(ref.phase_id);
      if (p === null) return 'ambiguous';
      return t0 >= p ? 'prior' : 'ambiguous';
    }
    return 'ambiguous';
  }

  // DAG branch evaluation
  const anc = ancestorsOf(t0PhaseId);
  const desc = descendantsOf(t0PhaseId);
  const rel = (id: string): 'before' | 'equal' | 'after' | 'other' | 'missing' => {
    if (!byId.has(id)) return 'missing';
    if (id === t0PhaseId) return 'equal';
    if (anc.has(id)) return 'before';
    if (desc.has(id)) return 'after';
    return 'other';
  };

  if (ref.kind === 'point') {
    const r = rel(ref.phase_id);
    if (r === 'before') return 'prior';
    if (r === 'equal') return 'active';
    if (r === 'after') return 'future';
    return r === 'other' ? 'excluded' : 'ambiguous';
  }
  if (ref.kind === 'from') {
    const r = rel(ref.phase_id);
    if (r === 'before' || r === 'equal') return 'active';
    if (r === 'after') return 'future';
    return r === 'other' ? 'excluded' : 'ambiguous';
  }
  if (ref.kind === 'after') {
    const r = rel(ref.phase_id);
    if (r === 'before') return 'active';
    if (r === 'equal' || r === 'after') return 'future';
    return r === 'other' ? 'excluded' : 'ambiguous';
  }
  if (ref.kind === 'before') {
    const r = rel(ref.phase_id);
    if (r === 'before' || r === 'equal') return 'prior';
    if (r === 'after') return 'ambiguous';
    return r === 'other' ? 'excluded' : 'ambiguous';
  }
  if (ref.kind === 'range') {
    const rs = rel(ref.start_phase_id);
    const re = rel(ref.end_phase_id);
    if (rs === 'missing' || re === 'missing') return 'ambiguous';
    if (rs === 'other' && re === 'other') return 'excluded';
    if (re === 'before') return 'prior';
    if ((rs === 'before' || rs === 'equal') && (re === 'equal' || re === 'after')) return 'active';
    if (rs === 'after') return 'future';
    return 'ambiguous';
  }
  return 'ambiguous';
}

export function isEntityAvailableAtT0(entity: EntityRecord, t0PhaseId: string | null, phases: PhaseNode[]): boolean {
  if (!entity.introduced) return true;
  const status = evalTemporal(entity.introduced, t0PhaseId, phases);
  return status === 'permanent' || status === 'prior' || status === 'active';
}

export interface PartitionedEntityView {
  entity: EntityRecord;
  available_at_t0: boolean;
  invariants: Array<{ id: string; text: string; tier: 'spine' | 'texture'; sources: string[] }>;
  stage: Array<{ id: string; text: string; tier: 'spine' | 'texture'; status: TemporalStatus; sources: string[] }>;
  showrunner_facts: Array<{ id: string; text: string; status: TemporalStatus; sources: string[] }>;
  beliefs: Array<{ id: string; holder: string; text: string; status: TemporalStatus; sources: string[] }>;
  secrets: Array<{ id: string; known_by: string[]; hidden_from: string[]; text: string; status: TemporalStatus; sources: string[] }>;
}

export function deriveAtT0(
  ledger: SourceLedger,
  t0: T0Spec,
  revealMode: 'serialized_horizon' | 'omniscient' = 'serialized_horizon'
): {
  entities: PartitionedEntityView[];
  lockedEntities: string[];
} {
  const bySlug = new Map<string, PartitionedEntityView>();
  for (const entity of ledger.entities) {
    bySlug.set(entity.slug, {
      entity,
      available_at_t0: isEntityAvailableAtT0(entity, t0.phase_id, ledger.phases),
      invariants: [],
      stage: [],
      showrunner_facts: [],
      beliefs: [],
      secrets: [],
    });
  }

  const ensureView = (slug: string): PartitionedEntityView => {
    const existing = bySlug.get(slug);
    if (existing) return existing;
    const created: PartitionedEntityView = {
      entity: { slug, name: slug, aliases: [], role: 'concept', prose_match: 'wikilink_only', introduced: null },
      available_at_t0: true,
      invariants: [],
      stage: [],
      showrunner_facts: [],
      beliefs: [],
      secrets: [],
    };
    bySlug.set(slug, created);
    return created;
  };

  for (const fact of ledger.permanent_facts) {
    ensureView(fact.entity).invariants.push({
      id: fact.id,
      text: fact.text,
      tier: fact.tier,
      sources: fact.sources,
    });
  }

  for (const fact of ledger.timed_facts) {
    const view = ensureView(fact.entity);
    const status = evalTemporal(fact.temporal, t0.phase_id, ledger.phases);
    if (status === 'excluded') continue;

    if (status === 'permanent') {
      view.invariants.push({ id: fact.id, text: fact.text, tier: fact.tier, sources: fact.sources });
    } else if (status === 'prior' || status === 'active' || revealMode === 'omniscient') {
      view.stage.push({ id: fact.id, text: fact.text, tier: fact.tier, status, sources: fact.sources });
    } else {
      // future or ambiguous -> fail closed to Planner/Showrunner
      view.showrunner_facts.push({ id: fact.id, text: fact.text, status, sources: fact.sources });
    }
  }

  // Beliefs and secrets NEVER enter Writer Stage under serialized_horizon, and carry explicit T0 status for Planner.
  for (const belief of ledger.beliefs) {
    const status = evalTemporal(belief.temporal, t0.phase_id, ledger.phases);
    if (status === 'excluded') continue;
    ensureView(belief.entity).beliefs.push({
      id: belief.id,
      holder: belief.holder,
      text: belief.text,
      status,
      sources: belief.sources,
    });
  }

  for (const secret of ledger.secrets) {
    const status = evalTemporal(secret.temporal, t0.phase_id, ledger.phases);
    if (status === 'excluded') continue;
    ensureView(secret.entity).secrets.push({
      id: secret.id,
      known_by: secret.known_by,
      hidden_from: secret.hidden_from,
      text: secret.text,
      status,
      sources: secret.sources,
    });
  }

  const entities = [...bySlug.values()];
  const lockedEntities = entities.filter((v) => !v.available_at_t0).map((v) => v.entity.slug);
  return { entities, lockedEntities };
}
