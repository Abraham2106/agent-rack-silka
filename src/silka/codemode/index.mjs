export { SILKA_API_VERSION } from './version.mjs';
export { searchSignatures } from './search.mjs';
export { executeCodeMode } from './execute.mjs';
export { SandboxRunner, runSandboxSnippet } from './runner.mjs';
export { getStoredRef, storeExecutionResult, resetOutputStore } from './output-store.mjs';
export { measureNfrTok01, codeModeToolDefinitions } from './token-metrics.mjs';
export { silkaError, formatRuntimeError, isSilkaError } from './errors.mjs';

export const CODE_MODE_TOOLS = [
  {
    name: 'silka_search',
    description:
      'Discover the Silka API incrementally: retrieve relevant TypeScript signatures and JSDoc (up to 4 KB) and the contract version (SemVer).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords such as "launch waitAll state".' },
      },
      required: ['query'],
    },
  },
  {
    name: 'silka_execute',
    description:
      'Run a short JavaScript program with the `silka` object in a Node sandbox (--permission). Returns the serialized result, or an out:<id> reference if it exceeds 8 KB.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Async function body. Use `silka` as declared in silka.d.ts.' },
        workspace: { type: 'string', description: 'Canonical workspace path for API calls.' },
        timeoutSeconds: {
          type: 'number',
          description: 'Wall-clock limit (default: 60 s; up to 3600 s for IPC waits).',
        },
      },
      required: ['code', 'workspace'],
    },
  },
];