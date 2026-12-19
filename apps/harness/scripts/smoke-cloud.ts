import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LlamaClient,
  SlotScheduler,
  type LlamaTelemetryEvent,
} from '@story-harness/llm';
import {
  CycleAEngine,
  SessionZeroService,
  Slot0Writer,
  Slot1Session,
  Slot2Service,
} from '../src/index.ts';

const THOUGHT_LEAK_PATTERN = /<\/?think>|<\|channel>thought|<channel\|>/i;

function assertNoThoughtLeak(text: string, unitId: string): void {
  if (THOUGHT_LEAK_PATTERN.test(text)) {
    throw new Error(`Slot 0 leaked thought markup into ${unitId} output!`);
  }
}

async function main(): Promise<void> {
  const baseUrl = process.env.LLAMA_BASE_URL ?? 'http://127.0.0.1:8080';
  const apiKey = process.env.LLAMA_API_KEY;
  const biblePath = process.env.BIBLE_PATH?.trim();
  const keepDir = process.env.KEEP_SMOKE_DIR === '1';
  const tracePath = path.resolve(process.cwd(), 'smoke-trace.md');
  fs.writeFileSync(tracePath, '# Llama Server Smoke Trace\n\n', 'utf8');
  const traceLogger = (entry: Record<string, unknown>) => {
    const heading = `## ${String(entry.at ?? new Date().toISOString())} | slot ${String(entry.slot ?? '?')} | ${String(entry.endpoint ?? 'trace')}`;
    fs.appendFileSync(tracePath, `${heading}\n\n\`\`\`json\n${JSON.stringify(entry, null, 2)}\n\`\`\`\n\n`, 'utf8');
  };

  const telemetry: LlamaTelemetryEvent[] = [];
  const client = new LlamaClient({
    baseUrl,
    apiKey,
    slot0Url: process.env.LLAMA_SLOT0_URL,
    slot1Url: process.env.LLAMA_SLOT1_URL,
    slot2Url: process.env.LLAMA_SLOT2_URL,
    traceLogger,
    onTelemetry: (ev) => {
      telemetry.push(ev);
      const cacheN = ev.timings?.cache_n ?? 0;
      const promptN = ev.timings?.prompt_n ?? 0;
      const predN = ev.timings?.predicted_n ?? 0;
      console.log(
        `[telemetry] slot=${ev.slotId} ${ev.endpoint} latency=${ev.latencyMs}ms cache_n=${cacheN} prompt_n=${promptN} predicted_n=${predN}`
      );
    },
  });

  const scheduler = new SlotScheduler({ maxConcurrentActive: 2 });
  const slot2Service = new Slot2Service({ client, scheduler });
  const sessionZero = new SessionZeroService({ client, scheduler, slot2Service });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-smoke-cloud-'));
  console.log(`Running live cloud smoke test against ${baseUrl} in ${tempDir}`);

  try {
    // 1. Session Zero
    const genesis = await sessionZero.igniteStory(tempDir, {
      premise:
        'A dockside courier named Elena discovers her late brother may still be alive on a quarantined cargo barge at Pier 09.',
      ...(biblePath ? { seedArchive: { sourcePathOrUrl: biblePath, sourceName: path.basename(biblePath), type: 'md' as const } } : {}),
      narrativeProfile: {
        delivery_scope: 'scene',
        agency_lock: true,
        strict_engine_authority: false,
        preferred_cycle: 'A',
        style_notes: 'Taut noir atmosphere, sensory economy, sharp dialogue.',
      },
      gitAuthor: { name: 'Smoke Runner', email: 'smoke@example.com' },
    });
    console.log(`Genesis committed: ${genesis.tag} (${genesis.commitHash.slice(0, 8)})`);

    const slot1 = new Slot1Session({ client, scheduler, slot2Service, repoDir: tempDir });
    const slot0 = new Slot0Writer({ client, scheduler });
    const engine = new CycleAEngine({
      repoDir: tempDir,
      slot0,
      slot1,
      slot2: slot2Service,
    });

    // 2. Unit 01 (Mode A Live-Edge)
    console.log('\n--- Running unit_01 (Mode A Live-Edge) ---');
    const u1 = await engine.runLiveEdgeTurn({
      worldConstraints: {
        weather: 'Heavy freezing rain',
        visibility: 'Less than 15 meters along Pier 09',
      },
    });
    console.log(`unit_01 committed (${u1.unitId}), chars=${u1.text.length}`);

    assertNoThoughtLeak(u1.text, 'unit_01');

    // 3. Unit 02 (Mode B Staged + Advance)
    console.log('\n--- Staging & Advancing unit_02 (Mode B) ---');
    const staged2 = await engine.stageNextUnit({
      worldConstraints: {
        harbor_horn: 'Foghorn sounds twice from the quarantine channel',
      },
    });
    console.log(`unit_02 staged (${staged2.stagedPath}), chars=${staged2.text.length}`);

    assertNoThoughtLeak(staged2.text, 'unit_02');

    const u2 = await engine.advanceUnit({ awaitCommit: true });
    console.log(`unit_02 promoted & committed (${u2.commitResult?.tag})`);

    // Ensure Slot 1 gets another persistent Author turn by unit_03, even when
    // the existing arc still has beats queued after unit_02.
    if ((engine.getActiveBeatQueue()?.beats.length ?? 0) > 0) {
      await slot1.draftArcBeats(
        undefined,
        'After committed unit_02, plan the next arc segment and direction for unit_03.'
      );
    }

    console.log('\n--- Staging & Advancing unit_03 (Mode B) ---');
    const staged3 = await engine.stageNextUnit({
      worldConstraints: {
        pier_09_signal: 'A weak signal pulses from behind the quarantine fence',
      },
    });
    console.log(`unit_03 staged (${staged3.stagedPath}), chars=${staged3.text.length}`);
    assertNoThoughtLeak(staged3.text, 'unit_03');

    const u3 = await engine.advanceUnit({ awaitCommit: true });
    console.log(`unit_03 promoted & committed (${u3.commitResult?.tag})`);

    // 5. Assert timings.cache_n > 0 on turn 2+ for Slot 0, Slot 1, and Slot 2
    for (const slotId of [0, 1, 2] as const) {
      const slotCalls = telemetry.filter((e) => e.slotId === slotId);
      console.log(
        `Slot ${slotId} calls (${slotCalls.length}): cache_n=[${slotCalls
          .map((c) => c.timings?.cache_n ?? 'n/a')
          .join(', ')}]`
      );
      if (slotCalls.length < 2) {
        throw new Error(`Expected >= 2 calls on Slot ${slotId} to verify KV cache reuse, got ${slotCalls.length}`);
      }
      const hasCacheHitAfterWarmup = slotCalls
        .slice(1)
        .some((c) => typeof c.timings?.cache_n === 'number' && c.timings.cache_n > 0);
      if (!hasCacheHitAfterWarmup) {
        throw new Error(
          `Expected timings.cache_n > 0 on turn 2+ for Slot ${slotId}, got [${slotCalls
            .map((c) => c.timings?.cache_n)
            .join(', ')}]`
        );
      }
    }

    console.log('\nSMOKE TEST PASSED: Slot 0/1/2 cache_n > 0 verified and no Slot 0 thought markup leaked.');
  } finally {
    if (!keepDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error('SMOKE TEST FAILED:', err);
  process.exit(1);
});
