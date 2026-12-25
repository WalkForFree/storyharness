import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  listMarkdownFiles,
  normalizeNewlines,
  parseUnitMarkdown,
  promoteStaged,
  readTextNormalized,
  writeTextNormalized,
} from '@story-harness/repo';
import type { NarrativeProfile } from '@story-harness/shared';
import type { Slot0Samplers, Slot0Writer } from './slot0Writer.ts';
import type { AuditVerdict, BeatQueue, Slot1Session } from './slot1Session.ts';
import type { ReconcileAndCurateResult, Slot2Service } from './slot2Service.ts';

export interface CycleAEngineOptions {
  repoDir: string;
  slot0: Slot0Writer;
  slot1: Slot1Session;
  slot2: Slot2Service;
  stateDir?: string;
}

export interface TurnExecutionOptions {
  strand?: string;
  externalInput?: string;
  direction?: string;
  worldConstraints?: string | string[] | Record<string, unknown>;
  externalSignals?: Record<string, unknown>;
  profileOverride?: Partial<NarrativeProfile>;
  samplersOverride?: Partial<Slot0Samplers>;
  isMaterialHint?: boolean;
  signal?: AbortSignal;
  onToken?: (token: string) => void;
  onStatus?: (message: string) => void;
}

export interface StagedUnitInfo {
  unitId: string;
  filename: string;
  stagedPath: string;
  text: string;
  audit: AuditVerdict;
}

export interface AdvanceUnitOptions extends TurnExecutionOptions {
  awaitCommit?: boolean;
  autoStageNext?: boolean;
  nextStageOptions?: TurnExecutionOptions;
}

export interface AdvanceUnitResult {
  unitId: string;
  text: string;
  mode: 'live_edge' | 'staged_promoted';
  promotedTo?: string;
  audit: AuditVerdict;
  commitPromise: Promise<ReconcileAndCurateResult>;
  commitResult?: ReconcileAndCurateResult;
  nextStagePromise?: Promise<StagedUnitInfo>;
}

function getLatestUnitId(repoDir: string): string | null {
  const unitFiles = listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md']));
  if (unitFiles.length === 0) return null;
  let bestId: string | null = null;
  let bestNum = -1;
  for (const f of unitFiles) {
    const m = f.match(/(\d+)/);
    const n = m ? Number.parseInt(m[1]!, 10) : 0;
    if (n >= bestNum) {
      bestNum = n;
      bestId = f.replace(/\.md$/i, '');
    }
  }
  return bestId;
}

function computeNextUnitId(repoDir: string): string {
  const unitFiles = listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md']));
  const stagedFiles = listMarkdownFiles(path.join(repoDir, 'staged'));
  let maxNum = 0;
  for (const f of [...unitFiles, ...stagedFiles]) {
    const m = f.match(/(\d+)/);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      if (n > maxNum) maxNum = n;
    }
  }
  const next = maxNum + 1;
  return `unit_${String(next).padStart(2, '0')}`;
}

function formatUnitMarkdown(
  meta: { strand: string; relation?: string; time_label?: string; meaning: string },
  prose: string
): string {
  const fmObj: Record<string, string> = {
    strand: meta.strand,
  };
  if (meta.relation) fmObj.relation = meta.relation;
  if (meta.time_label) fmObj.time_label = meta.time_label;
  fmObj.meaning = meta.meaning;

  const yamlText = YAML.stringify(fmObj).trimEnd();
  return `---\n${yamlText}\n---\n${normalizeNewlines(prose).trim()}\n`;
}

function applyAuditPatches(prose: string, audit: AuditVerdict): string {
  let updated = normalizeNewlines(prose);
  if (audit.verdict !== 'PATCH_REQUIRED') {
    return updated;
  }
  if (audit.patches.length === 0) {
    throw new Error('Slot 1 returned PATCH_REQUIRED without any surgical patches.');
  }
  for (const patch of audit.patches) {
    const oldNorm = normalizeNewlines(patch.old_text);
    const newNorm = normalizeNewlines(patch.new_text);
    const idx = updated.indexOf(oldNorm);
    if (idx === -1) {
      throw new Error(
        `Audit patch target not found in unit text (${patch.reason}): "${oldNorm.slice(0, 80)}"`
      );
    }
    updated = updated.slice(0, idx) + newNorm + updated.slice(idx + oldNorm.length);
  }
  return updated;
}

/**
 * The one beat being rendered, carrying the queue's locks plus its own, so that
 * Slot 0 writes and the audit checks against the same set.
 */
function nextLockedBeat(queue: BeatQueue): { beats: BeatQueue['beats']; canonLocks: string[] } {
  const beat = queue.beats[0];
  if (!beat) return { beats: [], canonLocks: queue.canon_locks };
  const canonLocks = [...new Set([...queue.canon_locks, ...(beat.canon_locks ?? [])])];
  return { beats: [{ ...beat, canon_locks: canonLocks }], canonLocks };
}

/**
 * Cycle A (Top-Down / Script-First) orchestrator:
 * - Mode A (Live-Edge) for cold start / post-pivot when staged/ is empty
 * - Mode B (Steady-State Staged, max_lead = 1) with Wait Barrier between Slot 2 desk updates and Slot 0 staging
 */
export class CycleAEngine {
  private readonly options: CycleAEngineOptions;
  private activeBeatQueue: BeatQueue | null = null;
  private pendingDeskDelta: string | undefined;
  private stagedUnit: StagedUnitInfo | null = null;
  private stageBarrier: Promise<unknown> | null = null;
  private externalBarrier?: () => Promise<void>;

  constructor(options: CycleAEngineOptions) {
    this.options = options;
    const file = this.runtimeFile();
    try {
      if (file && fs.existsSync(file)) {
        const saved = JSON.parse(readTextNormalized(file)) as { cycleA?: { activeBeatQueue?: BeatQueue | null; pendingDeskDelta?: string } };
        this.activeBeatQueue = saved.cycleA?.activeBeatQueue ?? null;
        this.pendingDeskDelta = saved.cycleA?.pendingDeskDelta;
      }
    } catch { /* corrupt runtime state is safely ignored */ }
  }

  private runtimeFile(): string | undefined { return this.options.stateDir ? path.join(this.options.stateDir, `${path.basename(this.options.repoDir)}.json`) : undefined; }
  private persistRuntime(): void {
    const file = this.runtimeFile(); if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let state: Record<string, unknown> = {};
    try { if (fs.existsSync(file)) state = JSON.parse(readTextNormalized(file)) as Record<string, unknown>; } catch { /* replace corrupt state */ }
    writeTextNormalized(file, JSON.stringify({ ...state, cycleA: { activeBeatQueue: this.activeBeatQueue, pendingDeskDelta: this.pendingDeskDelta } }, null, 2) + '\n');
  }

  private setStageBarrier(promise: Promise<unknown>): void {
    this.stageBarrier = promise;
    // Keep the rejection available to barrier waiters while marking it observed if no
    // caller awaits this commitPromise immediately (advanceUnit supports that mode).
    void promise.catch(() => {});
  }

  getActiveBeatQueue(): BeatQueue | null {
    return this.activeBeatQueue;
  }

  getStagedUnit(): StagedUnitInfo | null {
    return this.stagedUnit;
  }

  setExternalBarrier(wait: () => Promise<void>): void { this.externalBarrier = wait; }
  async waitForCommit(): Promise<void> { if (this.stageBarrier) await this.stageBarrier; if (this.externalBarrier) await this.externalBarrier(); }

  /** Act boundary: consolidate Slot 1 and, if it did, strike Slot 0's standing set. */
  async consolidateAct(signal?: AbortSignal): Promise<void> {
    const { repoDir, slot0, slot1 } = this.options;
    const result = await slot1.consolidateAct(repoDir, signal);
    if (result.consolidated) await slot0.resetStandingSet(path.basename(repoDir));
  }

  private consumeCompletedBeats(completedIds: string[]): void {
    if (!this.activeBeatQueue) return;
    const queued = new Set(this.activeBeatQueue.beats.map((b) => b.beat_id));
    if (!completedIds.some((id) => queued.has(id))) {
      // At minimum advance the first beat (the one Slot 0 wrote) if the unit delivered prose
      this.activeBeatQueue.beats.shift();
      return;
    }
    const doneSet = new Set(completedIds);
    this.activeBeatQueue.beats = this.activeBeatQueue.beats.filter(
      (b) => !doneSet.has(b.beat_id)
    );
  }

  /**
   * Mode A (Live-Edge) turn: drafts beats if needed, streams Slot 0 live,
   * runs Slot 1 1-pass audit + patch, reconciles & commits via Slot 2.
   */
  async runLiveEdgeTurn(opts: TurnExecutionOptions = {}): Promise<AdvanceUnitResult> {
    await this.waitForCommit();

    const { repoDir, slot0, slot1, slot2 } = this.options;
    const pending = slot2.getPendingReconcile(repoDir);
    if (pending) {
      const fullPath = path.join(repoDir, pending.unitPath);
      if (fs.existsSync(fullPath)) {
        const stored = parseUnitMarkdown(path.basename(fullPath), readTextNormalized(fullPath));
        const commitPromise = slot2.reconcileAndCurate(repoDir, { unitId: pending.unitId, unitPath: pending.unitPath, unitText: stored.body, signal: opts.signal });
        this.setStageBarrier(commitPromise);
        const commitResult = await commitPromise;
        slot1.checkpoint(pending.unitId);
        const audit: AuditVerdict = { verdict: 'CLEAN', patches: [], completed_beats: [], hooks_kept: [] };
        return { unitId: pending.unitId, text: stored.body, mode: 'live_edge', audit, commitPromise, commitResult };
      }
    }
    const strand = opts.strand ?? 'main';
    const prevUnitId = getLatestUnitId(repoDir);
    const unitId = computeNextUnitId(repoDir);

    if (!this.activeBeatQueue || this.activeBeatQueue.beats.length === 0) {
      opts.onStatus?.('Author scripting beats…');
      const drafted = await slot1.draftArcBeats(
        this.pendingDeskDelta,
        opts.direction ?? opts.externalInput,
        opts.signal
      );
      this.activeBeatQueue = drafted.queue;
      this.pendingDeskDelta = undefined;
      this.persistRuntime();
    }

    opts.onStatus?.('Slot 0 writing the scene…');
    const gen = await slot0.generateUnit({
      repoDir,
      unitId,
      activeBeats: nextLockedBeat(this.activeBeatQueue).beats,
      canonLocks: nextLockedBeat(this.activeBeatQueue).canonLocks,
      strand,
      externalInput: opts.externalInput,
      worldConstraints: opts.worldConstraints,
      profileOverride: opts.profileOverride,
      samplersOverride: opts.samplersOverride,
      signal: opts.signal,
      onToken: opts.onToken,
    });

    opts.onStatus?.('Auditing staged unit…');
    const auditRes = await slot1.auditAndHarvest(
      unitId,
      gen.text,
      nextLockedBeat(this.activeBeatQueue).beats,
      opts.signal,
      { world_constraints: opts.worldConstraints }
    );
    const finalProse = applyAuditPatches(gen.text, auditRes.verdict);
    this.consumeCompletedBeats(auditRes.verdict.completed_beats);
    this.persistRuntime();

    const unitRelPath = `units/${unitId}.md`;
    const unitMd = formatUnitMarkdown(
      {
        strand,
        relation: prevUnitId ? `after ${prevUnitId}` : undefined,
        meaning: 'PENDING',
      },
      finalProse
    );
    writeTextNormalized(path.join(repoDir, unitRelPath), unitMd);
    slot0.commitUnitToTape(path.basename(repoDir), unitId, finalProse, gen.turn);

    const commitPromise = (async () => {
      opts.onStatus?.('Consulting assistant and updating the archive…');
      const res = await slot2.reconcileAndCurate(repoDir, {
        unitId,
        unitPath: unitRelPath,
        unitText: finalProse,
        hookNotes: auditRes.verdict.hooks_kept,
        isMaterialHint: opts.isMaterialHint,
        externalSignals: opts.externalSignals,
        signal: opts.signal,
      });
      this.pendingDeskDelta = res.deskDelta;
      this.persistRuntime();
      await this.consolidateAct(opts.signal);
      slot1.checkpoint(unitId);
      return res;
    })();

    this.setStageBarrier(commitPromise);
    const commitResult = await commitPromise;

    return {
      unitId,
      text: finalProse,
      mode: 'live_edge',
      audit: auditRes.verdict,
      commitPromise,
      commitResult,
    };
  }

  /**
   * Mode B (Steady-State, max_lead = 1): waits for Wait Barrier, generates staged/unit_{N+1}.md
   * via Slot 0, audits and surgically patches in place via Slot 1, and leaves it ready to promote.
   */
  async stageNextUnit(opts: TurnExecutionOptions = {}): Promise<StagedUnitInfo> {
    // Wait Barrier: ensure Slot 2 commit & desk_stage.md update from Unit N completed first
    await this.waitForCommit();

    const { repoDir, slot0, slot1 } = this.options;

    // Enforce max_lead = 1
    const existingStaged = listMarkdownFiles(path.join(repoDir, 'staged'));
    if (existingStaged.length > 1) {
      throw new Error(
        `Cycle A max_lead=1 violated: found ${existingStaged.length} staged Markdown units.`
      );
    }
    if (existingStaged.length === 1) {
      const existingFilename = existingStaged[0]!;
      if (this.stagedUnit?.filename === existingFilename) {
        return this.stagedUnit;
      }
      if (this.stagedUnit) {
        throw new Error(
          `In-memory staged unit ${this.stagedUnit.filename} does not match staged/${existingFilename}.`
        );
      }

      // Recover an on-disk staged unit after a process restart without generating a second one.
      const existingPath = path.join(repoDir, 'staged', existingFilename);
      const parsed = parseUnitMarkdown(existingFilename, readTextNormalized(existingPath));
      writeTextNormalized(
        existingPath,
        formatUnitMarkdown(
          {
            strand: parsed.frontmatter.strand,
            relation: parsed.frontmatter.relation,
            time_label: parsed.frontmatter.time_label,
            meaning: 'PENDING',
          },
          parsed.body
        )
      );
      if (!this.activeBeatQueue || this.activeBeatQueue.beats.length === 0) {
        const drafted = await slot1.draftArcBeats(
          this.pendingDeskDelta,
          opts.direction ?? opts.externalInput,
          opts.signal
        );
        this.activeBeatQueue = drafted.queue;
        this.pendingDeskDelta = undefined;
        this.persistRuntime();
      }
      const auditRes = await slot1.auditAndHarvest(
        parsed.unitId,
        parsed.body,
        nextLockedBeat(this.activeBeatQueue).beats,
        opts.signal,
        { world_constraints: opts.worldConstraints }
      );
      const recoveredText = applyAuditPatches(parsed.body, auditRes.verdict).trim();
      if (recoveredText !== parsed.body.trim()) {
        writeTextNormalized(
          existingPath,
          formatUnitMarkdown(
            {
              strand: parsed.frontmatter.strand,
              relation: parsed.frontmatter.relation,
              time_label: parsed.frontmatter.time_label,
              meaning: parsed.frontmatter.meaning,
            },
            recoveredText
          )
        );
      }
      this.stagedUnit = {
        unitId: parsed.unitId,
        filename: existingFilename,
        stagedPath: `staged/${existingFilename}`,
        text: recoveredText,
        audit: auditRes.verdict,
      };
      return this.stagedUnit;
    }
    this.stagedUnit = null;

    const strand = opts.strand ?? 'main';
    const prevUnitId = getLatestUnitId(repoDir);
    const unitId = computeNextUnitId(repoDir);
    const filename = `${unitId}.md`;
    const stagedRelPath = `staged/${filename}`;

    if (!this.activeBeatQueue || this.activeBeatQueue.beats.length === 0) {
      const drafted = await slot1.draftArcBeats(
        this.pendingDeskDelta,
        opts.direction ?? opts.externalInput,
        opts.signal
      );
      this.activeBeatQueue = drafted.queue;
      this.pendingDeskDelta = undefined;
      this.persistRuntime();
    }

    const gen = await slot0.generateUnit({
      repoDir,
      unitId,
      activeBeats: nextLockedBeat(this.activeBeatQueue).beats,
      canonLocks: nextLockedBeat(this.activeBeatQueue).canonLocks,
      strand,
      externalInput: opts.externalInput,
      worldConstraints: opts.worldConstraints,
      profileOverride: opts.profileOverride,
      samplersOverride: opts.samplersOverride,
      signal: opts.signal,
      onToken: opts.onToken,
    });

    const initialStagedMd = formatUnitMarkdown(
      {
        strand,
        relation: prevUnitId ? `after ${prevUnitId}` : undefined,
        meaning: 'PENDING',
      },
      gen.text
    );
    writeTextNormalized(path.join(repoDir, stagedRelPath), initialStagedMd);

    const auditRes = await slot1.auditAndHarvest(
      unitId,
      gen.text,
      nextLockedBeat(this.activeBeatQueue).beats,
      opts.signal,
      { world_constraints: opts.worldConstraints }
    );

    let finalProse = gen.text;
    if (auditRes.verdict.verdict === 'PATCH_REQUIRED' && auditRes.verdict.patches.length > 0) {
      finalProse = applyAuditPatches(gen.text, auditRes.verdict);
      const patchedMd = formatUnitMarkdown(
        {
          strand,
          relation: prevUnitId ? `after ${prevUnitId}` : undefined,
          meaning: 'PENDING',
        },
        finalProse
      );
      writeTextNormalized(path.join(repoDir, stagedRelPath), patchedMd);
    }

    this.stagedUnit = {
      unitId,
      filename,
      stagedPath: stagedRelPath,
      text: finalProse,
      audit: auditRes.verdict,
    };
    return this.stagedUnit;
  }

  /**
   * Advances one unit: if staged/ contains a pre-audited unit, promotes it immediately
   * (staged/ -> units/), dispatches Slot 2 commit behind the Wait Barrier, and optionally
   * stages Unit N+2 (which waits for the Wait Barrier). Falls back to Mode A if staged/ is empty.
   */
  async advanceUnit(opts: AdvanceUnitOptions = {}): Promise<AdvanceUnitResult> {
    await this.waitForCommit();
    const { repoDir, slot1, slot2 } = this.options;
    if (slot2.getPendingReconcile(repoDir)) return this.runLiveEdgeTurn(opts);
    const stagedFiles = listMarkdownFiles(path.join(repoDir, 'staged'));

    if (stagedFiles.length === 0) {
      this.stagedUnit = null;
      return this.runLiveEdgeTurn(opts);
    }
    if (stagedFiles.length > 1) {
      throw new Error(
        `Cycle A max_lead=1 violated: found ${stagedFiles.length} staged Markdown units.`
      );
    }

    const filename = this.stagedUnit?.filename ?? stagedFiles[0]!;
    const stagedFull = path.join(repoDir, 'staged', filename);
    const parsedStaged = parseUnitMarkdown(filename, readTextNormalized(stagedFull));
    const unitId = parsedStaged.unitId;
    const prose = parsedStaged.body.trim();
    const audit: AuditVerdict = this.stagedUnit?.audit ?? {
      verdict: 'CLEAN',
      patches: [],
      completed_beats: [],
      hooks_kept: [],
    };

    const promo = promoteStaged(repoDir, filename, { skipIndexRebuild: true });
    this.stagedUnit = null;
    this.options.slot0.commitUnitToTape(path.basename(repoDir), unitId, prose);
    this.consumeCompletedBeats(audit.completed_beats);
    this.persistRuntime();

    const commitPromise = (async () => {
      const res = await slot2.reconcileAndCurate(repoDir, {
        unitId,
        unitPath: promo.to,
        unitText: prose,
        hookNotes: audit.hooks_kept,
        isMaterialHint: opts.isMaterialHint,
        externalSignals: opts.externalSignals,
        signal: opts.signal,
      });
      this.pendingDeskDelta = res.deskDelta;
      this.persistRuntime();
      await this.consolidateAct(opts.signal);
      slot1.checkpoint(unitId);
      return res;
    })();

    // Set Wait Barrier BEFORE optionally launching next stageNextUnit()
    this.setStageBarrier(commitPromise);

    let nextStagePromise: Promise<StagedUnitInfo> | undefined;
    if (opts.autoStageNext) {
      nextStagePromise = this.stageNextUnit(opts.nextStageOptions);
    }

    let commitResult: ReconcileAndCurateResult | undefined;
    if (opts.awaitCommit !== false) {
      commitResult = await commitPromise;
    }

    return {
      unitId,
      text: prose,
      mode: 'staged_promoted',
      promotedTo: promo.to,
      audit,
      commitPromise,
      commitResult,
      nextStagePromise,
    };
  }

  /**
   * Resets in-memory lookahead state (e.g., after a hard rollbackToUnit pivot).
   */
  resetState(): void {
    this.activeBeatQueue = null;
    this.pendingDeskDelta = undefined;
    this.stagedUnit = null;
    this.stageBarrier = null;
    const stagedDir = path.join(this.options.repoDir, 'staged');
    if (fs.existsSync(stagedDir)) {
      for (const f of listMarkdownFiles(stagedDir)) {
        fs.rmSync(path.join(stagedDir, f), { force: true });
      }
    }
  }
}
