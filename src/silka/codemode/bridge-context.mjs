import { silkaError } from './errors.mjs';

/** @typedef {{type?: string, text?: string, [key: string]: unknown}} HubTextContent */
/** @typedef {{content?: HubTextContent[], isError?: boolean, structuredContent?: Record<string, unknown>, [key: string]: unknown}} HubToolResult */
/** @typedef {{callTool: (request: {name: string, arguments: Record<string, unknown>}, options?: unknown, callOptions?: {timeout: number}) => Promise<HubToolResult>}} HubLike */
/** @typedef {{sessionId: string, status?: string, agentId?: string, workspace?: string, createdAt?: string, [key: string]: unknown}} SessionSummary */
/** @typedef {(name: string, args: Record<string, unknown>) => Promise<HubToolResult>} HubCaller */
/** @typedef {(name: string, args: Record<string, unknown>) => Promise<string | HubToolResult>} BridgeToolCaller */
/** @typedef {{content?: Array<{type: string, text: string}>, isError?: boolean}} TextResult */
/** @typedef {(name: string, args: Record<string, unknown>, from: string, sessions: SessionSummary[]) => TextResult | null} LocalToolFn */

/**
 * @param {HubLike} hub
 * @returns {HubCaller}
 */
export function createHubCaller(hub) {
  return async (name, args) => {
    try {
      return await hub.callTool({ name, arguments: args || {} }, undefined, { timeout: 20_000 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw silkaError(
        'E_HUB',
        `${message}. Start the hub with \`silka hub\` or \`npm run silka -- hub\` if it is not listening on the configured port.`,
      );
    }
  };
}

/**
 * @param {{localTool: LocalToolFn, textResult: (text: string, isError?: boolean) => TextResult, from: string, sessions: SessionSummary[]}} opts
 * @returns {BridgeToolCaller}
 */
export function createBridgeToolCaller({ localTool, textResult: _textResult, from, sessions }) {
  return async (name, args) => {
    const local = localTool(name, args, from, sessions);
    if (local) {
      if (local.isError) throw silkaError('E_POLICY', local.content?.[0]?.text || 'Error en herramienta local.');
      return local.content?.[0]?.text ?? '';
    }
    throw silkaError('E_NOT_IMPLEMENTED', `Local tool not available: ${name}`);
  };
}
