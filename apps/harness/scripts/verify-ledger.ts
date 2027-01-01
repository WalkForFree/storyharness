import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, readTextNormalized, rebuildEntityIndex, rebuildTimeline } from '@story-harness/repo';
import {
  buildSourceLedger,
  materializeLedgerToRepo,
  selectT0FromLedger,
  type LedgerRunner,
} from '../src/sourceLedger.js';

const LLAMA_URL = process.env.LLAMA_SERVER_URL ?? 'http://127.0.0.1:8080';
const ARCHIVE_DIR = process.argv[2] ?? 'stories/elias-kethra-story-bible/archives/story_bible/sections';
const PREMISE = process.argv[3] ?? 'Open the story with an in-media res';
const EXPLICIT_PHASE = process.argv[4] ?? null;

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-ledger-'));
initStoryRepo(outDir);
const logPath = process.env.VERIFY_LEDGER_LOG_FILE ?? path.join(outDir, 'verify-ledger.log');
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.writeFileSync(logPath, '', 'utf8');

function emitLog(level: 'INFO' | 'ERROR', message: string): void {
  const line = `${new Date().toISOString()} [${level}] ${message}`;
  fs.appendFileSync(logPath, `${line}\n`, 'utf8');
  if (level === 'ERROR') console.error(message);
  else console.log(message);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}

const log = (message: string) => emitLog('INFO', message);
const logError = (message: string) => emitLog('ERROR', message);

log(`Verification starting; archive=${ARCHIVE_DIR}; outputRepo=${outDir}; logFile=${logPath}`);

const client = new LlamaClient({
  baseUrl: LLAMA_URL,
  apiKey: process.env.LLAMA_API_KEY,
  skipZrokInterstitial: process.env.LLAMA_SKIP_ZROK_INTERSTITIAL === '1',
  thinkingTags: { start: '<|channel>thought', end: '<channel|>' },
});
const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
scheduler.setTotalSlotsProbe(async () => (await client.fetchProps(36864)).totalSlots);

const runner: LedgerRunner = {
  promptsDir: path.join(process.cwd(), 'apps/harness/prompts'),
  stateDir: process.env.VERIFY_LEDGER_STATE_DIR ?? path.join(outDir, '.state'),
  slotCtx: async () => {
    const props = await client.fetchProps(36864);
    const nCtx = props.nCtx ?? 36864;
    const slots = Math.min(3, props.totalSlots ?? 3);
    return Math.floor(nCtx / slots);
  },
  concurrency: async () => 2,
  complete: async (system, user, opts) => {
    const startedAt = Date.now();
    log(`[${opts.phase}] queued role=${opts.role}`);
    let slotId: number | undefined;
    let result;
    try {
      ({ slot: slotId, result } = await scheduler.run(
        { role: opts.role, priority: 'NORMAL' },
        async (_signal, slot) => {
          log(`[${opts.phase}] started slot=${slot}`);
          return {
            slot,
            result: await client.chatCompletions({
              id_slot: slot,
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
              ],
              temperature: opts.temperature,
              max_tokens: opts.maxTokens ?? 4096,
              reasoning_budget_tokens: opts.reasoningBudgetTokens,
              chat_template_kwargs: { enable_thinking: opts.enableThinking },
              response_format: {
                type: 'json_schema',
                json_schema: { name: opts.phase, strict: true, schema: opts.jsonSchema },
              },
              traceMeta: { phase: opts.phase },
            }),
          };
        }
      ));
    } catch (error) {
      logError(`[${opts.phase}] failed after ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n${describeError(error)}`);
      throw error;
    }
    log(
      `[${opts.phase}] slot=${slotId ?? '?'} ${((Date.now() - startedAt) / 1000).toFixed(1)}s (${result.finish_reason ?? 'stop'}, in=${result.timings?.prompt_n ?? '?'}, out=${result.timings?.predicted_n ?? '?'}, tok/s=${result.timings?.predicted_per_second?.toFixed(1) ?? '?'}, thinkChars=${result.reasoning_content.length}, rawChars=${result.content.length})`
    );
    return { content: result.content, finishReason: result.finish_reason ?? undefined };
  },
};

try {
  const sections = fs
    .readdirSync(ARCHIVE_DIR)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => ({
      path: `archives/story_bible/sections/${f}`,
      text: readTextNormalized(path.join(ARCHIVE_DIR, f)),
    }));

  const tStart = Date.now();
  log(`Loaded ${sections.length} sections; beginning ledger build.`);
  const ledger = await buildSourceLedger(runner, sections);
  const { t0, selection } = await selectT0FromLedger(runner, ledger, PREMISE, EXPLICIT_PHASE);
  const { lockedEntities, warnings } = materializeLedgerToRepo(outDir, ledger, sections, t0, selection);
  rebuildEntityIndex(outDir);
  rebuildTimeline(outDir);

  log('=== SUMMARY ===');
  log(`Total elapsed: ${((Date.now() - tStart) / 1000).toFixed(1)}s`);
  log(`Phases: ${ledger.phases.map((p) => `${p.id}:${p.label}`).join(' -> ')}`);
  log(`Selected T0: ${t0.phase_id} (${t0.selected_by})`);
  log(`Locked entities: ${lockedEntities.join(', ') || '(none)'}`);
  if (warnings.length > 0) {
    log(`Warnings (${warnings.length}):`);
    for (const warning of warnings) log(`  - ${warning}`);
  }
  log(`Entities: ${ledger.entities.map((e) => `${e.slug}(${e.role}, ${e.prose_match})`).join(', ')}`);
  log(`Revisions applied: ${ledger.revisions_applied.length}`);
  log(`Output repo: ${outDir}`);
  log(`Log file: ${logPath}`);
} catch (error) {
  logError(`[fatal] Verification failed. Output repo: ${outDir}; log file: ${logPath}\n${describeError(error)}`);
  throw error;
}
