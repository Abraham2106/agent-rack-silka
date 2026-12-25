import { createServerContext, startSSEServer } from 'agent-rack';
import path from 'node:path';
import { silkaConfigDir } from './paths.mjs';
import { installLaunchReceipts } from './rack-launch-receipts.mjs';
import './rack-receipt-preload.mjs';

const config = process.argv[2];
const ctx = await createServerContext(config);
if (!ctx.config.security.requireSseAuth) throw Error('Durable launches require an authenticated hub.');
installLaunchReceipts(ctx, path.join(silkaConfigDir(), 'launch-receipts', process.env.SILKA_AUTHORITY_POLICY ? 'authority' : String(ctx.config.port)));
/** @type {(() => () => void) | undefined} */
let startCoordinator;
if (process.env.SILKA_AUTHORITY_POLICY) {
  const { installAuthority, makeRoom } = await import('./hub-authority.mjs');
  const authority = installAuthority(ctx, process.env.SILKA_AUTHORITY_POLICY);
  makeRoom(ctx, authority.grants);
  const { startEnsembleSupervisor } = await import('./ensemble-supervisor.mjs');
  startCoordinator = () => startEnsembleSupervisor(ctx, authority);
}
const server = await startSSEServer(ctx, /** @type {number} */ (ctx.config.port));
const stopCoordinator = startCoordinator?.();
const stop = () => { stopCoordinator?.(); void server.close().catch(() => { process.exitCode = 1; }); };
for (const signal of process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']) {
  process.once(signal, stop);
}
console.log('Silka Rack ready: ' + server.url);
