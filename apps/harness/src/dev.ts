import { createHarnessServer } from './server.ts';

const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOST ?? '127.0.0.1';
const llamaServerUrl = process.env.LLAMA_SERVER_URL ?? process.env.LLAMA_BASE_URL ?? 'http://127.0.0.1:8080';
const storiesRoot = process.env.STORIES_ROOT ?? './stories';
const skipZrokInterstitial = process.env.LLAMA_SKIP_ZROK_INTERSTITIAL === '1';

const server = createHarnessServer({
  port,
  hostname,
  baseUrl: llamaServerUrl,
  storiesRoot,
  skipZrokInterstitial,
  onTelemetry: (event) => {
    console.log('[llama telemetry]', {
      endpoint: event.endpoint,
      slotId: event.slotId,
      latencyMs: event.latencyMs,
      cache_n: event.timings?.cache_n,
      prompt_n: event.timings?.prompt_n,
      predicted_n: event.timings?.predicted_n,
    });
  },
});

console.log(`Story Harness listening at http://${server.hostname}:${server.port}`);
console.log(`  LLAMA_SERVER_URL:     ${llamaServerUrl}`);
console.log(`  STORIES_ROOT:         ${storiesRoot}`);
console.log(`  skipZrokInterstitial: ${skipZrokInterstitial}`);
