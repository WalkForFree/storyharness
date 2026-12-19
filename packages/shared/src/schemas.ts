import { z } from 'zod';

/**
 * Controls delivery cadence, player/reader agency boundaries, external engine authority,
 * and preferred execution cycle ('A' = Script-First, 'B' = Action-First).
 */
export const NarrativeProfileSchema = z.object({
  delivery_scope: z.string().min(1),
  agency_lock: z.boolean(),
  strict_engine_authority: z.boolean(),
  preDisplayVerify: z.boolean().optional(),
  preferred_cycle: z.enum(['A', 'B']),
  style_notes: z.string().optional(),
});
export type NarrativeProfile = z.infer<typeof NarrativeProfileSchema>;

/**
 * Genre-agnostic YAML frontmatter for entities/<slug>.md nodes and merged_into redirect stubs.
 */
export const EntityFrontmatterSchema = z
  .object({
    kind: z.string().min(1).optional(),
    status: z.string().min(1).default('active'),
    aliases: z.array(z.string().min(1)).optional(),
    links: z.array(z.string().min(1)).optional(),
    distinct_from: z.array(z.string().min(1)).optional(),
    merged_into: z.string().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.merged_into && !val.kind) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['kind'],
        message: 'Entity frontmatter must define "kind" unless "merged_into" is provided.',
      });
    }
  });
export type EntityFrontmatter = z.infer<typeof EntityFrontmatterSchema>;

const RELATION_CLAUSE_RE = /^(?:(?:after|before|parallel_with)\s+[a-z0-9_]+|unanchored)$/i;

/**
 * Validates relative causal relation strings such as "after unit_01",
 * "before unit_03, after unit_01", "parallel_with unit_02", or "unanchored".
 */
export function isValidUnitRelation(relation: string): boolean {
  const clauses = relation
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  if (clauses.length === 0) return false;
  return clauses.every((clause) => RELATION_CLAUSE_RE.test(clause));
}

/**
 * Lightweight YAML frontmatter for narrative units (units/*.md and staged/*.md).
 * Manual tags/entities arrays are strictly forbidden because entities are deterministically extracted.
 */
export const UnitFrontmatterSchema = z
  .object({
    strand: z.string().min(1).default('main'),
    relation: z
      .string()
      .min(1)
      .refine(isValidUnitRelation, {
        message:
          'Invalid relation. Expected comma-separated clauses of "after <id>", "before <id>", "parallel_with <id>", or "unanchored".',
      })
      .optional(),
    time_label: z.string().optional(),
    meaning: z.string().min(1),
  })
  .strict();
export type UnitFrontmatter = z.infer<typeof UnitFrontmatterSchema>;

/**
 * Bidirectional narrative debt entry tracked in debts.yaml.
 */
export const DebtEntrySchema = z.object({
  debt_id: z.string().min(1),
  type: z.enum(['UNEXPLAINED_DEBT', 'DEFERRED', 'FORWARD_PREREQUISITE']),
  summary: z.string().min(1),
  entities: z.array(z.string().min(1)).default([]),
  status: z.enum(['OPEN', 'DEFERRED', 'RESOLVED']),
  created_unit: z.union([z.number().int().nonnegative(), z.string().min(1)]),
  earliest_unit: z.number().int().nonnegative().optional(),
  rule: z.string().min(1).optional(),
  candidate_explanations: z.array(z.string().min(1)).optional(),
  resolution: z.string().min(1).optional(),
});
export type DebtEntry = z.infer<typeof DebtEntrySchema>;

/**
 * Supported top-level shapes for debts.yaml (either an array or { debts: [...] }).
 */
export const DebtsFileSchema = z.union([
  z.array(DebtEntrySchema),
  z.object({
    debts: z.array(DebtEntrySchema),
  }),
]);
export type DebtsFile = z.infer<typeof DebtsFileSchema>;

/**
 * Qualitative story event emitted to external game engines in turn_events.json.
 */
export const StoryEventSchema = z.object({
  type: z.string().min(1),
  actor: z.string().min(1).optional(),
  target: z.string().min(1).optional(),
  direction: z.string().min(1).optional(),
  intensity: z.union([z.number(), z.string()]).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type StoryEvent = z.infer<typeof StoryEventSchema>;

/**
 * Turn outcome signals produced by Slot 2 for macroplot escalation and external consumers.
 */
export const TurnOutcomeSignalsSchema = z.object({
  plot_significance: z.enum(['major', 'minor']),
  events: z.array(StoryEventSchema),
});
export type TurnOutcomeSignals = z.infer<typeof TurnOutcomeSignalsSchema>;

/**
 * Headless API inbound turn request contract.
 */
export const TurnRequestSchema = z.object({
  external_input: z.string(),
  world_constraints: z
    .union([z.string(), z.array(z.string()), z.record(z.string(), z.unknown())])
    .optional(),
  narrative_profile: NarrativeProfileSchema.partial().optional(),
  taste_notes: z.array(z.string()).optional(),
  veto: z.array(z.string()).optional(),
  cycle: z.enum(['A', 'B']).optional(),
  waitForSignals: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type TurnRequest = z.infer<typeof TurnRequestSchema>;

/**
 * Headless API outbound turn result contract.
 */
export const StoryResultSchema = z.object({
  unit_id: z.string().min(1),
  text: z.string(),
  turn_events: TurnOutcomeSignalsSchema,
  cycle: z.enum(['A', 'B']),
  staged: z.boolean().default(false),
  committed: z.boolean().default(false),
  warnings: z.array(z.string()).default([]),
});
export type StoryResult = z.infer<typeof StoryResultSchema>;
