import { z } from 'zod';

export type GenesisStep = 'repo' | 'archives' | 'entities' | 'intent' | 'unit_00';
export type GenesisStepStatus = 'pending' | 'skipped' | 'running' | 'done' | 'failed';
export interface GenesisCheckpoints { repo: boolean; archives: boolean; entities: boolean; authorIntent: boolean; unit00: boolean }
export interface StorySummary {
  id: string; status: 'ready' | 'incomplete'; unitCount: number; checkpoints: GenesisCheckpoints;
  lastPhase?: string; lastError?: string; lastCode?: string; ingestCompleted?: boolean; updatedAt?: string; premisePreview?: string;
}

export interface StoryRecoveryState {
  hasPendingReconcile: boolean;
  pendingReason?: string;
  stagedUnit?: string;
  hasFreehandTranscript?: boolean;
  freehandTranscriptMessages?: number;
}

/**
 * Controls delivery cadence, player/reader agency boundaries, external engine authority,
 * and preferred execution cycle ('A' = Script-First, 'B' = Action-First).
 */
export const NarrativeProfileSchema = z.object({
  /** Display name only; it does not steer the prose. */
  title: z.string().optional(),
  delivery_scope: z.string().min(1),
  agency_lock: z.boolean(),
  strict_engine_authority: z.boolean(),
  preDisplayVerify: z.boolean().optional(),
  preferred_cycle: z.enum(['A', 'B']),
  style_notes: z.string().optional(),
  beat_queue_max: z.number().int().min(1).max(12).optional(),
  chapter_markers: z.boolean().optional(),
});
export type NarrativeProfile = z.infer<typeof NarrativeProfileSchema>;

export const NarrativePresetSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/, 'Preset id must use lowercase letters, digits, "-" or "_".'),
  label: z.string().trim().min(1).max(60),
  description: z.string().trim().max(200).optional(),
  profile: NarrativeProfileSchema,
});
export type NarrativePreset = z.infer<typeof NarrativePresetSchema>;

export const NarrativePresetsFileSchema = z.object({
  presets: z.array(NarrativePresetSchema).default([]),
});
export type NarrativePresetsFile = z.infer<typeof NarrativePresetsFileSchema>;

export interface NarrativeProfilePreset {
  id: string;
  label: string;
  description?: string;
  profile: NarrativeProfile;
  builtIn?: boolean;
}

/**
 * Shared non-locking narrative profile presets used by backend, tests, and web UI.
 */
export const NARRATIVE_PROFILE_PRESETS: readonly NarrativeProfilePreset[] = [
  {
    id: 'long_form_novel',
    label: 'Long-Form Novel',
    description: 'Script-first multi-chapter pacing with longer beat lookahead.',
    profile: {
      delivery_scope: 'Long-form narrative',
      preferred_cycle: 'A',
      beat_queue_max: 6,
      chapter_markers: true,
      agency_lock: false,
      strict_engine_authority: false,
    },
  },
  {
    id: 'episodic_serial',
    label: 'Episodic / Serial',
    description: 'Tight episodic scenes with 3-beat arcs and chapter markers.',
    profile: {
      delivery_scope: 'Tight episodic scenes',
      preferred_cycle: 'A',
      beat_queue_max: 3,
      chapter_markers: true,
      agency_lock: false,
      strict_engine_authority: false,
    },
  },
  {
    id: 'interactive_choice',
    label: 'Interactive / Discovery',
    description: 'Action-first scene-by-scene play protecting reader/player agency.',
    profile: {
      delivery_scope: 'Interactive scene-by-scene',
      preferred_cycle: 'B',
      beat_queue_max: 2,
      chapter_markers: false,
      agency_lock: true,
      strict_engine_authority: false,
    },
  },
  {
    id: 'engine_ttrpg',
    label: 'Engine-Driven TTRPG',
    description: 'Tactical turn outcomes with strict external engine authority.',
    profile: {
      delivery_scope: 'Tactical turn outcome',
      preferred_cycle: 'B',
      beat_queue_max: 1,
      chapter_markers: false,
      agency_lock: true,
      strict_engine_authority: true,
    },
  },
];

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
    /** Backlink to the authoritative archive section, e.g. "[[archives/bible/sections/cast.md]]". */
    source: z.string().optional(),
  })
  .passthrough()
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
 * Passthrough allows custom story keys (e.g., pov, motif, location_note) while
 * still enforcing required `meaning` and valid relative `relation` syntax.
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
    chapter_title: z.string().trim().min(1).optional(),
    meaning: z.string().min(1),
  })
  .passthrough();
export type UnitFrontmatter = z.infer<typeof UnitFrontmatterSchema>;

/**
 * Externalized model profile separating environment backstops from model crutches.
 */
export const ModelProfileSchema = z.object({
  name: z.string().min(1).optional(),
  execution_mode: z.enum(['split_slots', 'freehand_single']).default('split_slots'),
  tools: z.array(z.enum(['bash', 'str_replace'])).min(1).default(['bash', 'str_replace']),
  include_layout_examples: z.boolean().default(true),
  /** Caps parallel genesis_entities requests; also the worker count when /props reports no slots. */
  genesis_concurrency: z.number().int().positive().optional(),
  /** Caps the slot divisor used for sequential KV/desk/preload budgets (burst slots stay usable for genesis). */
  budget_slots: z.number().int().positive().optional(),
  /** Caps normal concurrent active slots outside genesis batching (defaults to 2 in SlotScheduler). */
  runtime_concurrency: z.number().int().positive().optional(),
  reasoning: z
    .object({
      slot0_enable_thinking: z.boolean().default(false),
      // Budgets: -1 = unrestricted, 0 = off, > 0 = capped.
      slot0_thinking_budget_tokens: z.number().int().min(-1).optional(),
      slot1_tool_budget_tokens: z.number().int().min(-1).default(128),
      slot1_non_tool_enable_thinking: z.boolean().default(false),
      slot1_non_tool_thinking_budget_tokens: z.number().int().min(-1).optional(),
      slot2_tool_budget_tokens: z.number().int().min(-1).default(128),
      budget_message: z.string().default('\n\nI have enough to act now.\n'),
      /** Reasoning tags for raw /completion; omit for <think> / </think> models. */
      thinking_tags: z.object({ start: z.string().min(1), end: z.string().min(1) }).optional(),
    })
    .default({}),
  samplers: z
    .object({
      dry_multiplier: z.number().nonnegative().optional(),
      min_p: z.number().min(0).max(1).optional(),
      repeat_penalty: z.number().positive().optional(),
      temperature_prose: z.number().nonnegative().optional(),
      temperature_tool: z.number().nonnegative().optional(),
    })
    .default({}),
  ratios: z
    .object({
      desk_showrunner_ratio: z.number().gt(0).max(1).default(0.15),
      desk_stage_ratio: z.number().gt(0).max(1).default(0.05),
      rolling_prose_ratio: z.number().gt(0).max(1).default(0.15),
      compaction_warn_ratio: z.number().gt(0).max(1).default(0.75),
    })
    .default({}),
  safety: z
    .object({
      default_timeout_s: z.number().int().positive().default(30),
      max_timeout_s: z.number().int().positive().default(300),
      safety_max_steps: z.number().int().positive().default(25),
      fallback_n_ctx: z.number().int().positive().default(24576),
    })
    .default({}),
});
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

/**
 * Effective budget for a slot with an on/off switch: the switch wins when off; when on,
 * an unset budget means unrestricted (-1).
 */
export function resolveThinkingBudget(enabled: boolean, budget?: number): number {
  return enabled ? budget ?? -1 : 0;
}

export interface DerivedContextBudgets {
  nCtx: number;
  slotCount: number;
  slotCtx: number;
  deskShowrunnerTokens: number;
  deskStageTokens: number;
  rollingProseTokens: number;
  compactionWarnTokens: number;
  hardCompactionTokens: number;
}

/**
 * Derives soft context, desk, rolling-prose, and compaction token targets dynamically
 * from llama-server `n_ctx` and active slot count.
 */
export function deriveContextBudgets(
   profile: ModelProfile,
   nCtx: number,
   slotCount = 1
 ): DerivedContextBudgets {
   const safeNCtx = Math.max(1024, Math.floor(nCtx));
   const rawSlots = Math.max(1, Math.floor(slotCount));
   const safeSlots = profile.budget_slots
    ? Math.max(1, Math.min(rawSlots, Math.floor(profile.budget_slots)))
    : rawSlots;
   const slotCtx = Math.max(1024, Math.floor(safeNCtx / safeSlots));
  return {
    nCtx: safeNCtx,
    slotCount: safeSlots,
    slotCtx,
    deskShowrunnerTokens: Math.max(256, Math.floor(slotCtx * profile.ratios.desk_showrunner_ratio)),
    deskStageTokens: Math.max(128, Math.floor(slotCtx * profile.ratios.desk_stage_ratio)),
    rollingProseTokens: Math.max(256, Math.floor(slotCtx * profile.ratios.rolling_prose_ratio)),
    compactionWarnTokens: Math.max(512, Math.floor(slotCtx * profile.ratios.compaction_warn_ratio)),
    hardCompactionTokens: Math.max(768, Math.floor(slotCtx * 0.92)),
  };
}

/** llama-server `/props` facts that budgets are derived from. */
export interface ContextProps {
  nCtx: number;
  totalSlots: number;
  source: 'props' | 'fallback';
}

/**
 * deriveContextBudgets() from `/props`. A fallback result's slot count is a placeholder, so
 * the profile's budget_slots (else the execution mode's usual layout) stands in for it.
 */
export function deriveBudgetsFromProps(profile: ModelProfile, props: ContextProps): DerivedContextBudgets {
  const slots = props.source === 'props'
    ? props.totalSlots
    : profile.budget_slots ?? (profile.execution_mode === 'freehand_single' ? 1 : 3);
  return deriveContextBudgets(profile, props.nCtx, slots);
}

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

/** Optional per-story hints for the Genesis compiler; anything omitted is derived from the work. */
export const GenesisTaxonomyConfigSchema = z.object({
  entity_kinds: z.array(z.string().trim().min(1)).optional(),
  t0_override: z.string().trim().min(1).optional(),
  epistemic_notes: z.string().optional(),
  time_notes: z.string().optional(),
});
export type GenesisTaxonomyConfig = z.infer<typeof GenesisTaxonomyConfigSchema>;

/** Genesis Layer 1 brief: archive-only, T0-independent reading guide. */
export const ArchiveBriefSchema = z.object({
  entity_kinds: z.array(z.string()).default([]),
  time_scheme: z.string().default(''),
  epistemic_cues: z.string().default(''),
  seed_entities: z
    .array(z.object({ slug: z.string().min(1), kind: z.string().default(''), aliases: z.array(z.string()).optional() }))
    .default([]),
  /** Set by the harness, never by the model: the brief call saw the whole work with safe headroom. */
  full_bible_seen: z.boolean().default(false),
});
export type ArchiveBrief = z.infer<typeof ArchiveBriefSchema>;
export const WorkReadingBriefSchema = ArchiveBriefSchema;
export type WorkReadingBrief = ArchiveBrief;

export const CLAIM_TAGS = ['FACT', 'BELIEF', 'SECRET', 'CRAFT', 'OPEN'] as const;
export type ClaimTag = (typeof CLAIM_TAGS)[number];

/** Genesis Pass 0 output for one archive section: which numbered blocks belong to which bucket. */
export const SectionRouteSchema = z.object({
  /** Hash of the section text the block numbers refer to. */
  hash: z.string(),
  buckets: z.record(z.string(), z.array(z.number().int().positive())),
  /** Modifiers per bucket: the subset of its blocks that is undecided, or revises earlier text. */
  open: z.record(z.string(), z.array(z.number().int().positive())),
  override: z.record(z.string(), z.array(z.number().int().positive())),
});
export type SectionRoute = z.infer<typeof SectionRouteSchema>;

/** Genesis Layer 2A output: projects User Premise + Author Intent onto the work's timeline/branches. */
export const ProjectionSpecSchema = z.object({
  t0_state: z.string(),
  /** Labels of phases that ended or passed before T0. */
  established_prior: z.array(z.string()),
  /** Labels of the phase T0 is in. */
  active_now: z.array(z.string()),
  deferred_after_t0: z.array(z.string()),
  excluded_by_premise: z.array(z.string()),
  projection_notes: z.string(),
});
export type ProjectionSpec = z.infer<typeof ProjectionSpecSchema>;
