import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../redact.mjs';

/** @typedef {{apiCalls?: number, code?: string, codeContainsSecrets?: boolean, [key: string]: unknown}} AuditRecord */

/**
 * @param {string} workspace
 * @returns {string}
 */
function auditPath(workspace) {
  return path.join(workspace, '.silka', 'codemode-audit.jsonl');
}

/**
 * @param {string} workspace
 * @param {AuditRecord} record
 * @returns {void}
 */
export function appendCodeModeAudit(workspace, record) {
  const dir = path.join(workspace, '.silka');
  fs.mkdirSync(dir, { recursive: true });
  /** @type {{at: string, apiCalls?: number, code?: string, codeContainsSecrets?: boolean, [key: string]: unknown}} */
  const row = {
    at: new Date().toISOString(),
    apiCalls: record.apiCalls,
    ...record,
    code: record.codeContainsSecrets ? '[redactado]' : record.code,
  };
  delete row.codeContainsSecrets;
  fs.appendFileSync(auditPath(workspace), `${JSON.stringify(row)}\n`, 'utf8');
}

/**
 * @param {string | null | undefined} code
 * @returns {boolean}
 */
export function codeLooksSecret(code) {
  const text = String(code ?? '');
  return /\bsk-[A-Za-z0-9_\-]{8,}/.test(text)
    || /\b(token|api[_-]?key|secret|password)\s*[:=]/i.test(text)
    || /\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\./.test(text);
}

/**
 * @param {string} code
 * @returns {string}
 */
export function redactForAudit(code) {
  return redactSecrets(code);
}
