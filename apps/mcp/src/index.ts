/** stdio entry point. stdout carries the protocol, so log to stderr only. */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './server.ts';

await createMcpServer().connect(new StdioServerTransport());
