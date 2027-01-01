import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  CompactClaimSchema,
  CompactClaimsPayloadSchema,
  expandCompactClaim,
  PhaseT0MapSchema,
  TriageResultSchema,
  type CompactClaim,
  type PhaseT0Map,
  type StructuredClaim,
  type TriageResult,
} from '@story-harness/shared';
import { countTokens, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { bulletKey } from './genesisSeeding.ts';

export interface PromptPair {
  system: string;
  user: string;
}

export interface Stage01Section {
  path: string;
  text: string;
  heading?: string;
}

export interface Stage01CompletionOptions {
  role: 'showrunner' | 'assistant' | 'writer';
  jsonSchema?: Record<string, unknown>;
  enableThinking?: boolean;
  reasoningBudgetTokens?: number;
  maxTokens?: number;
  temperature?: number;
  phase: string;
}

export interface Stage01Runner {
  onProgress?: (event: { type: string; [key: string]: unknown }) => void;
  complete(prompt: PromptPair, options: Stage01CompletionOptions): Promise<string>;
  slotCtx(): Promise<number>;
  concurrency(): Promise<number>;
  stateDir: string;
  promptsDir: string;
}

export interface SectionManifest {
  path: string;
  title: string;
  tokens: number;
  subheadings: string[];
  preview: string;
}

export interface ExtractionBatch {
  bundle: string;
  sections: Stage01Section[];
  inputTokens: number;
}

export type Stage01Plan =
  | { mode: 'single' | 'clustered'; batches: ExtractionBatch[] }
  | { mode: 'chunked'; reason: string };

const STAGE01_CACHE_VERSION = 1;
const INPUT_BUDGET_RATIO = 0.45;
const OVERHEAD_TOKENS = 1600;
const MAX_CLUSTER_BATCHES = 12;

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function readPrompt(promptsDir: string, name: string): string {
  return readTextNormalized(path.join(promptsDir, name));
}

function extractSubheadings(body: string): string[] {
  return body
    .split('\n')
    .filter((l) => /^#{1,3}\s+/.test(l))
    .map((l) => l.trim())
    .slice(0, 12);
}

function buildPreview(body: string, headTokens = 120, tailTokens = 60): string {
  const lines = body.split('\n');
  const head: string[] = [];
  let tok = 0;
  for (const line of lines) {
    const t = countTokens(line);
    if (tok + t > headTokens && head.length > 0) break;
    head.push(line);
    tok += t;
  }
  const tail: string[] = [];
  let tailTok = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const line = lines[i]!;
    const t = countTokens(line);
    if (tailTok + t > tailTokens && tail.length > 0) break;
    tail.unshift(line);
    tailTok += t;
  }
  return tail.length > 0 ? `${head.join('\n')}\n...\n${tail.join('\n')}` : head.join('\n');
}

export function buildSectionManifests(sections: Stage01Section[]): SectionManifest[] {
  return sections
    .filter((s) => s.text.trim().length > 0)
    .map((s) => {
      const subheadings = extractSubheadings(s.text);
      const title = subheadings[0]?.replace(/^#+\s*/, '') ?? path.basename(s.path, '.md');
      return {
        path: s.path,
        title,
        tokens: countTokens(s.text),
        subheadings,
        preview: buildPreview(s.text),
      };
    });
}

const BRAINSTORM_TITLE_RE = /(?:open[_\s-]?questions?|brainstorm|ideas?|scratchpad|tbd|todo)/i;
const CANON_TITLE_RE = /(?:timeline|world|magic|system|law|rule|character|cast|arc|lore|bio)/i;

/**
 * Stress-Test #1 firewall: never auto-quarantine a section to brainstorm unless
 * heading/preview are clearly non-canon and have no canonical subheadings.
 */
export function enforceTriageSafety(
  triage: TriageResult,
  manifests: SectionManifest[]
): TriageResult {
  const byPath = new Map(manifests.map((m) => [m.path, m]));
  const sections = triage.sections.map((sec) => {
    if (sec.role !== 'brainstorm') return sec;
    const m = byPath.get(sec.path);
    if (!m) return { ...sec, role: 'mixed' as const, bundle: 'world_and_rules' };
    const hasBrainstormTitle = BRAINSTORM_TITLE_RE.test(sec.path) || BRAINSTORM_TITLE_RE.test(m.title);
    const hasCanonSubheading = m.subheadings.some((h) => CANON_TITLE_RE.test(h) && !BRAINSTORM_TITLE_RE.test(h));
    if (!hasBrainstormTitle || hasCanonSubheading) {
      return {
        ...sec,
        role: 'mixed' as const,
        bundle: sec.bundle === 'none' ? 'world_and_rules' : sec.bundle,
      };
    }
    return sec;
  });
  return { ...triage, sections };
}

/**
 * Stress-Test #3 salvager: recovers complete `{...}` claim objects inside `"c": [`
 * when a response truncates mid-array.
 */
export function parseClaimsWithSalvage(raw: string): {
  claims: CompactClaim[];
  truncated: boolean;
} {
  const trimmed = raw.trim();
  try {
    const parsed = CompactClaimsPayloadSchema.parse(JSON.parse(trimmed));
    return { claims: parsed.c, truncated: false };
  } catch {
    const keyIdx = trimmed.search(/"c"\s*:\s*\[/);
    if (keyIdx < 0) return { claims: [], truncated: true };
    const arrStart = trimmed.indexOf('[', keyIdx);
    const salvaged: CompactClaim[] = [];
    let depth = 0;
    let objStart = -1;
    let inString = false;
    let escaped = false;

    for (let i = arrStart + 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') {
        if (depth === 0) objStart = i;
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0 && objStart >= 0) {
          const slice = trimmed.slice(objStart, i + 1);
          try {
            const candidate = CompactClaimSchema.safeParse(JSON.parse(slice));
            if (candidate.success) salvaged.push(candidate.data);
          } catch {
            // Skip malformed object.
          }
          objStart = -1;
        }
      } else if (ch === ']' && depth === 0) {
        break;
      }
    }
    return { claims: salvaged, truncated: true };
  }
}

/**
 * Stress-Test #2 budgeter: computes Mode 1 / Mode 2 / Mode 3 (`chunked`)
 * enforcing input <= 0.45 * slotCtx and splitting oversized bundles cleanly.
 */
export function planStage1Batches(
  sections: Stage01Section[],
  triage: TriageResult,
  overrideTokens: number,
  slotCtx: number
): Stage01Plan {
  const byPath = new Map(sections.map((s) => [s.path, s]));
  const activeSections = triage.sections
    .filter((s) => s.role === 'canonical' || s.role === 'mixed')
    .map((s) => ({ meta: s, data: byPath.get(s.path) }))
    .filter((entry): entry is { meta: TriageResult['sections'][number]; data: Stage01Section } => Boolean(entry.data));

  const maxInputTokens = Math.max(2000, Math.floor(slotCtx * INPUT_BUDGET_RATIO) - OVERHEAD_TOKENS - overrideTokens);
  const totalCanonTokens = activeSections.reduce((sum, entry) => sum + countTokens(entry.data.text), 0);

  if (totalCanonTokens <= maxInputTokens * 0.8) {
    return {
      mode: 'single',
      batches: [{ bundle: 'all', sections: activeSections.map((e) => e.data), inputTokens: totalCanonTokens }],
    };
  }

  const byBundle = new Map<string, Stage01Section[]>();
  for (const entry of activeSections) {
    const bundle = entry.meta.bundle === 'none' ? 'world_and_rules' : entry.meta.bundle;
    const list = byBundle.get(bundle) ?? [];
    list.push(entry.data);
    byBundle.set(bundle, list);
  }

  const batches: ExtractionBatch[] = [];
  for (const [bundle, group] of byBundle) {
    let current: Stage01Section[] = [];
    let currentTokens = 0;

    for (const sec of group) {
      const secTokens = countTokens(sec.text);
      if (secTokens > maxInputTokens) {
        return { mode: 'chunked', reason: `Section ${sec.path} (${secTokens}t) exceeds batch cap (${maxInputTokens}t)` };
      }
      if (current.length > 0 && currentTokens + secTokens > maxInputTokens) {
        batches.push({ bundle, sections: current, inputTokens: currentTokens });
        current = [sec];
        currentTokens = secTokens;
      } else {
        current.push(sec);
        currentTokens += secTokens;
      }
    }
    if (current.length > 0) batches.push({ bundle, sections: current, inputTokens: currentTokens });
  }

  if (batches.length > MAX_CLUSTER_BATCHES) {
    return { mode: 'chunked', reason: `Batch count (${batches.length}) exceeds Mode 2 threshold` };
  }

  return { mode: 'clustered', batches };
}

function normalizeTokenLookup(text: string): string[] {
  return text.toLowerCase().match(/\b[a-z]{0,4}\d+[a-z0-9]*\b/g) ?? [];
}

function resolveEntitySlug(raw: string, triage: TriageResult): string {
  const cleaned = raw.trim().toLowerCase();
  for (const item of triage.entity_catalog) {
    if (item.slug.toLowerCase() === cleaned) return item.slug;
    if (item.name.trim().toLowerCase() === cleaned) return item.slug;
    if (item.aliases.some((a) => a.trim().toLowerCase() === cleaned)) return item.slug;
  }
  return cleaned.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'misc';
}

function wordOverlap(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  const wordsB = new Set(b.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let shared = 0;
  for (const w of wordsA) if (wordsB.has(w)) shared++;
  return shared / Math.min(wordsA.size, wordsB.size);
}

/**
 * Applies deterministic T0 deferral firewall, holder fail-closed guard,
 * override replacement, and deduplication across all claims.
 */
export function postProcessClaims(
  rawClaims: StructuredClaim[],
  triage: TriageResult,
  phaseT0: PhaseT0Map
): {
  claims: StructuredClaim[];
  supersededAudit: Array<{ replaced: string; by: string }>;
} {
  const deferredIds = new Set(phaseT0.deferred.map((id) => id.toLowerCase()));
  const reachedIds = new Set([...phaseT0.prior, ...phaseT0.active].map((id) => id.toLowerCase()));
  const deferredMarkers = new Set<string>();
  for (const item of triage.phase_catalog) {
    if (!deferredIds.has(item.id.toLowerCase()) || reachedIds.has(item.id.toLowerCase())) continue;
    for (const m of item.markers) {
      deferredMarkers.add(m.toLowerCase());
      for (const tok of normalizeTokenLookup(m)) deferredMarkers.add(tok);
    }
  }

  const normalized: StructuredClaim[] = rawClaims.map((claim) => {
    const entity = resolveEntitySlug(claim.entity, triage);
    let phase_status = claim.phase_status;

    const refLower = claim.phase_ref?.toLowerCase();
    if (refLower && deferredIds.has(refLower) && !reachedIds.has(refLower)) {
      phase_status = 'deferred';
    } else if (phase_status !== 'deferred') {
      const hintTokens = [
        ...(claim.phase_note ? normalizeTokenLookup(claim.phase_note) : []),
        ...(claim.phase_note ? [claim.phase_note.toLowerCase()] : []),
      ];
      if (hintTokens.some((tok) => deferredMarkers.has(tok))) {
        phase_status = 'deferred';
      }
    }

    const holder =
      (claim.epistemic === 'belief' || claim.epistemic === 'secret') && !claim.holder
        ? 'unknown'
        : claim.holder;

    return { ...claim, entity, phase_status, holder };
  });

  const overrides = normalized.filter((c) => c.override);
  const supersededAudit: Array<{ replaced: string; by: string }> = [];
  const droppedIndices = new Set<number>();

  for (const ov of overrides) {
    if (!ov.supersedes) continue;
    for (let i = 0; i < normalized.length; i++) {
      const cand = normalized[i]!;
      if (cand.override || cand.entity !== ov.entity || droppedIndices.has(i)) continue;
      if (wordOverlap(cand.text, ov.supersedes) >= 0.6) {
        droppedIndices.add(i);
        supersededAudit.push({ replaced: cand.text, by: ov.text });
      }
    }
  }

  const deduped = new Map<string, StructuredClaim>();
  for (let i = 0; i < normalized.length; i++) {
    if (droppedIndices.has(i)) continue;
    const claim = normalized[i]!;
    const key = `${claim.entity}::${claim.epistemic}::${bulletKey(claim.text)}`;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, claim);
    } else {
      const mergedSources = [...new Set([...prev.sources, ...claim.sources])];
      deduped.set(key, claim.override && !prev.override ? { ...claim, sources: mergedSources } : { ...prev, sources: mergedSources });
    }
  }

  return { claims: [...deduped.values()], supersededAudit };
}

export async function runStage01Triage(
  runner: Stage01Runner,
  sections: Stage01Section[],
  cacheKeySeed: string
): Promise<{ triage: TriageResult; manifests: SectionManifest[] }> {
  runner.onProgress?.({ type: 'stage', stage: 'triage', label: 'Triaging archive sections', done: 0, total: 1 });
  const manifests = buildSectionManifests(sections);
  const promptText = readPrompt(runner.promptsDir, 'genesis_triage.md');
  const cachePath = path.join(
    runner.stateDir,
    'archive-ir',
    `triage_${sha256(`${STAGE01_CACHE_VERSION}:${cacheKeySeed}:${promptText}`).slice(0, 16)}.json`
  );
  if (fs.existsSync(cachePath)) {
    const cached = TriageResultSchema.safeParse(JSON.parse(readTextNormalized(cachePath)));
    if (cached.success) {
      runner.onProgress?.({ type: 'stage', stage: 'triage', label: 'Triaging archive sections', done: 1, total: 1 });
      return { triage: enforceTriageSafety(cached.data, manifests), manifests };
    }
  }

  const raw = await runner.complete(
    {
      system: promptText,
      user: `Archive Sections:\n${JSON.stringify(manifests, null, 2)}`,
    },
    {
      role: 'showrunner',
      enableThinking: true,
      reasoningBudgetTokens: 512,
      temperature: 0.1,
      phase: 'genesis_triage',
      jsonSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['sections', 'phase_catalog', 'entity_catalog'],
        properties: {
          sections: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['path', 'role', 'bundle'],
              properties: {
                path: { type: 'string' },
                role: { type: 'string', enum: ['canonical', 'mixed', 'override', 'brainstorm', 'meta'] },
                bundle: { type: 'string' },
                reason: { type: 'string' },
              },
            },
          },
          phase_catalog: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'label', 'markers'],
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                markers: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          entity_catalog: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['slug', 'name', 'aliases', 'role', 'kind', 'available_at_t0'],
              properties: {
                slug: { type: 'string' },
                name: { type: 'string' },
                aliases: { type: 'array', items: { type: 'string' } },
                role: { type: 'string', enum: ['cast', 'faction', 'setting', 'rule', 'item', 'concept', 'other'] },
                kind: { type: 'string' },
                available_at_t0: { type: 'boolean' },
              },
            },
          },
        },
      },
    }
  );

  const safe = enforceTriageSafety(TriageResultSchema.parse(JSON.parse(raw)), manifests);
  runner.onProgress?.({ type: 'stage', stage: 'triage', label: 'Triaging archive sections', done: 1, total: 1 });
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  writeTextNormalized(cachePath, `${JSON.stringify(safe, null, 2)}\n`);
  return { triage: safe, manifests };
}

export async function runStage01PhaseT0(
  runner: Stage01Runner,
  triage: TriageResult,
  premise: string,
  authorIntent: string
): Promise<PhaseT0Map> {
  if (triage.phase_catalog.length === 0) {
    return PhaseT0MapSchema.parse({});
  }
  const promptText = readPrompt(runner.promptsDir, 'genesis_phase_t0.md');
  const raw = await runner.complete(
    {
      system: promptText,
      user: [
        `User Premise:\n${premise}`,
        `Author Intent:\n${authorIntent}`,
        `Phase Catalog:\n${JSON.stringify(triage.phase_catalog, null, 2)}`,
      ].join('\n\n'),
    },
    {
      role: 'showrunner',
      enableThinking: true,
      reasoningBudgetTokens: 512,
      temperature: 0.1,
      phase: 'genesis_phase_t0',
      jsonSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prior', 'active', 'deferred', 'excluded_by_premise'],
        properties: {
          prior: { type: 'array', items: { type: 'string' } },
          active: { type: 'array', items: { type: 'string' } },
          deferred: { type: 'array', items: { type: 'string' } },
          excluded_by_premise: { type: 'array', items: { type: 'string' } },
        },
      },
    }
  );
  return PhaseT0MapSchema.parse(JSON.parse(raw));
}

export async function compileStructuredCanon(
  runner: Stage01Runner,
  repoDir: string,
  sections: Stage01Section[],
  triage: TriageResult,
  phaseT0: PhaseT0Map,
  plan: Extract<Stage01Plan, { mode: 'single' | 'clustered' }>
): Promise<{
  lockedEntities: string[];
  craftBullets: string[];
  claimsCount: number;
}> {
  const byPath = new Map(sections.map((s) => [s.path, s]));
  const overrideSections = triage.sections
    .filter((s) => s.role === 'override')
    .map((s) => byPath.get(s.path))
    .filter((s): s is Stage01Section => Boolean(s));
  const overrideBlock = overrideSections.map((s) => `### ${s.path}\n${s.text}`).join('\n\n');

  const brainstormSections = triage.sections
    .filter((s) => s.role === 'brainstorm')
    .map((s) => byPath.get(s.path))
    .filter((s): s is Stage01Section => Boolean(s));

  const extractPrompt = readPrompt(runner.promptsDir, 'genesis_extract.md');
  const rawClaims: StructuredClaim[] = [];
  const maxActive = Math.min(2, Math.max(1, await runner.concurrency()));
  const queue = [...plan.batches];
  let completedBatches = 0;
  const totalBatches = plan.batches.length;

  const runBatch = async (batch: ExtractionBatch, stepIndex: number): Promise<void> => {
    runner.onProgress?.({ type: 'step_start', step: stepIndex + 1, maxSteps: totalBatches, phase: `genesis_extract_${batch.bundle}` });
    const sourcePaths = batch.sections.map((s) => s.path);
    const body = batch.sections.map((s) => `=== SECTION: ${s.path} ===\n${s.text}`).join('\n\n');
    const userPrompt = [
      `Bundle Focus: ${batch.bundle}`,
      `Entity Catalog:\n${JSON.stringify(triage.entity_catalog)}`,
      `Phase Catalog:\n${JSON.stringify(triage.phase_catalog)}`,
      overrideBlock ? `HIGH-PRECEDENCE OVERRIDES:\n${overrideBlock}` : '',
      `Archive Text:\n${body}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const raw = await runner.complete(
      { system: extractPrompt, user: userPrompt },
      {
        role: 'assistant',
        enableThinking: false,
        temperature: 0.1,
        phase: `genesis_extract_${batch.bundle}`,
        jsonSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['c'],
          properties: {
            c: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['e', 't', 'tier', 'ep', 'ps'],
                properties: {
                  e: { type: 'string' },
                  t: { type: 'string' },
                  tier: { type: 'string', enum: ['A', 'B'] },
                  ep: { type: 'string', enum: ['fact', 'belief', 'secret', 'craft', 'open'] },
                  h: { type: ['string', 'null'] },
                  ps: { type: 'string', enum: ['timeless', 'prior', 'active', 'deferred', 'unknown'] },
                  pr: { type: ['string', 'null'] },
                  pn: { type: ['string', 'null'] },
                  ov: { type: 'boolean' },
                  sup: { type: ['string', 'null'] },
                },
              },
            },
          },
        },
      }
    );

    const parsed = parseClaimsWithSalvage(raw);
    for (const c of parsed.claims) {
      rawClaims.push(expandCompactClaim(c, sourcePaths));
    }
    completedBatches++;
    runner.onProgress?.({ type: 'step_done', step: stepIndex + 1, maxSteps: totalBatches, phase: `genesis_extract_${batch.bundle}` });
    runner.onProgress?.({ type: 'stage', stage: 'extract', label: 'Extracting canon claims', done: completedBatches, total: totalBatches });
  };

  let nextStepIndex = 0;
  const workers = Array.from({ length: Math.min(maxActive, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      const stepIndex = nextStepIndex++;
      if (next) await runBatch(next, stepIndex);
    }
  });
  await Promise.all(workers);

  const { claims, supersededAudit } = postProcessClaims(rawClaims, triage, phaseT0);
  if (supersededAudit.length > 0) {
    const auditPath = path.join(runner.stateDir, 'archive-ir', 'overrides-applied.json');
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });
    writeTextNormalized(auditPath, `${JSON.stringify(supersededAudit, null, 2)}\n`);
  }

  const openClaims = claims.filter((c) => c.epistemic === 'open');
  const craftBullets = claims.filter((c) => c.epistemic === 'craft').map((c) => c.text);
  const entityClaims = claims.filter((c) => c.epistemic !== 'open' && c.epistemic !== 'craft');

  if (brainstormSections.length > 0 || openClaims.length > 0) {
    const lines = [
      '# Brainstorm & Open Questions (Non-Canon)',
      '',
      ...brainstormSections.map((s) => `## Quarantined Section: ${s.path}\n\n${s.text.trim()}\n`),
      ...(openClaims.length > 0
        ? ['## Undecided Items From Mixed Sections', '', ...openClaims.map((c) => `- (${c.entity}) ${c.text}`), '']
        : []),
    ];
    writeTextNormalized(path.join(repoDir, 'brainstorm.md'), `${lines.join('\n').trim()}\n`);
  }

  const catalogBySlug = new Map(triage.entity_catalog.map((e) => [e.slug, e]));
  const grouped = new Map<string, StructuredClaim[]>();
  for (const c of entityClaims) {
    const list = grouped.get(c.entity) ?? [];
    list.push(c);
    grouped.set(c.entity, list);
  }

  fs.mkdirSync(path.join(repoDir, 'entities'), { recursive: true });
  for (const [slug, list] of grouped) {
    const meta = catalogBySlug.get(slug);
    const kind = meta?.kind ?? 'concept';
    const aliases = meta?.aliases ?? [];
    const sources = [...new Set(list.flatMap((c) => c.sources))];

    const invariants = list
      .filter((c) => c.epistemic === 'fact' && c.phase_status === 'timeless' && c.tier === 'A')
      .map((c) => `- ${c.text}`);

    const stage = list
      .filter(
        (c) =>
          c.epistemic === 'fact' &&
          (c.phase_status === 'prior' || c.phase_status === 'active' || (c.phase_status === 'timeless' && c.tier === 'B'))
      )
      .map((c) => `- ${c.text}${c.tier === 'B' ? ' <!-- tier:B -->' : ''}`);

    const showrunner = list
      .filter(
        (c) =>
          c.epistemic === 'belief' ||
          c.epistemic === 'secret' ||
          c.phase_status === 'deferred' ||
          c.phase_status === 'unknown'
      )
      .map((c) => {
        const prefix =
          c.epistemic === 'belief' || c.epistemic === 'secret'
            ? `[${c.epistemic.toUpperCase()}: ${c.holder ?? 'unknown'}] `
            : '';
        const phase = c.phase_note ? `[${c.phase_note}] ` : '';
        return `- ${prefix}${phase}${c.text}`;
      });

    const frontmatter = [
      '---',
      `kind: ${kind}`,
      'status: active',
      `aliases: ${JSON.stringify(aliases)}`,
      'links: []',
      ...(sources[0] ? [`source: ${JSON.stringify(`[[${sources[0]}]]`)}`] : []),
      ...(sources.length > 0 ? [`sources: ${JSON.stringify(sources.map((s) => `[[${s}]]`))}`] : []),
      '---',
    ];

    const doc = [
      ...frontmatter,
      '',
      '## Invariants',
      ...(invariants.length > 0 ? invariants : ['']),
      '',
      '## Epoch: main',
      '### Showrunner',
      ...(showrunner.length > 0 ? showrunner : ['']),
      '',
      '### Stage',
      ...(stage.length > 0 ? stage : ['']),
      '',
    ].join('\n');

    writeTextNormalized(path.join(repoDir, 'entities', `${slug}.md`), doc);
  }

  const lockedEntities = triage.entity_catalog
    .filter((e) => !e.available_at_t0)
    .map((e) => e.slug);

  return { lockedEntities, craftBullets, claimsCount: claims.length };
}
