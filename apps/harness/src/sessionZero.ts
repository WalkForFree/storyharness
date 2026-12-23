import path from 'node:path';
import fs from 'node:fs';
import {
  LlamaClient,
  Slot2AgentRunner,
  SlotScheduler,
  type ChatMessage,
  type Slot2ProgressEvent,
} from '@story-harness/llm';
import {
  commitUnit,
  initStoryRepo,
  rebuildEntityIndex,
  rebuildTimeline,
  readTextNormalized,
  writeTextNormalized,
  runGit,
} from '@story-harness/repo';
import type { NarrativeProfile } from '@story-harness/shared';
import type { GenesisStep, GenesisStepStatus } from '@story-harness/shared';
import { loadPrompt } from './prompts.ts';
import type { IngestArchiveInput, Slot2Service } from './slot2Service.ts';

export interface SessionZeroOptions {
  client: LlamaClient;
  scheduler: SlotScheduler;
  slot2Service: Slot2Service;
  promptsDir?: string;
  includeLayoutExamples?: boolean;
  stateDir?: string;
}

export interface IgniteStoryInput {
  premise: string;
  narrativeProfile?: Partial<NarrativeProfile>;
  seedArchive?: IngestArchiveInput;
  ingestAction?: 'continue' | 'skip';
  ingestMaxSteps?: number;
  ingestCompleted?: boolean;
  gitAuthor?: { name: string; email: string };
  signal?: AbortSignal;
  keepOnAbort?: boolean;
  onPhase?: (phase: 'splitting_bible' | 'ingesting_canon' | 'refreshing_indexes' | 'synthesizing_intent' | 'committing_genesis') => void;
  onCheckpoint?: (step: GenesisStep, status: GenesisStepStatus, message?: string) => void;
  onIngestionComplete?: (completed: boolean) => void;
  onProgress?: (ev: Slot2ProgressEvent) => void;
  onToken?: (token: string) => void;
}

export interface IgniteStoryResult {
  repoDir: string;
  unitId: string;
  tag: string;
  commitHash: string;
  authorIntent: string;
}

/**
 * Handles Session Zero (Story Genesis):
 * - Interactive multi-turn brainstorm with Slot 1
 * - igniteStory(): repo init, optional archive ingestion, author_intent.md synthesis (Slot 2),
 *   starter entities & desks bootstrap (Slot 2), and genesis commit tagged unit_00.
 */
export class SessionZeroService {
  private readonly options: SessionZeroOptions;
  private readonly genesisPrompt: string;
  private readonly slot1AuthorPrompt: string;
  private readonly slot2AssistantPrompt: string;

  constructor(options: SessionZeroOptions) {
    this.options = options;
    const layoutBlock = (options.includeLayoutExamples ?? true)
      ? `\n\n${loadPrompt('layout_examples', options.promptsDir)}`
      : '';
    this.genesisPrompt = `${loadPrompt('genesis', options.promptsDir)}${layoutBlock}`;
    this.slot1AuthorPrompt = loadPrompt('slot1_author', options.promptsDir);
    this.slot2AssistantPrompt = `${loadPrompt('slot2_assistant', options.promptsDir)}${layoutBlock}`;
  }

  /**
   * Interactive multi-turn brainstorm chat with Slot 1 prior to locking world state.
   */
  async brainstormTurn(
    _repoDir: string,
    userMessage: string,
    history: ChatMessage[] = [],
    signal?: AbortSignal
  ): Promise<{ reply: string; messages: ChatMessage[] }> {
    const messages: ChatMessage[] =
      history.length > 0
        ? [...history, { role: 'user', content: userMessage }]
        : [
            { role: 'system', content: `${this.slot1AuthorPrompt}\n\n${this.genesisPrompt}` },
            { role: 'user', content: userMessage },
          ];

    const res = await this.options.scheduler.run(
      { slotId: 1, priority: 'HIGH', signal },
      (slotSignal) =>
        this.options.client.chatCompletions({
          id_slot: 1,
          cache_prompt: true,
          temperature: 0.7,
          messages,
          signal: slotSignal,
        })
    );

    messages.push({ role: 'assistant', content: res.content });
    return { reply: res.content.trim(), messages };
  }

  /**
   * Initializes the archive repository, bootstraps author_intent.md (Slot 2) and starter
   * entities/desks (Slot 2), and creates the initial genesis commit tagged unit_00.
   */
  async igniteStory(repoDir: string, input: IgniteStoryInput): Promise<IgniteStoryResult> {
    const repoAlreadyExisted = fs.existsSync(repoDir);
    try {
      return await this.igniteStoryInternal(repoDir, input);
    } catch (error) {
      const committed = fs.existsSync(repoDir) && runGit(repoDir, ['tag', '--list', 'unit_00']).stdout.trim().length > 0;
      if (!input.keepOnAbort && !repoAlreadyExisted && input.signal?.aborted && !committed) fs.rmSync(repoDir, { recursive: true, force: true });
      throw error;
    }
  }

  private async igniteStoryInternal(repoDir: string, input: IgniteStoryInput): Promise<IgniteStoryResult> {
    type IgnitionPhase = 'splitting_bible' | 'ingesting_canon' | 'refreshing_indexes' | 'synthesizing_intent' | 'committing_genesis';
    let currentPhase: IgnitionPhase | undefined;
    const setPhase = (phase: IgnitionPhase) => {
      currentPhase = phase;
      input.onPhase?.(phase);
    };
    const stateFile = this.options.stateDir ? path.join(this.options.stateDir, `${path.basename(repoDir)}.json`) : undefined;
    let runtime: Record<string, unknown> = {};
    try { if (stateFile && fs.existsSync(stateFile)) runtime = JSON.parse(readTextNormalized(stateFile)) as Record<string, unknown>; } catch { /* replace corrupt runtime state */ }
    let ignition = (runtime.ignition && typeof runtime.ignition === 'object' ? runtime.ignition : {}) as Record<string, unknown>;
    const saveIgnition = () => {
      if (!stateFile) return;
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      runtime = { ...runtime, ignition };
      writeTextNormalized(stateFile, JSON.stringify(runtime, null, 2) + '\n');
    };

    try {
      initStoryRepo(repoDir, { profile: input.narrativeProfile });
      input.onCheckpoint?.('repo', 'done');
      if (input.gitAuthor) {
        const fs = await import('node:fs');
        fs.appendFileSync(
          path.join(repoDir, '.git', 'config'),
          `\n[user]\n\tname = ${input.gitAuthor.name}\n\temail = ${input.gitAuthor.email}\n`,
          'utf8'
        );
      }

      let archiveSummary = typeof ignition.archiveSummary === 'string' ? ignition.archiveSummary : '';
      let starterArchiveIndex = typeof ignition.starterArchiveIndex === 'string' ? ignition.starterArchiveIndex : '';
      const shouldIngest = !!input.seedArchive
        && input.ingestAction !== 'skip'
        && input.ingestCompleted !== true
        && (input.ingestAction === 'continue' || input.ingestCompleted === false || ignition.ingest_done !== true);
      if (input.ingestAction === 'skip') {
        const message = 'Skipped remaining ingestion; kept existing entities.';
        ignition = { ...ignition, ingest_done: true, ingestCompleted: true, indexes_done: true, bootstrap_done: true };
        saveIgnition();
        input.onIngestionComplete?.(true);
        input.onCheckpoint?.('archives', 'skipped', message);
        input.onCheckpoint?.('entities', 'skipped', message);
      } else if (shouldIngest) {
        ignition = { ...ignition, ingestCompleted: false };
        saveIgnition();
        input.onCheckpoint?.('archives', 'running');
        setPhase('splitting_bible');
        const ingested = await this.options.slot2Service.ingestArchive(repoDir, {
          ...input.seedArchive!,
          resumePartial: input.ingestAction === 'continue' || input.ingestCompleted === false,
          ingestMaxSteps: input.ingestMaxSteps,
          signal: input.signal,
          onProgress: input.onProgress,
          onPhase: setPhase,
        });
        const idxPath = path.join(repoDir, ingested.indexPath);
        try {
          starterArchiveIndex = readTextNormalized(idxPath).trim();
          archiveSummary = summarizeArchiveIndex(starterArchiveIndex);
        } catch {
          archiveSummary = `Ingested archive at ${ingested.archiveDir}`;
        }
        ignition = { ...ignition, ingest_done: true, ingestCompleted: true, archiveSummary, starterArchiveIndex };
        saveIgnition();
        input.onIngestionComplete?.(true);
        input.onCheckpoint?.('archives', 'done');
      } else {
        if (input.seedArchive && input.ingestCompleted === undefined && ignition.ingest_done === true) {
          ignition = { ...ignition, ingestCompleted: true };
          saveIgnition();
          input.onIngestionComplete?.(true);
        }
        input.onCheckpoint?.('archives', 'skipped');
      }

      if (input.seedArchive && ignition.indexes_done !== true) {
        // Slot 2 may have populated canon during ingestion. Refresh deterministic indexes
        // before the Author synthesis and genesis bootstrap so both see those facts.
        setPhase('refreshing_indexes');
        rebuildEntityIndex(repoDir);
        rebuildTimeline(repoDir);
        ignition = { ...ignition, indexes_done: true };
        saveIgnition();
      }

      // 1. Slot 2 drafts author_intent.md so Slot 1 stays a persistent Author session.
      setPhase('synthesizing_intent');
      input.onCheckpoint?.('intent', ignition.intent_done === true ? 'skipped' : 'running');
      let authorIntent = typeof ignition.authorIntent === 'string' ? ignition.authorIntent : '';
      if (ignition.intent_done !== true) {
      const intentRes = await this.options.scheduler.run(
        { slotId: 2, priority: 'HIGH', signal: input.signal },
        (slotSignal) =>
          this.options.client.chatCompletions({
            id_slot: 2,
            cache_prompt: true,
            temperature: 0.5,
            chat_template_kwargs: { enable_thinking: false },
            messages: [
              { role: 'system', content: `${this.slot1AuthorPrompt}\n\n${this.genesisPrompt}` },
              {
                role: 'user',
                content: [
                  loadPrompt('slot1_author_intent', this.options.promptsDir),
                  ...(input.seedArchive?.type === 'md' ? [loadPrompt('genesis_bible_policy', this.options.promptsDir)] : []),
                  '',
                  `Premise:\n${input.premise}`,
                  ...(archiveSummary ? ['', `Concise Seed Archive Summary:\n${archiveSummary}`] : []),
                  ...(starterArchiveIndex ? ['', `Starter Story Bible INDEX.md:\n${starterArchiveIndex}`] : []),
                ].join('\n'),
              },
            ],
            signal: slotSignal,
            onToken: (token) => input.onToken?.(token),
          })
      );

      authorIntent = intentRes.content.trim() || `# Author Intent\n\n${input.premise || archiveSummary}\n`;
      writeTextNormalized(path.join(repoDir, 'author_intent.md'), authorIntent + '\n');
      ignition = { ...ignition, intent_done: true, authorIntent };
      saveIgnition();
      input.onCheckpoint?.('intent', 'done');
      } else if (!fs.existsSync(path.join(repoDir, 'author_intent.md'))) {
        writeTextNormalized(path.join(repoDir, 'author_intent.md'), authorIntent + '\n');
      }

      // 2. Slot 2 creates starter entities/*.md and populates desk_showrunner.md & desk_stage.md
      const runner = new Slot2AgentRunner({
        client: this.options.client,
        scheduler: this.options.scheduler,
        repoDir,
        systemPrompt: `${this.slot2AssistantPrompt}\n\n${this.genesisPrompt}`,
        priority: 'NORMAL',
        revertOnFailure: true,
      });

      if (ignition.bootstrap_done !== true) {
        input.onCheckpoint?.('entities', 'running');
        await runner.run({
          freshSnapshot: this.options.slot2Service.buildFreshSnapshot(repoDir),
          task: [
            'Bootstrap starter entities/*.md (with ## Invariants and ## Epoch: main containing ### Showrunner and ### Stage) and initial desk_showrunner.md / desk_stage.md pointers based on author_intent.md below. Preserve any Story Bible canon already extracted; do not overwrite or contradict it.',
            'Do NOT run git commit.',
            '',
            authorIntent,
          ].join('\n'),
          signal: input.signal,
          onProgress: input.onProgress,
        });
        ignition = { ...ignition, bootstrap_done: true };
        saveIgnition();
        input.onCheckpoint?.('entities', 'done');
      } else {
        input.onCheckpoint?.('entities', 'skipped');
      }

      setPhase('committing_genesis');
      input.onCheckpoint?.('unit_00', 'running');
      let commitRes = commitUnit(repoDir, 'unit_00', { message: 'genesis' });
      if (!commitRes.ok) {
        const errs = commitRes.errors
          .map((e) => `- [${e.code}] ${e.file ?? ''} ${e.message}`.trim())
          .join('\n');
        await runner.run({
          freshSnapshot: this.options.slot2Service.buildFreshSnapshot(repoDir),
          task: `Genesis commitUnit("unit_00") failed lintRepo:\n${errs}\nFix these issues without running git commit.`,
          signal: input.signal,
        });
        commitRes = commitUnit(repoDir, 'unit_00', { message: 'genesis' });
        if (!commitRes.ok) {
          throw new Error(
            `Genesis commitUnit("unit_00") failed: ${commitRes.errors.map((e) => e.message).join('; ')}`
          );
        }
      }

      input.onCheckpoint?.('unit_00', 'done');

      return {
        repoDir,
        unitId: 'unit_00',
        tag: commitRes.tag,
        commitHash: commitRes.commitHash,
        authorIntent,
      };
    } catch (error) {
      if (error && typeof error === 'object' && currentPhase && !('phase' in error && (error as { phase?: string }).phase)) {
        (error as { phase?: IgnitionPhase }).phase = currentPhase;
      }
      throw error;
    }
  }
}

function summarizeArchiveIndex(index: string): string {
  const lines = index.split('\n').map((line) => line.trim()).filter(Boolean);
  const summaryHeading = lines.findIndex((line) => /^#{1,3}\s+(summary|overview|canon summary)\b/i.test(line));
  const selected = summaryHeading >= 0 ? lines.slice(summaryHeading + 1).filter((line) => !/^#{1,3}\s/.test(line)).slice(0, 8) : lines.slice(0, 10);
  const summary = selected.join('\n').slice(0, 1800).trim();
  return summary || index.slice(0, 1800).trim();
}
