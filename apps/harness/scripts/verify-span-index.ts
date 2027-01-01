import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlamaClient, SlotScheduler } from '@story-harness/llm';
import { initStoryRepo, readTextNormalized, rebuildEntityIndex, rebuildTimeline } from '@story-harness/repo';
import {
  buildSourceSpanIndex,
  materializeSpanIndexToRepo,
  selectT0FromSpanIndex,
  type SpanRunner,
} from '../src/sourceSpanIndex.js';

const LLAMA_URL = process.env.LLAMA_SERVER_URL ?? 'http://127.0.0.1:8080';
const ARCHIVE_DIR = process.argv[2] ?? 'stories/elias-kethra-story-bible/archives/story_bible/sections';
const PREMISE = process.argv[3] ?? 'Open the story with an in-media res';
const EXPLICIT_PHASE = process.argv[4] ?? null;
const runStartedAt = Date.now();

const elapsed = (startedAt: number) => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
const describeError = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-span-'));
initStoryRepo(outDir);
// Copy archive sections into temp repo so [[archives/...]] links on Showrunner desk resolve cleanly.
const destArchive = path.join(outDir, 'archives/story_bible/sections');
fs.mkdirSync(destArchive, { recursive: true });
for (const file of fs.readdirSync(ARCHIVE_DIR).filter((f) => f.endsWith('.md')).sort()) {
  fs.copyFileSync(path.join(ARCHIVE_DIR, file), path.join(destArchive, file));
}

const runtimeDir = path.join(process.cwd(), 'apps/harness/.state/verify-span');
const stateDir = process.env.VERIFY_SPAN_STATE_DIR ?? path.join(runtimeDir, 'cache');
const logPath = process.env.VERIFY_SPAN_LOG_FILE ?? path.join(runtimeDir, 'verify-span.log');
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.writeFileSync(logPath, '', 'utf8');
const emit = (level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR', msg: string) => {
  const timestamp = new Date().toISOString();
  const formatted = msg
    .split(/\r?\n/)
    .map((line) => `${timestamp} [${level}] ${line}`)
    .join('\n');
  fs.appendFileSync(logPath, `${formatted}\n`, 'utf8');
  if (level === 'ERROR') console.error(msg);
  else if (level === 'WARN') console.warn(msg);
  else if (level === 'INFO') console.log(msg);
};

emit('INFO', `Run started; archive=${ARCHIVE_DIR}; outputRepo=${outDir}; logFile=${logPath}`);
emit(
  'INFO',
  `Configuration; endpoint=${LLAMA_URL}; skipZrokInterstitial=${process.env.LLAMA_SKIP_ZROK_INTERSTITIAL === '1'}; stateDir=${stateDir}; apiKey=${process.env.LLAMA_API_KEY ? 'configured' : 'not configured'}`
);

const client = new LlamaClient({
  baseUrl: LLAMA_URL,
  apiKey: process.env.LLAMA_API_KEY,
  skipZrokInterstitial: process.env.LLAMA_SKIP_ZROK_INTERSTITIAL === '1',
  thinkingTags: { start: '<|channel>thought', end: '<channel|>' },
});
const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
scheduler.setTotalSlotsProbe(async () => (await client.fetchProps(36864)).totalSlots);

const runner: SpanRunner = {
  promptsDir: path.join(process.cwd(), 'apps/harness/prompts'),
  stateDir,
  concurrency: async () => 2,
  complete: async (system, user, opts) => {
    const queuedAt = Date.now();
    let startedAt: number | undefined;
    emit(
      'INFO',
      `[${opts.phase}] queued role=${opts.role} promptChars=${system.length + user.length} maxTokens=${opts.maxTokens ?? 2048}`
    );
    try {
      const { slot, result } = await scheduler.run(
        { role: opts.role, priority: 'NORMAL' },
        async (_signal, slotId) => {
          startedAt = Date.now();
          emit(
            'INFO',
            `[${opts.phase}] started slot=${slotId} role=${opts.role} queueWait=${elapsed(queuedAt)}`
          );
          const result = await client.chatCompletions({
            id_slot: slotId,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            temperature: opts.temperature,
            max_tokens: opts.maxTokens ?? 2048,
            chat_template_kwargs: { enable_thinking: false },
            response_format: {
              type: 'json_schema',
              json_schema: { name: opts.phase, strict: true, schema: opts.jsonSchema },
            },
            traceMeta: { phase: opts.phase },
          });
          return { slot: slotId, result };
        }
      );
      const finishReason = result.finish_reason ?? 'unknown';
      emit(
        finishReason === 'length' ? 'WARN' : 'INFO',
        `[${opts.phase}] completed slot=${slot} elapsed=${elapsed(startedAt ?? queuedAt)} queueWait=${startedAt ? `${((startedAt - queuedAt) / 1000).toFixed(1)}s` : '?'} finish=${finishReason} inputTokens=${result.timings?.prompt_n ?? '?'} outputTokens=${result.timings?.predicted_n ?? '?'} tokensPerSecond=${result.timings?.predicted_per_second?.toFixed(1) ?? '?'} contentChars=${result.content.length} reasoningChars=${result.reasoning_content.length}`
      );
      emit(
        'DEBUG',
        `[${opts.phase}] response_content BEGIN (${result.content.length} chars)\n${result.content}\n[${opts.phase}] response_content END`
      );
      if (result.reasoning_content.trim().length > 0) {
        emit(
          'DEBUG',
          `[${opts.phase}] reasoning_content BEGIN (${result.reasoning_content.length} chars)\n${result.reasoning_content}\n[${opts.phase}] reasoning_content END`
        );
      }
      return { content: result.content, finishReason: result.finish_reason ?? undefined };
    } catch (error) {
      emit(
        'ERROR',
        `[${opts.phase}] failed elapsed=${elapsed(queuedAt)} queueWait=${startedAt ? `${((startedAt - queuedAt) / 1000).toFixed(1)}s` : 'not-started'} error=${describeError(error)}`
      );
      throw error;
    }
  },
};

const sections = fs
  .readdirSync(ARCHIVE_DIR)
  .filter((f) => f.endsWith('.md'))
  .sort()
  .map((f) => ({
    path: `archives/story_bible/sections/${f}`,
    text: readTextNormalized(path.join(ARCHIVE_DIR, f)),
  }));

const totalInputChars = sections.reduce((sum, section) => sum + section.text.length, 0);
emit('INFO', `Archive loaded; sections=${sections.length} totalChars=${totalInputChars}`);

const runStage = async <T>(name: string, work: () => Promise<T> | T): Promise<T> => {
  const startedAt = Date.now();
  emit('INFO', `[stage:${name}] started`);
  try {
    const result = await work();
    emit('INFO', `[stage:${name}] completed elapsed=${elapsed(startedAt)}`);
    return result;
  } catch (error) {
    emit('ERROR', `[stage:${name}] failed elapsed=${elapsed(startedAt)} error=${describeError(error)}`);
    throw error;
  }
};

const index = await runStage('build-index', () => buildSourceSpanIndex(runner, sections));
emit(
  'INFO',
  `[stage:build-index] result phases=${index.phases.length} entities=${index.entities.length} spans=${index.spans.length} uncoveredFallbacks=${index.uncovered_fallback_count} brainstormSections=${index.brainstorm_sections.length} revisionSections=${index.revision_sections.length}`
);
const { t0, selection } = await runStage('select-t0', () =>
  selectT0FromSpanIndex(runner, index, sections, PREMISE, EXPLICIT_PHASE)
);
emit('INFO', `[stage:select-t0] selected phase=${t0.phase_id ?? '(unanchored)'} selectedBy=${t0.selected_by}`);
const { lockedEntities, warnings } = await runStage('materialize-and-rebuild', () => {
  const result = materializeSpanIndexToRepo(outDir, index, sections, t0, selection);
  rebuildEntityIndex(outDir);
  rebuildTimeline(outDir);
  return result;
});

emit('INFO', '=== SUMMARY ===');
emit('INFO', `Total elapsed: ${elapsed(runStartedAt)}`);
emit('INFO', `Phases: ${index.phases.map((p) => `${p.id}:${p.label}`).join(' -> ')}`);
emit('INFO', `Selected T0: ${t0.phase_id} (${t0.selected_by})`);
emit('INFO', `Spans indexed: ${index.spans.length} (uncovered fallbacks: ${index.uncovered_fallback_count})`);
emit('INFO', `Locked entities: ${lockedEntities.join(', ') || '(none)'}`);
emit('INFO', `Revision sections kept verbatim: ${index.revision_sections.join(', ') || '(none)'}`);
if (warnings.length > 0) {
  emit('INFO', `Warnings (${warnings.length}):`);
  for (const w of warnings) emit('INFO', `  - ${w}`);
}
emit('INFO', `Output repo: ${outDir}`);
