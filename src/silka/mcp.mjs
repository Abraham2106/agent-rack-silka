#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { managerNotes, notesSummary } from './notes.mjs';

export async function startMcp() {
  const server = new McpServer({ name: 'silka', version: '0.1.0' });
  server.registerTool('silka_notes', {
    description: 'Read unread user notes for the manager. Marks them as read by default.',
    inputSchema: {
      sessionId: z.string().optional().describe('If set, return only this session\'s notes. A unique short prefix is accepted.'),
      markRead: z.boolean().optional().describe('Mark returned notes as read (default: true).'),
    },
  }, async ({ sessionId, markRead }) => {
    const body = sessionId
      ? managerNotes(/** @type {{ sessionId: string, markRead: boolean }} */ ({ sessionId, markRead: markRead !== false }))
      : notesSummary();
    return { content: [{ type: 'text', text: JSON.stringify(body) }] };
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  /** @type {Promise<void>} */
  const stopped = new Promise((resolve) => {
    const done = () => resolve();
    transport.onclose = done;
    process.stdin.on('end', done);
    process.stdin.on('close', done);
  });
  await stopped;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  startMcp().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
