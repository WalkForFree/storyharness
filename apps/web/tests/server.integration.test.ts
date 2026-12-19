import { afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarnessServer } from '../../harness/src/server';

const servers: ReturnType<typeof createHarnessServer>[] = [];
const dirs: string[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

it('serves the harness health route on an ephemeral port', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'story-harness-web-test-')); dirs.push(root);
  const server = createHarnessServer({ port: 0, hostname: '127.0.0.1', storiesRoot: path.join(root, 'stories'), stateDir: path.join(root, 'state') }); servers.push(server);
  const response = await fetch(new URL('/api/health', server.url));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
});
