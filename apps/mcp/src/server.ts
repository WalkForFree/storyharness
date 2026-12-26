import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createTools, TOOLS, type ToolOptions } from './tools.ts';

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function optionsFromEnv(env: Record<string, string | undefined> = process.env): ToolOptions {
  return {
    harnessUrl: env.HARNESS_URL || 'http://127.0.0.1:3000',
    webUrl: env.WEB_URL || 'http://127.0.0.1:5173',
    writeTimeoutMs: positive(env.MCP_WRITE_TIMEOUT_MS, 180_000),
    createTimeoutMs: positive(env.MCP_CREATE_TIMEOUT_MS, 900_000),
  };
}

export function createMcpServer(options: ToolOptions = optionsFromEnv()): Server {
  const callTool = createTools(options);
  const server = new Server({ name: 'story-harness', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const progressToken = request.params._meta?.progressToken;
    let step = 0;
    const outcome = await callTool(request.params.name, request.params.arguments ?? {}, {
      signal: extra.signal,
      ...(progressToken !== undefined ? {
        progress: (message: string) => {
          void extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: ++step, message } }).catch(() => {});
        },
      } : {}),
    });
    return { content: [{ type: 'text' as const, text: JSON.stringify(outcome.data) }], ...(outcome.isError ? { isError: true } : {}) };
  });
  return server;
}
