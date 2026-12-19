import { createHarnessServer } from './server.ts';

const server = createHarnessServer({
  port: Number(process.env.PORT ?? 3000),
  hostname: process.env.HOST ?? '127.0.0.1',
});
console.log(`Story Harness listening at http://${server.hostname}:${server.port}`);
