import path from 'node:path';
import { createReviewService } from './service.mjs';

/**
 * @typedef {import('./service.mjs').CallHubFn} CallHubFn
 * @typedef {{ version?: number, callHub?: CallHubFn }} ReviewCliOptions
 */

/**
 * @param {string} [workspace]
 * @returns {import('./inbox.mjs').InboxItem[]}
 */
export function reviewList(workspace = process.cwd()) {
  const svc = createReviewService(path.resolve(workspace), { actor: 'human' });
  const items = svc.inbox();
  if (!items.length) {
    console.log('Review inbox is empty.');
    return [];
  }
  for (const row of items) {
    console.log(`${row.id}\t${row.risk}\t${row.gates}\tv${row.version}\t${row.title}`);
  }
  return items;
}

/**
 * @param {string} taskId
 * @param {string} [workspace]
 * @param {ReviewCliOptions} [opts]
 * @returns {import('./service.mjs').ApproveResult}
 */
export function reviewApprove(taskId, workspace = process.cwd(), opts = {}) {
  const svc = createReviewService(path.resolve(workspace), { actor: 'human' });
  const version = Number(opts.version);
  const res = svc.approve(taskId, { version });
  console.log(JSON.stringify(res, null, 2));
  return res;
}

/**
 * @param {string} taskId
 * @param {string} note
 * @param {string} [workspace]
 * @param {ReviewCliOptions} [opts]
 * @returns {Promise<import('./service.mjs').RejectResult>}
 */
export async function reviewReject(taskId, note, workspace = process.cwd(), opts = {}) {
  const svc = createReviewService(path.resolve(workspace), { actor: 'human', callHub: opts.callHub });
  const version = Number(opts.version);
  const res = await svc.reject(taskId, note, { version });
  console.log(JSON.stringify({ state: res.task?.state, noop: res.noop }, null, 2));
  return res;
}

/**
 * @param {string} taskId
 * @param {string} [workspace]
 * @param {ReviewCliOptions} [opts]
 * @returns {import('./service.mjs').DiscardResult}
 */
export function reviewDiscard(taskId, workspace = process.cwd(), opts = {}) {
  const svc = createReviewService(path.resolve(workspace), { actor: 'human' });
  const version = Number(opts.version);
  const res = svc.discard(taskId, { version });
  console.log(JSON.stringify(res, null, 2));
  return res;
}
