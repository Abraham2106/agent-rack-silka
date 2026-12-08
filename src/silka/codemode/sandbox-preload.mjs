// It is loaded with --import before the sandbox code.
// Use module.registerHooks (synchronous, in the MISMO thread). module.register runs the hooks in a
// worker threat, and the permission model without --allow-worker blocks it (ERR_ACCESS_DENIED
// 'WorkerThreads '); enabling workers would open that way to the model code.
import { registerHooks } from 'node:module';
import { DENIED, deniedError, bareName } from './sandbox-hook.mjs';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (DENIED.has(bareName(specifier))) throw deniedError(bareName(specifier));
    return nextResolve(specifier, context);
  },
});
