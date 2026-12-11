// @ts-check
// Cross-node single-writer lineage helpers (extracted from the run store module,
// TRIAGE-A3-SPLIT-WAVE1). The former closure variable localNodeId is now an
// explicit parameter; behavior and error shapes are unchanged.
import { integer } from './run-primitives.mjs';

// --- Cross-node single writer (DISTRIBUTED-RACK): additive writerNodeId /
// writeEpoch fields on the run record (absent = unclaimed legacy writer,
// epoch 0). Only the current writer node may advance a run; a stale or
// foreign node instance fails CLOSED with E_HELD naming the writer node,
// mirroring the holder claim above. Failover (failoverSync) is the only
// writer transfer; sync import propagates a higher epoch (see
// importSyncPacket). Instances without a nodeId never gate (local-first
// legacy behavior is unchanged).
/** @typedef {{ writerNodeId?: string | null, writeEpoch?: number, holderId?: string | null, holderSince?: string | null }} WriterRun */
/** @typedef {{ writerNodeId: string | null, writeEpoch: number }} WriterInfo */
/**
 * @param {WriterRun} run
 * @returns {WriterInfo}
 */
export function writerOf(run) {
  return {
    writerNodeId: typeof run.writerNodeId === 'string' && run.writerNodeId ? run.writerNodeId : null,
    writeEpoch: typeof run.writeEpoch === 'number' && integer(run.writeEpoch) && run.writeEpoch >= 0 ? run.writeEpoch : 0,
  };
}
/**
 * @param {WriterRun} run
 * @param {string | null | undefined} localNodeId
 * @returns {void}
 */
export function assertWriter(run, localNodeId) {
  if (!localNodeId) return;
  const writer = writerOf(run);
  if (!writer.writerNodeId || writer.writerNodeId === localNodeId) return;
  throw Object.assign(
    new Error(`Run is held by node ${writer.writerNodeId} (write epoch ${writer.writeEpoch}); this node is ${localNodeId}.`),
    { code: 'E_HELD', writerNodeId: writer.writerNodeId, writeEpoch: writer.writeEpoch,
      holderId: run.holderId ?? null, holderSince: run.holderSince ?? null });
}
/**
 * @param {WriterRun} run
 * @param {string | null | undefined} localNodeId
 * @returns {void}
 */
export function seedWriter(run, localNodeId) {
  if (localNodeId) { run.writerNodeId = localNodeId; run.writeEpoch = 0; }
}
