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
import type { DailiesNote, HorizonNote, NarrativeProfile } from '@story-harness/shared';
import type { Slot0Samplers, Slot0Writer } from './slot0Writer.ts';
import type { AuditVerdict, BeatQueue, Slot1Session } from './slot1Session.ts';
import type { ReconcileAndCurateResult, Slot2Service } from './slot2Service.ts';

export interface CycleAEngineOptions {
  repoDir: string;
  slot0: Slot0Writer;
  slot1: Slot1Session;
  slot2: Slot2Service;
  stateDir?: string;
  waitForSlot2?: () => Promise<void>;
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
  waitForSignals?: boolean;
  signal?: AbortSignal;
  onToken?: (token: string) => void;
  onStatus?: (message: string) => void;
  onSignals?: (signals: ReconcileAndCurateResult) => void;
}

export interface StagedUnitInfo {
  unitId: string;
  filename: string;
  stagedPath: string;
  text: string;
  audit: AuditVerdict;
  chapterTitle?: string;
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
  committed?: boolean;
  chapterTitle?: string;
  commitPromise: Promise<ReconcileAndCurateResult>;
  signalsPromise?: Promise<ReconcileAndCurateResult>;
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
  meta: { strand: string; relation?: string; time_label?: string; chapter_title?: string; meaning: string },
  prose: string
): string {
  const fmObj: Record<string, string> = {
    strand: meta.strand,
  };
  if (meta.relation) fmObj.relation = meta.relation;
  if (meta.time_label) fmObj.time_label = meta.time_label;
  if (meta.chapter_title) fmObj.chapter_title = meta.chapter_title;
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

function buildHorizon(slot1: Slot1Session, beat?: BeatQueue['beats'][number]): HorizonNote | null {
  const card = typeof slot1.getActiveChapterCard === 'function' ? slot1.getActiveChapterCard() : null;
  if (!card) return null;
  const horizon: HorizonNote = { ...card.horizon };
  if (beat?.pacing_weight) horizon.pacing_weight = beat.pacing_weight;
  if (beat?.horizon_tweak) horizon.play_as = `${horizon.play_as} (${beat.horizon_tweak})`;
  return horizon;
}

function readTurnEventsFile(repoDir: string): { plot_significance?: 'major' | 'minor'; unlocked_entities?: string[] } {
  const file = path.join(repoDir, 'turn_events.json');
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(readTextNormalized(file)) as { plot_significance?: 'major' | 'minor'; unlocked_entities?: string[] };
  } catch {
    return {};
  }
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
  private pendingReconcileUnit: string | undefined;
  private stagedUnit: StagedUnitInfo | null = null;
  private slot2Barrier: Promise<unknown> | null = null;
  private externalBarrier?: () => Promise<void>;

  constructor(options: CycleAEngineOptions) {
    this.options = options;
    const file = this.runtimeFile();
    try {
      if (file && fs.existsSync(file)) {
        const saved = JSON.parse(readTextNormalized(file)) as {
          cycleA?: {
            activeBeatQueue?: BeatQueue | null;
            pendingDeskDelta?: string;
            pendingReconcileUnit?: string;
          };
        };
        this.activeBeatQueue = saved.cycleA?.activeBeatQueue ?? null;
        this.pendingDeskDelta = saved.cycleA?.pendingDeskDelta;
        this.pendingReconcileUnit = saved.cycleA?.pendingReconcileUnit;
      }
    } catch { /* corrupt runtime state is safely ignored */ }
  }

  private runtimeFile(): string | undefined { return this.options.stateDir ? path.join(this.options.stateDir, `${path.basename(this.options.repoDir)}.json`) : undefined; }
  private persistRuntime(): void {
    const file = this.runtimeFile(); if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let state: Record<string, unknown> = {};
    try { if (fs.existsSync(file)) state = JSON.parse(readTextNormalized(file)) as Record<string, unknown>; } catch { /* replace corrupt state */ }
    const cycleA: Record<string, unknown> = {
      activeBeatQueue: this.activeBeatQueue,
      ...(this.pendingDeskDelta !== undefined ? { pendingDeskDelta: this.pendingDeskDelta } : {}),
      ...(this.pendingReconcileUnit !== undefined ? { pendingReconcileUnit: this.pendingReconcileUnit } : {}),
    };
    writeTextNormalized(file, JSON.stringify({ ...state, cycleA }, null, 2) + '\n');
  }

  private setSlot2Barrier(promise: Promise<unknown>): void {
    this.slot2Barrier = promise;
    // Keep the rejection available to barrier waiters while marking it observed if no
    // caller awaits this commitPromise immediately (advanceUnit / async live_edge support that mode).
    void promise.catch(() => {});
  }

  getActiveBeatQueue(): BeatQueue | null {
    return this.activeBeatQueue;
  }

  getStagedUnit(): StagedUnitInfo | null {
    return this.stagedUnit;
  }

  getPendingReconcileUnit(): string | undefined {
    return this.pendingReconcileUnit;
  }

  setExternalBarrier(wait: () => Promise<void>): void { this.externalBarrier = wait; }
  async waitForSlot2(): Promise<void> {
    if (this.slot2Barrier) await this.slot2Barrier;
    if (this.options.waitForSlot2) await this.options.waitForSlot2();
  }
  async waitForCommit(): Promise<void> {
    await this.waitForSlot2();
    if (this.externalBarrier) await this.externalBarrier();
  }

  private async runConsolidateAct(signal?: AbortSignal): Promise<void> {
    const { repoDir, slot0, slot1 } = this.options;
    const result = await slot1.consolidateAct(repoDir, signal);
    if (result.consolidated) await slot0.resetStandingSet(path.basename(repoDir));
  }

  /** Act boundary: await any in-flight Slot 2 reconcile, consolidate Slot 1 and strike Slot 0's standing set. */
  async consolidateAct(signal?: AbortSignal): Promise<void> {
    await this.waitForSlot2();
    await this.runConsolidateAct(signal);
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
   * runs Slot 1 1-pass audit + patch, writes unit to disk, and launches Slot 2
   * reconcileAndCurate behind slot2Barrier (non-blocking when waitForSignals === false).
   */
  async runLiveEdgeTurn(opts: TurnExecutionOptions = {}): Promise<AdvanceUnitResult> {
    await this.waitForCommit();

    const { repoDir, slot0, slot1, slot2 } = this.options;
    const pendingFromSlot2 = slot2.getPendingReconcile(repoDir);
    const pendingUnitId = pendingFromSlot2?.unitId ?? this.pendingReconcileUnit;
    const pendingUnitPath = pendingFromSlot2?.unitPath ?? (this.pendingReconcileUnit ? `units/${this.pendingReconcileUnit}.md` : undefined);
    if (pendingUnitId && pendingUnitPath) {
      const fullPath = path.join(repoDir, pendingUnitPath);
      if (fs.existsSync(fullPath)) {
        const stored = parseUnitMarkdown(path.basename(fullPath), readTextNormalized(fullPath));
        const commitPromise = (async () => {
          const res = await slot2.reconcileAndCurate(repoDir, {
            unitId: pendingUnitId,
            unitPath: pendingUnitPath,
            unitText: stored.body,
            signal: opts.signal,
          });
          this.pendingReconcileUnit = undefined;
          this.pendingDeskDelta = res.deskDelta;
          this.persistRuntime();
          opts.onSignals?.(res);
          slot1.checkpoint(pendingUnitId);
          return res;
        })();
        this.setSlot2Barrier(commitPromise);
        const commitResult = await commitPromise;
        const audit: AuditVerdict = { verdict: 'CLEAN', patches: [], completed_beats: [], hooks_kept: [] };
        return {
          unitId: pendingUnitId,
          text: stored.body,
          mode: 'live_edge',
          audit,
          committed: true,
          chapterTitle: stored.frontmatter.chapter_title,
          commitPromise,
          signalsPromise: commitPromise,
          commitResult,
        };
      } else {
        this.pendingReconcileUnit = undefined;
        this.persistRuntime();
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

    const activeBeatPack = nextLockedBeat(this.activeBeatQueue);
    const chapterTitle = activeBeatPack.beats[0]?.chapter_title?.trim() || undefined;

    opts.onStatus?.('Slot 0 writing the scene…');
    const gen = await slot0.generateUnit({
      repoDir,
      unitId,
      activeBeats: activeBeatPack.beats,
      canonLocks: activeBeatPack.canonLocks,
      strand,
      externalInput: opts.externalInput,
      worldConstraints: opts.worldConstraints,
      profileOverride: opts.profileOverride,
      samplersOverride: opts.samplersOverride,
      signal: opts.signal,
      onToken: opts.onToken,
      horizon: buildHorizon(slot1, activeBeatPack.beats[0]),
      castFocus: activeBeatPack.beats[0]?.cast_focus ?? null,
      lockedEntities: typeof slot1.getLockedEntities === 'function' ? slot1.getLockedEntities() : undefined,
    });

    opts.onStatus?.('Auditing staged unit…');
    const auditRes = await slot1.auditAndHarvest(
      unitId,
      gen.text,
      activeBeatPack.beats,
      opts.signal,
      { world_constraints: opts.worldConstraints }
    );
    const finalProse = applyAuditPatches(gen.text, auditRes.verdict);

    const unitRelPath = `units/${unitId}.md`;
    const unitMd = formatUnitMarkdown(
      {
        strand,
        relation: prevUnitId ? `after ${prevUnitId}` : undefined,
        chapter_title: chapterTitle,
        meaning: 'PENDING',
      },
      finalProse
    );
    writeTextNormalized(path.join(repoDir, unitRelPath), unitMd);
    slot0.commitUnitToTape(path.basename(repoDir), unitId, finalProse, gen.turn);
    this.consumeCompletedBeats(auditRes.verdict.completed_beats);
    this.pendingReconcileUnit = unitId;
    this.persistRuntime();

    const actBreakTriggered = typeof slot1.shouldConsolidateAct === 'function' ? slot1.shouldConsolidateAct() : false;

    const signalsPromise = (async () => {
      opts.onStatus?.('Consulting assistant and updating the archive…');
      const res = await slot2.reconcileAndCurate(repoDir, {
        unitId,
        unitPath: unitRelPath,
        unitText: finalProse,
        presentCast: activeBeatPack.beats[0]?.cast_focus?.present,
        hookNotes: auditRes.verdict.hooks_kept,
        isMaterialHint: opts.isMaterialHint,
        externalSignals: opts.externalSignals,
        signal: opts.signal,
      });
      const turnEvents = readTurnEventsFile(repoDir);
      if (turnEvents.unlocked_entities?.length) {
        slot1.unlockEntities?.(turnEvents.unlocked_entities);
      }
      const dailies: DailiesNote = {
        unit_id: unitId,
        delta: auditRes.verdict.delta_summary ?? (finalProse.trim().slice(0, 140) || unitId),
        alive_on_set: auditRes.verdict.hooks_kept.slice(0, 2),
        entities_updated: [],
        pushback: auditRes.verdict.scene_job_delivered === false ? 'Requested scene_job was not delivered.' : null,
      };
      slot1.recordDailies?.(dailies);
      if (auditRes.verdict.continuity_diverged || auditRes.verdict.scene_job_delivered === false || turnEvents.plot_significance === 'major') {
        if (this.activeBeatQueue) this.activeBeatQueue.beats = [];
      }
      this.pendingReconcileUnit = undefined;
      this.pendingDeskDelta = res.deskDelta;
      this.persistRuntime();
      opts.onSignals?.(res);
      slot1.checkpoint(unitId);
      return res;
    })();

    this.setSlot2Barrier(signalsPromise);

    if (actBreakTriggered || opts.waitForSignals !== false) {
      const commitResult = await signalsPromise;
      await this.runConsolidateAct(opts.signal);
      return {
        unitId,
        text: finalProse,
        mode: 'live_edge',
        audit: auditRes.verdict,
        committed: true,
        chapterTitle,
        commitPromise: signalsPromise,
        signalsPromise,
        commitResult,
      };
    }

    return {
      unitId,
      text: finalProse,
      mode: 'live_edge',
      audit: auditRes.verdict,
      committed: false,
      chapterTitle,
      commitPromise: signalsPromise,
      signalsPromise,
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
            chapter_title: parsed.frontmatter.chapter_title,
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
              chapter_title: parsed.frontmatter.chapter_title,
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
        chapterTitle: parsed.frontmatter.chapter_title,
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

    const activeBeatPack = nextLockedBeat(this.activeBeatQueue);
    const chapterTitle = activeBeatPack.beats[0]?.chapter_title?.trim() || undefined;

    const gen = await slot0.generateUnit({
      repoDir,
      unitId,
      activeBeats: activeBeatPack.beats,
      canonLocks: activeBeatPack.canonLocks,
      strand,
      externalInput: opts.externalInput,
      worldConstraints: opts.worldConstraints,
      profileOverride: opts.profileOverride,
      samplersOverride: opts.samplersOverride,
      signal: opts.signal,
      onToken: opts.onToken,
      horizon: buildHorizon(slot1, activeBeatPack.beats[0]),
      castFocus: activeBeatPack.beats[0]?.cast_focus ?? null,
      lockedEntities: typeof slot1.getLockedEntities === 'function' ? slot1.getLockedEntities() : undefined,
    });

    const initialStagedMd = formatUnitMarkdown(
      {
        strand,
        relation: prevUnitId ? `after ${prevUnitId}` : undefined,
        chapter_title: chapterTitle,
        meaning: 'PENDING',
      },
      gen.text
    );
    writeTextNormalized(path.join(repoDir, stagedRelPath), initialStagedMd);

    const auditRes = await slot1.auditAndHarvest(
      unitId,
      gen.text,
      activeBeatPack.beats,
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
          chapter_title: chapterTitle,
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
      chapterTitle,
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
    if (slot2.getPendingReconcile(repoDir) || this.pendingReconcileUnit) return this.runLiveEdgeTurn(opts);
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
    const chapterTitle = parsedStaged.frontmatter.chapter_title ?? this.stagedUnit?.chapterTitle;
    const activeBeat = this.activeBeatQueue?.beats[0];
    this.stagedUnit = null;
    this.options.slot0.commitUnitToTape(path.basename(repoDir), unitId, prose);
    this.consumeCompletedBeats(audit.completed_beats);
    this.pendingReconcileUnit = unitId;
    this.persistRuntime();

    const commitPromise = (async () => {
      opts.onStatus?.('Consulting assistant and updating the archive…');
      const res = await slot2.reconcileAndCurate(repoDir, {
        unitId,
        unitPath: promo.to,
        unitText: prose,
        presentCast: activeBeat?.cast_focus?.present,
        hookNotes: audit.hooks_kept,
        isMaterialHint: opts.isMaterialHint,
        externalSignals: opts.externalSignals,
        signal: opts.signal,
      });
      const turnEvents = readTurnEventsFile(repoDir);
      if (turnEvents.unlocked_entities?.length) {
        slot1.unlockEntities?.(turnEvents.unlocked_entities);
      }
      const dailies: DailiesNote = {
        unit_id: unitId,
        delta: audit.delta_summary ?? (prose.trim().slice(0, 140) || unitId),
        alive_on_set: audit.hooks_kept.slice(0, 2),
        entities_updated: [],
        pushback: audit.scene_job_delivered === false ? 'Requested scene_job was not delivered.' : null,
      };
      slot1.recordDailies?.(dailies);
      if (audit.continuity_diverged || audit.scene_job_delivered === false || turnEvents.plot_significance === 'major') {
        if (this.activeBeatQueue) this.activeBeatQueue.beats = [];
      }
      this.pendingReconcileUnit = undefined;
      this.pendingDeskDelta = res.deskDelta;
      this.persistRuntime();
      opts.onSignals?.(res);
      await this.runConsolidateAct(opts.signal);
      slot1.checkpoint(unitId);
      return res;
    })();

    // Set Wait Barrier BEFORE optionally launching next stageNextUnit()
    this.setSlot2Barrier(commitPromise);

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
      committed: opts.awaitCommit !== false,
      chapterTitle,
      commitPromise,
      signalsPromise: commitPromise,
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
    this.pendingReconcileUnit = undefined;
    this.stagedUnit = null;
    this.slot2Barrier = null;
    this.persistRuntime();
    const stagedDir = path.join(this.options.repoDir, 'staged');
    if (fs.existsSync(stagedDir)) {
      for (const f of listMarkdownFiles(stagedDir)) {
        fs.rmSync(path.join(stagedDir, f), { force: true });
      }
    }
  }
}
