import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { loadDebts, listMarkdownFiles, parseUnitMarkdown, readTextNormalized, rollbackToUnit, writeTextNormalized } from '@story-harness/repo';
import type { Slot0Writer } from './slot0Writer.ts';
import type { Slot1Session } from './slot1Session.ts';
import type { Slot2Service } from './slot2Service.ts';
import type { CycleAEngine } from './cycleAEngine.ts';
import type { CycleBEngine } from './cycleBEngine.ts';

export interface SteeringOptions { repoDir: string; slot0: Slot0Writer; slot1: Slot1Session; slot2: Slot2Service; cycleA?: CycleAEngine; cycleB?: CycleBEngine; abortStory?: () => void; waitForActive?: () => Promise<void>; }
export class SteeringService {
  constructor(private readonly options: SteeringOptions) {}

  async applyTasteVeto(repoDir: string, vetoInstruction: string): Promise<void> {
    await this.options.cycleA?.waitForSlot2();
    await this.options.cycleB?.waitForCommit();
    await this.options.slot1.preemptBackgroundAndWait();
    const file = path.join(repoDir, 'reader_taste.md');
    const old = fs.existsSync(file) ? readTextNormalized(file).trimEnd() : '# Reader Taste';
    writeTextNormalized(file, `${old}\n- ${vetoInstruction.trim()}\n`);
    this.options.slot1.appendSteering(`[Reader Taste Update] ${vetoInstruction}`);
    const staged = listMarkdownFiles(path.join(repoDir, 'staged'))[0];
    if (staged) {
      const full = path.join(repoDir, 'staged', staged);
      const unit = parseUnitMarkdown(staged, readTextNormalized(full));
      const polished = await this.options.slot0.polishText(repoDir, unit.body, vetoInstruction);
      const audit = await this.options.slot1.auditAndHarvest(unit.unitId, polished, []);
      if (audit.verdict.verdict === 'PATCH_REQUIRED' && audit.verdict.patches.length) {
        let repaired = polished;
        for (const patch of audit.verdict.patches) repaired = repaired.replace(patch.old_text, patch.new_text);
        writeTextNormalized(full, `---\n${YAML.stringify(unit.frontmatter).trimEnd()}\n---\n${repaired.trim()}\n`);
      } else writeTextNormalized(full, `---\n${YAML.stringify(unit.frontmatter).trimEnd()}\n---\n${polished}\n`);
    }
  }

  async applySoftDeferral(repoDir: string, input: { debtId?: string; summary: string; earliestUnit: number; rule?: string }): Promise<void> {
    await this.options.cycleA?.waitForSlot2();
    await this.options.cycleB?.waitForCommit();
    await this.options.slot1.preemptBackgroundAndWait();
    const file = path.join(repoDir, 'debts.yaml');
    const raw = fs.existsSync(file) ? YAML.parse(readTextNormalized(file)) : { debts: [] };
    const debts: Record<string, unknown>[] = Array.isArray(raw) ? raw : (raw?.debts ?? []);
    let entry = input.debtId ? debts.find((d) => d.debt_id === input.debtId) : undefined;
    if (!entry) { entry = { debt_id: input.debtId ?? `deferred_${Date.now()}`, type: 'DEFERRED', summary: input.summary, entities: [], created_unit: 0 }; debts.push(entry); }
    Object.assign(entry, { type: 'DEFERRED', status: 'DEFERRED', summary: input.summary, earliest_unit: input.earliestUnit, ...(input.rule ? { rule: input.rule } : {}) });
    writeTextNormalized(file, YAML.stringify(Array.isArray(raw) ? debts : { ...(raw ?? {}), debts }));
    this.options.slot1.appendSteering(`[Reader Deferral] ${input.summary}; earliest unit ${input.earliestUnit}${input.rule ? `; rule: ${input.rule}` : ''}`);
    this.options.slot1.addVaultGuardrail(input.summary);
    if (fs.existsSync(path.join(repoDir, 'macro_compass.md'))) await this.options.slot1.evolveMacroplot(`[Reader Deferral] ${input.summary}`, undefined);
    const staged = listMarkdownFiles(path.join(repoDir, 'staged'))[0];
    if (staged) {
      const full = path.join(repoDir, 'staged', staged);
      const unit = parseUnitMarkdown(staged, readTextNormalized(full));
      if (unit.body.toLowerCase().includes(input.summary.toLowerCase().slice(0, 24))) {
        const patch = await this.options.slot0.polishText(repoDir, unit.body, `Honor this deferral by removing only the deferred thread from the affected tail: ${input.summary}. Continue from the unaffected prefix.`);
        const audit = await this.options.slot1.auditAndHarvest(unit.unitId, patch, []);
        const final = audit.verdict.verdict === 'PATCH_REQUIRED' ? audit.verdict.patches.reduce((s, p) => s.replace(p.old_text, p.new_text), patch) : patch;
        writeTextNormalized(full, `---\n${YAML.stringify(unit.frontmatter).trimEnd()}\n---\n${final}\n`);
      }
    }
  }

  async applyHardPivot(repoDir: string, input: { targetUnitTag: string; pivotInstruction: string }): Promise<unknown> {
    this.options.abortStory?.();
    await this.options.waitForActive?.();
    await this.options.cycleA?.waitForSlot2();
    await this.options.cycleB?.waitForCommit();
    this.options.slot1.preemptBackground();
    const stagedDir = path.join(repoDir, 'staged');
    if (fs.existsSync(stagedDir)) for (const f of listMarkdownFiles(stagedDir)) fs.rmSync(path.join(stagedDir, f), { force: true });
    rollbackToUnit(repoDir, input.targetUnitTag);
    this.options.slot1.truncateToCheckpoint(input.targetUnitTag);
    this.options.slot1.clearActiveChapterCard();
    this.options.slot1.appendSteering(`[Reader Hard Pivot: ${input.pivotInstruction}]`);
    this.options.cycleA?.resetState();
    this.options.cycleB?.resetState();
    await this.options.slot0.resetStandingSet(path.basename(repoDir));
    const profilePath = path.join(repoDir, 'narrative_profile.yaml');
    const profile = fs.existsSync(profilePath) ? YAML.parse(readTextNormalized(profilePath)) as { preferred_cycle?: string } : {};
    if (profile.preferred_cycle === 'B' && this.options.cycleB) {
      const result = await this.options.cycleB.executeTurn(repoDir, { external_input: input.pivotInstruction, waitForSignals: true });
      return result;
    }
    if (this.options.cycleA) return this.options.cycleA.runLiveEdgeTurn({ direction: input.pivotInstruction, externalInput: input.pivotInstruction });
    return undefined;
  }

  async pinDebt(repoDir: string, debtId: string): Promise<void> {
    const { debts } = loadDebts(repoDir);
    const debt = debts.find((d) => d.debt_id === debtId);
    if (!debt) throw new Error(`Debt ${debtId} was not found.`);
    const file = path.join(repoDir, 'desk_showrunner.md');
    const desk = readTextNormalized(file);
    const line = `- [[debts.yaml#${debtId}]] | sticky: ${debt.summary}`;
    if (!desk.includes(`debts.yaml#${debtId}`)) writeTextNormalized(file, `${desk.trimEnd()}\n${line}\n`);
  }
}
