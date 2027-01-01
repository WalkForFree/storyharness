import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type { TurnRequest, StoryEvent } from '@story-harness/shared';
import { expandDesk, listMarkdownFiles, parseUnitMarkdown, readTextNormalized, writeTextNormalized } from '@story-harness/repo';
import { formatInboundContext } from './inboundFormatter.ts';
import type { Slot0Writer } from './slot0Writer.ts';
import type { Slot1Session } from './slot1Session.ts';
import type { ReconcileAndCurateResult, Slot2Service } from './slot2Service.ts';

export interface CycleBTurnRequest extends TurnRequest { waitForSignals?: boolean; onToken?: (token: string) => void; onSignals?: (signals: CycleBSignals) => void; onStatus?: (message: string) => void; signal?: AbortSignal; }
export interface CycleBSignals { plot_significance: 'major' | 'minor'; story_events: StoryEvent[]; deskDelta: string; commit: ReconcileAndCurateResult; }
export interface CycleBTurnResult { unitId: string; text: string; signalsPromise: Promise<CycleBSignals>; }
export interface CycleBEngineOptions { repoDir: string; slot0: Slot0Writer; slot1: Slot1Session; slot2: Slot2Service; wakeInterval?: number; stateDir?: string; waitForSlot2?: () => Promise<void>; }

export class CycleBEngine {
  private slot2Barrier: Promise<unknown> | null = null;
  private minorTurnsSinceWake = 0;
  private activeStage = '';
  private readonly options: CycleBEngineOptions;
  private readonly turnSummaries: string[] = [];
  constructor(options: CycleBEngineOptions) {
    this.options = options;
    const runtimePath = path.join(options.stateDir ?? path.resolve(import.meta.dir, '..', '..', '.state'), `${path.basename(options.repoDir)}.json`);
    if (fs.existsSync(runtimePath)) {
      try {
        const state = JSON.parse(readTextNormalized(runtimePath)) as { cycleB?: { minorTurnsSinceWake?: number; activeStage?: string; turnSummaries?: string[] }; minorTurnsSinceWake?: number; activeStage?: string; turnSummaries?: string[] };
        const saved = state.cycleB ?? state;
        this.minorTurnsSinceWake = saved.minorTurnsSinceWake ?? 0;
        this.activeStage = saved.activeStage ?? '';
        this.turnSummaries.push(...(saved.turnSummaries ?? []));
      } catch { /* corrupt runtime state is safely ignored */ }
    }
  }

  async executeTurn(repoDir: string, turnRequest: CycleBTurnRequest): Promise<CycleBTurnResult> {
    const { slot0, slot1, slot2 } = this.options;
    // Slot 2 must finish its prior commit and desk refresh before the next Slot 0 snapshot.
    if (this.slot2Barrier) await this.slot2Barrier;
    if (this.options.waitForSlot2) await this.options.waitForSlot2();
    slot1.preemptBackground();
    const pending = slot2.getPendingReconcile(repoDir);
    if (pending) {
      const fullPath = path.join(repoDir, pending.unitPath);
      if (fs.existsSync(fullPath)) {
        const stored = parseUnitMarkdown(path.basename(fullPath), readTextNormalized(fullPath));
        const commit = await slot2.reconcileAndCurate(repoDir, { unitId: pending.unitId, unitPath: pending.unitPath, unitText: stored.body, signal: turnRequest.signal });
        const readSignals = this.readSignals(repoDir, turnRequest.metadata);
        const result: CycleBSignals = { ...readSignals, deskDelta: commit.deskDelta, commit };
        slot1.checkpoint(pending.unitId);
        return { unitId: pending.unitId, text: stored.body, signalsPromise: Promise.resolve(result) };
      }
    }
    const unitId = this.nextUnitId(repoDir);
    const macroPath = path.join(repoDir, 'macro_compass.md');
    const macro = fs.existsSync(macroPath) ? readTextNormalized(macroPath).trim() : '## Macro Compass\nNo macro guidance established yet.';
    const inbound = formatInboundContext({ repoDir, world_constraints: turnRequest.world_constraints, profileOverride: turnRequest.narrative_profile });
    const stage = expandDesk(repoDir, 'desk_stage.md').expandedText.trim();
    const stageChanged = stage !== this.activeStage;
    this.activeStage = stage;
    const formatted = [
      '### Macro Compass', macro,
      '### Expanded Stage Desk', stage || '(empty)',
      inbound.worldConstraints ? `### World Constraints\n${inbound.worldConstraints}` : '',
      turnRequest.external_input ? `### External Input\n${turnRequest.external_input}` : '',
      turnRequest.metadata ? `### Turn Metadata\n${JSON.stringify(turnRequest.metadata)}` : '',
    ].filter(Boolean).join('\n\n');
    // Slot 0 gets the desk (as a delta), constraints and input from its writer; only the compass is extra.
    const writerContext = `### Macro Compass\n${macro}`;
    const verifyBeforeDisplay = inbound.profile.strict_engine_authority || (inbound.profile.agency_lock && inbound.profile.preDisplayVerify === true);
    turnRequest.onStatus?.(verifyBeforeDisplay ? 'Checking the scene against constraints…' : 'Slot 0 writing from your direction…');
    const lockedEntities = typeof slot1.getLockedEntities === 'function' ? slot1.getLockedEntities() : undefined;
    let gen = await slot0.generateUnit({
      repoDir, unitId, activeBeats: [], strand: 'main', externalInput: turnRequest.external_input,
      worldConstraints: turnRequest.world_constraints, profileOverride: turnRequest.narrative_profile,
      trailingContext: writerContext, onToken: verifyBeforeDisplay ? undefined : turnRequest.onToken, signal: turnRequest.signal,
      lockedEntities,
    });
    if (verifyBeforeDisplay) {
      let gate = await slot1.verifyLiveTurn(gen.text, `${formatted}\n\n${inbound.worldConstraints}`, turnRequest.signal);
      if (!gate.valid) {
        gen = await slot0.generateUnit({ repoDir, unitId, activeBeats: [], strand: 'main', externalInput: `${turnRequest.external_input}\n\nCorrect this authority violation: ${gate.reason}`, worldConstraints: turnRequest.world_constraints, profileOverride: turnRequest.narrative_profile, trailingContext: writerContext, signal: turnRequest.signal, lockedEntities });
        gate = await slot1.verifyLiveTurn(gen.text, `${formatted}\n\n${inbound.worldConstraints}`, turnRequest.signal);
      }
      if (!gate.valid) throw new Error(`Slot 1 turn gate rejected the turn after one retry: ${gate.reason}`);
      turnRequest.onToken?.(gen.text);
    }
    const unitPath = `units/${unitId}.md`;
    const frontmatter = YAML.stringify({ strand: 'main', ...(this.latestUnit(repoDir) ? { relation: `after ${this.latestUnit(repoDir)}` } : {}), meaning: turnRequest.external_input.slice(0, 180) || `Interactive turn ${unitId}` }).trimEnd();
    writeTextNormalized(path.join(repoDir, unitPath), `---\n${frontmatter}\n---\n${gen.text.trim()}\n`);
    slot0.commitUnitToTape(path.basename(repoDir), unitId, gen.text, gen.turn);
    const signalsPromise = (async () => {
      turnRequest.onStatus?.('Consulting assistant and committing archive changes…');
      const strict = inbound.profile.strict_engine_authority;
      const commit = await slot2.reconcileAndCurate(repoDir, {
        unitId, unitPath, unitText: gen.text, isMaterialHint: turnRequest.metadata?.isMaterialHint !== false && turnRequest.metadata?.plot_significance !== 'minor',
        externalSignals: { ...(turnRequest.metadata ?? {}), world_constraints: turnRequest.world_constraints, strict_engine_authority: strict },
        strictEngineAuthority: strict, authorizedEvents: turnRequest.metadata?.authorized_events as unknown[] | undefined, signal: turnRequest.signal,
      });
      const signals = this.readSignals(repoDir, turnRequest.metadata);
      if (signals.unlocked_entities?.length) {
        slot1.unlockEntities?.(signals.unlocked_entities);
      }
      slot1.recordDailies?.({
        unit_id: unitId,
        delta: `${turnRequest.external_input.slice(0, 120)} -> ${gen.text.trim().slice(0, 140)}`,
        alive_on_set: [],
        entities_updated: [],
        pushback: null,
      });
      const result: CycleBSignals = { plot_significance: signals.plot_significance, story_events: signals.story_events, deskDelta: commit.deskDelta, commit };
      turnRequest.onSignals?.(result);
      slot1.checkpoint(unitId);
      const significant = result.plot_significance === 'major';
      const interval = this.options.wakeInterval ?? 4;
      if (significant || stageChanged || this.minorTurnsSinceWake + 1 >= interval) {
        const recent = [...this.turnSummaries, `${unitId}: ${turnRequest.external_input} → ${gen.text.slice(0, 280)}`].join('\n');
        this.minorTurnsSinceWake = 0;
        this.turnSummaries.length = 0;
        void slot1.evolveMacroplot(recent, commit.deskDelta, turnRequest.signal).catch(() => {});
      } else {
        this.minorTurnsSinceWake++;
        this.turnSummaries.push(`${unitId}: ${turnRequest.external_input} → ${gen.text.slice(0, 180)}`);
      }
      this.persistRuntime(repoDir);
      return result;
    })();
    this.slot2Barrier = signalsPromise;
    void signalsPromise.catch(() => {});
    if (turnRequest.waitForSignals) await signalsPromise;
    return { unitId, text: gen.text, signalsPromise };
  }

  resetState(): void { this.minorTurnsSinceWake = 0; this.turnSummaries.length = 0; this.activeStage = ''; this.slot2Barrier = null; }
  async waitForCommit(): Promise<void> { if (this.slot2Barrier) await this.slot2Barrier; }
  private persistRuntime(repoDir: string): void {
    const dir = this.options.stateDir ?? path.resolve(import.meta.dir, '..', '..', '.state');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${path.basename(repoDir)}.json`);
    let state: Record<string, unknown> = {};
    if (fs.existsSync(file)) {
      try { state = JSON.parse(readTextNormalized(file)) as Record<string, unknown>; } catch { /* replace corrupt runtime state */ }
    }
    writeTextNormalized(file, JSON.stringify({
      ...state,
      cycleB: { minorTurnsSinceWake: this.minorTurnsSinceWake, activeStage: this.activeStage, turnSummaries: this.turnSummaries },
    }, null, 2) + '\n');
  }
  private nextUnitId(repoDir: string): string { const ids = listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md'])).map((f) => Number(f.match(/\d+/)?.[0] ?? 0)); return `unit_${String(Math.max(0, ...ids) + 1).padStart(2, '0')}`; }
  private latestUnit(repoDir: string): string | undefined { const files = listMarkdownFiles(path.join(repoDir, 'units'), new Set(['TIMELINE.md'])); return files.at(-1)?.replace(/\.md$/i, ''); }
  private readSignals(repoDir: string, metadata?: Record<string, unknown>): Pick<CycleBSignals, 'plot_significance' | 'story_events'> & { unlocked_entities?: string[] } {
    const file = path.join(repoDir, 'turn_events.json');
    try {
      const parsed = JSON.parse(readTextNormalized(file)) as { plot_significance?: string; story_events?: StoryEvent[]; events?: StoryEvent[]; unlocked_entities?: string[] };
      const events = parsed.story_events ?? parsed.events ?? [];
      return {
        plot_significance: parsed.plot_significance === 'major' || metadata?.plot_significance === 'major' ? 'major' : 'minor',
        story_events: events,
        ...(Array.isArray(parsed.unlocked_entities) ? { unlocked_entities: parsed.unlocked_entities } : {}),
      };
    } catch { return { plot_significance: metadata?.plot_significance === 'major' ? 'major' : 'minor', story_events: [] }; }
  }
}
